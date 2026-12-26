/**
 * TalondDaemon — thin lifecycle orchestrator for the talond daemon.
 *
 * Delegates setup to bootstrap(), queue processing to AgentRunner, and
 * channel wiring to registerChannels(). This file handles only:
 *   - State machine (stopped → starting → running → stopping → stopped)
 *   - Starting/stopping services in dependency order
 *   - Health snapshots
 *   - Hot-reload (config diff + re-registration)
 *   - IPC command dispatch
 */

import { join } from 'node:path';
import { ok, err, type Result } from 'neverthrow';
import type pino from 'pino';

import { loadConfig } from '../core/config/config-loader.js';
import { DaemonError } from '../core/errors/error-types.js';
import { SkillLoader } from '../skills/skill-loader.js';
import { McpRegistry } from '../mcp/mcp-registry.js';

import { bootstrap } from './daemon-bootstrap.js';
import { AgentRunner } from './agent-runner.js';
import { writePidFile, removePidFile } from './lifecycle.js';
import { WatchdogNotifier } from './watchdog.js';
import {
  registerChannels,
  registerVoiceConnector,
  injectSiblingBotIds,
  BROWSER_VOICE_CHANNEL_NAME,
} from '../channels/channel-setup.js';

import type { DaemonContext } from './daemon-context.js';
import type { DaemonState, DaemonHealth } from './daemon-types.js';
import { DaemonIpcServer } from '../ipc/daemon-ipc-server.js';
import type { DaemonCommand, DaemonResponse } from '../ipc/daemon-ipc.js';
import type { TalondConfig } from '../core/config/config-types.js';
import { buildAgentCardRegistry } from '../a2a/persona-agent-card.js';
import { A2ACompletionNotifier } from '../a2a/a2a-completion-notifier.js';
import { ensureOwnerOnlyDir } from '../core/fs/private-paths.js';
import { waitForCodexSandboxRunner } from '../subagents/codex-sandbox-runner-readiness.js';
import { nativeToolsWithScriptsWarning } from '../scripts/host-safety.js';

// ---------------------------------------------------------------------------
// TalondDaemon
// ---------------------------------------------------------------------------

export interface TalondDaemonDeps {
  waitForCodexSandboxRunner?: typeof waitForCodexSandboxRunner;
}

/** How often the A2A reaper runs while the daemon is up. */
const A2A_REAPER_INTERVAL_MS = 60_000;

export class TalondDaemon {
  private _state: DaemonState = 'stopped';
  private startedAt: number | null = null;

  private ctx: DaemonContext | null = null;
  private agentRunner: AgentRunner | null = null;
  private ipcServer: DaemonIpcServer | null = null;
  private watchdog: WatchdogNotifier | null = null;
  private mcpRegistry: McpRegistry | null = null;
  private reloading = false;
  private a2aReaperTimer: ReturnType<typeof setInterval> | null = null;
  private a2aNotifier: A2ACompletionNotifier | null = null;

  private readonly waitForCodexSandboxRunner: typeof waitForCodexSandboxRunner;

  constructor(
    private readonly logger: pino.Logger,
    deps: TalondDaemonDeps = {},
  ) {
    this.waitForCodexSandboxRunner = deps.waitForCodexSandboxRunner ?? waitForCodexSandboxRunner;
  }

  get state(): DaemonState {
    return this._state;
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  async start(configPath: string): Promise<Result<void, DaemonError>> {
    if (this._state !== 'stopped') {
      return err(
        new DaemonError(`Cannot start daemon in state '${this._state}' (expected 'stopped')`),
      );
    }

    this._state = 'starting';
    this.logger.info({ configPath }, 'daemon: starting');

    // 1. Bootstrap — builds the full DaemonContext or fails.
    const ctxResult = await bootstrap(configPath, this.logger);
    if (ctxResult.isErr()) {
      this._state = 'error';
      return err(ctxResult.error);
    }
    this.ctx = ctxResult.value;

    if (this.logger.level !== this.ctx.config.logLevel) {
      this.logger.level = this.ctx.config.logLevel;
    }

    const codexRunner = this.ctx.config.subagentSandbox?.codex;
    if (codexRunner?.enabled) {
      const runnerReady = await this.waitForCodexSandboxRunner({
        endpoint: codexRunner.endpoint,
        token: codexRunner.token!,
        startupTimeoutMs: codexRunner.startupTimeoutMs,
      });
      if (runnerReady.isErr()) {
        return this.failStartup(
          'Failed to start Codex sandbox runner dependency',
          runnerReady.error,
        );
      }
      this.logger.info(
        { endpoint: new URL(codexRunner.endpoint).origin },
        'daemon: Codex runner ready',
      );
    }

    // 2. Register and start MCP servers from loaded skills.
    this.mcpRegistry = new McpRegistry(this.logger);
    for (const skill of this.ctx.loadedSkills) {
      for (const server of skill.resolvedMcpServers) {
        try {
          this.mcpRegistry.register(server.name, server.config);
        } catch (cause) {
          this.logger.warn(
            { mcpServer: server.name, cause: String(cause) },
            'daemon: failed to register MCP server definition',
          );
        }
      }
    }
    await this.mcpRegistry.startAll();

    // 3. Create the agent runner and start the host-tools bridge.
    // ADR-0002: the runner needs the refreshed Image/Finding source so live
    // descriptors, fresh-session replay, and rotation projections are real.
    this.agentRunner = new AgentRunner(this.ctx, {
      imageContextSource: this.ctx.imageContextSource,
      runRegistry: this.ctx.runRegistry,
      voiceOutputSink: this.ctx.voiceOutputSink ?? undefined,
      voiceExecutionGate: this.ctx.voiceBackendBridge?.beforeProvider.bind(
        this.ctx.voiceBackendBridge,
      ),
    });
    const runRegistry = this.ctx.runRegistry;
    this.ctx.a2aTaskMapper?.setAbortHook((taskId) => {
      runRegistry.abortA2ATask(taskId);
    });
    this.ctx.hostToolsBridge.start();

    // 3a. Run the durable-image startup recovery + retention pass and AWAIT
    // it BEFORE any channel can admit new image-bearing events: pending
    // admissions are re-resolved against their original admission clock (no
    // redelivery, no deadline reset), expired Available content is retired,
    // and owned orphan files are cleaned. The wait is bounded, and the
    // bound FAILS THE BOOT CLOSED (F1): if recovery is still outstanding
    // when it elapses, channels are NEVER started — an Image must not be
    // admitted before crash leftovers are resolved. The outstanding work
    // is retired safely (fence admissions, bounded sweep stop, bounded
    // delivery drain with continuation retirement); sweep state is durable,
    // so recovery resumes at the next boot.
    const imageStartup = await this.ctx.imageLifecycle.start();
    if (imageStartup.timedOut) {
      this.logger.error(
        { op: 'image_startup_recovery', code: 'BOOT_ABORTED_RECOVERY_TIMEOUT' },
        'daemon: image startup recovery did not settle within the bound; aborting boot before any channel starts (fail closed)',
      );
      try {
        this.ctx.imageIngestionCoordinator.fenceAdmissions();
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error fencing image admissions during boot abort');
      }
      try {
        await this.ctx.imageLifecycle.stop();
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error stopping image lifecycle during boot abort');
      }
      try {
        const drained = await this.ctx.imageIngestionCoordinator.drainActiveIngestion();
        // R1: retire continuations UNCONDITIONALLY before closure — the
        // startup-recovery continuation is not tracked in
        // activeDeliveries, so gating on the drain result would let a
        // wedged recovery with zero deliveries resume against a closed
        // database. No-op when nothing is live; also completes tracked
        // staging cleanup before the database closes (R2).
        const retired = await this.ctx.imageIngestionCoordinator.abandonActiveIngestion();
        if (drained.abandoned > 0 || retired.retired > 0) {
          this.logger.warn(
            {
              op: 'image_boot_abort_drain',
              abandoned: drained.abandoned,
              retired: retired.retired,
              stagingCleaned: retired.stagingCleaned,
              stagingFailed: retired.stagingFailed,
            },
            'daemon: image work outlived the boot-abort bounds; continuations retired before closure',
          );
        }
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error draining image ingestion during boot abort');
      }
      // Release the resources already acquired above this point, then
      // abort. Channels, queue processing, IPC, and the watchdog have not
      // started yet, so nothing else needs unwinding.
      try {
        await this.mcpRegistry.stopAll();
      } catch (cause) {
        this.logger.warn({ cause }, 'daemon: failed to stop MCP servers after startup abort');
      }
      try {
        this.ctx.hostToolsBridge.stop();
      } catch (cause) {
        this.logger.warn({ cause }, 'daemon: failed to stop host-tools bridge after startup abort');
      }
      return this.failStartup(
        'Image startup recovery did not complete within the bound',
        new DaemonError(
          'boot aborted: image startup recovery outstanding (fail closed; channels not started)',
        ),
      );
    } else if (imageStartup.report?.recoveryError) {
      // Diagnostics string stays in this log-free return value; the log
      // line below carries only that a retry is scheduled (P2-5: no
      // persisted error messages from the image subsystem).
      this.logger.warn(
        { op: 'image_startup_recovery', code: 'RETRY_SCHEDULED' },
        'daemon: image startup recovery pass failed; periodic sweeps will retry',
      );
    }

    // 4. Start channel connectors (non-fatal).
    try {
      await this.ctx.channelRegistry.startAll();
      this.logger.info('daemon: all channel connectors started');
    } catch (cause) {
      this.logger.error(
        { cause },
        'daemon: one or more channel connectors failed to start — continuing without them',
      );
    }

    // Inject sibling bot IDs for multi-connector self-filtering.
    injectSiblingBotIds(this.ctx.channelRegistry, this.logger);

    if (this.ctx.voiceServer && this.ctx.config.voice?.enabled) {
      try {
        await this.ctx.voiceServer.start(this.ctx.config.voice.host, this.ctx.config.voice.port);
      } catch (cause) {
        return this.failStartup(
          'Failed to start browser voice server',
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      }
    }

    // 4a. Reap stale A2A tasks (orphaned by purge/crash, or past TTL) before
    // dispatch starts, then keep reaping periodically.
    this.reapA2ATasks();
    this.a2aReaperTimer = setInterval(() => this.reapA2ATasks(), A2A_REAPER_INTERVAL_MS);
    this.a2aReaperTimer.unref();

    // 4b. Deliver owed A2A completion notifications (ADR 0003). Owed rows are
    // derived from task state, so a restart needs no recovery beyond ticking.
    // Like the reaper it is not restarted on reload; the batch window is fixed
    // until restart.
    if (this.ctx.a2aTaskMapper) {
      this.a2aNotifier = new A2ACompletionNotifier({
        taskRepo: this.ctx.repos.a2aTask,
        threadRepo: this.ctx.repos.thread,
        channelRepo: this.ctx.repos.channel,
        personaRepo: this.ctx.repos.persona,
        queueManager: this.ctx.queueManager,
        logger: this.logger,
        batchWindowSeconds: this.ctx.config.a2a.notifyBatchWindowSeconds,
        taskTtlMinutes: this.ctx.config.a2a.taskTtlMinutes,
      });
      this.a2aNotifier.start();
    }

    // 5. Start queue processing.
    this.ctx.queueManager.startProcessing((item) => this.agentRunner!.run(item));

    // 6. Start scheduler.
    this.ctx.scheduler.start();

    // 7. Write PID file (non-fatal).
    try {
      writePidFile(this.ctx.dataDir);
    } catch (cause) {
      this.logger.warn({ cause }, 'daemon: failed to write PID file');
    }

    // 8. Start IPC server.
    const ipcBase = join(this.ctx.dataDir, 'ipc/daemon');
    await Promise.all([
      ensureOwnerOnlyDir(join(ipcBase, 'input')),
      ensureOwnerOnlyDir(join(ipcBase, 'output')),
      ensureOwnerOnlyDir(join(ipcBase, 'errors')),
    ]);
    this.ipcServer = new DaemonIpcServer({
      inputDir: join(ipcBase, 'input'),
      outputDir: join(ipcBase, 'output'),
      errorsDir: join(ipcBase, 'errors'),
      logger: this.logger,
      commandHandler: (cmd: DaemonCommand): Promise<DaemonResponse> => this.handleIpcCommand(cmd),
    });
    this.ipcServer.start();
    this.logger.info('daemon: IPC server started');

    // 9. Mark running + start watchdog.
    this._state = 'running';
    this.startedAt = Date.now();
    this.logger.info('daemon: running');

    this.watchdog = new WatchdogNotifier({
      intervalMs: 10_000,
      logger: this.logger,
      dataDir: this.ctx.dataDir,
    });
    this.watchdog.start();
    this.watchdog.notifyReady();

    return ok(undefined);
  }

  // ---------------------------------------------------------------------------
  // Stop
  // ---------------------------------------------------------------------------

  /** Runs one A2A reaper pass; never throws. */
  private reapA2ATasks(): void {
    try {
      const result = this.ctx?.a2aTaskMapper?.reapStaleTasks();
      if (result === undefined) return;
      if (result.isErr()) {
        this.logger.warn({ err: result.error.message }, 'daemon: A2A reaper failed');
      } else if (result.value.length > 0) {
        this.logger.info({ count: result.value.length }, 'daemon: A2A reaper cleaned stale tasks');
      }
    } catch (cause) {
      this.logger.warn({ cause: String(cause) }, 'daemon: A2A reaper threw');
    }
  }

  async stop(): Promise<void> {
    if (this._state === 'stopped' || this._state === 'stopping') {
      return;
    }

    this._state = 'stopping';
    this.logger.info('daemon: stopping');

    if (this.a2aReaperTimer !== null) {
      clearInterval(this.a2aReaperTimer);
      this.a2aReaperTimer = null;
    }
    if (this.a2aNotifier !== null) {
      this.a2aNotifier.stop();
      this.a2aNotifier = null;
    }

    if (this.watchdog !== null) {
      this.watchdog.notifyStopping();
      this.watchdog.stop();
      this.watchdog = null;
    }

    if (this.ctx !== null) {
      try {
        await this.ctx.channelRegistry.stopAll();
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error stopping channel connectors');
      }

      this.ctx.scheduler.stop();
      // Before the database closes: revoke the leases of active script runs and wait for them.
      if (this.ctx.scriptService) {
        await this.ctx.scriptService.shutdown();
        this.ctx.hostToolsBridge.setScriptService(null);
      }

      await this.ctx.voiceSessionService?.shutdown();
      try {
        await this.ctx.voiceServer?.stop();
      } catch (cause) {
        this.logger.warn({ cause }, 'daemon: failed to stop browser voice server');
      }

      if (this.mcpRegistry !== null) {
        await this.mcpRegistry.stopAll();
        this.mcpRegistry = null;
      }

      this.ctx.sessionTracker.clearAll();
      this.ctx.queueManager.stopProcessing();
      this.ctx.hostToolsBridge.stop();
      await this.ctx.backgroundAgentManager?.shutdown();
      try {
        await this.ctx.observability.shutdown();
      } catch (cause) {
        this.logger.warn({ cause }, 'daemon: failed to shut down observability');
      }

      // Fence and drain ALL image work BEFORE the database closes (P1-2,
      // F3, F4):
      // 1) fence new ingestion admissions (no durable admission exists for
      //    a fenced delivery — the source must resend after restart),
      // 2) fence sweeps and drain the in-flight lifecycle pass BOUNDED; a
      //    wedged pass is fenced internally from further ledger writes,
      // 3) drain delivery-owned ingestion (admission → publication →
      //    commit-together enqueue) so no write hits a closed DB.
      // Anything still live at the drain bound is RETIRED in memory — the
      // recovery table is authoritative, so NO row is terminally marked:
      // pending Ingestion rows and retained sources stay exactly as they
      // are and next-boot recovery resolves them with canonical
      // precedence, exactly once.
      try {
        this.ctx.imageIngestionCoordinator.fenceAdmissions();
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error fencing image admissions');
      }
      try {
        const swept = await this.ctx.imageLifecycle.stop();
        if (!swept.drained) {
          this.logger.warn(
            { op: 'image_shutdown', code: 'LIFECYCLE_PASS_WEDGED_AFTER_BOUND' },
            'daemon: image lifecycle pass outlived the shutdown bound; its remaining phases are fenced from ledger writes',
          );
        }
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error draining image lifecycle');
      }
      try {
        const drained = await this.ctx.imageIngestionCoordinator.drainActiveIngestion();
        // R1: retire continuations UNCONDITIONALLY before closure (no-op
        // when empty). Lifecycle-owned recovery is not tracked in
        // activeDeliveries; the previous `abandoned > 0` guard let a
        // wedged recovery skip retirement and resume against a closed
        // database. Retirement also completes tracked staging cleanup
        // before SQLite closes (R2).
        const retired = await this.ctx.imageIngestionCoordinator.abandonActiveIngestion();
        if (drained.abandoned > 0 || retired.retired > 0) {
          this.logger.warn(
            {
              op: 'image_shutdown_drain',
              code: 'CONTINUATIONS_RETIRED_AFTER_BOUND',
              abandoned: drained.abandoned,
              retired: retired.retired,
              stagingCleaned: retired.stagingCleaned,
              stagingFailed: retired.stagingFailed,
            },
            'daemon: image ingestion outlived the shutdown drain; continuations retired without durable changes — the recovery table stays authoritative for next boot',
          );
        }
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error draining image ingestion');
      }
    }

    if (this.ipcServer !== null) {
      this.ipcServer.stop();
      this.ipcServer = null;
    }

    if (this.ctx !== null) {
      try {
        this.ctx.db.close();
      } catch (cause) {
        this.logger.error({ cause }, 'daemon: error closing database');
      }

      try {
        removePidFile(this.ctx.dataDir);
      } catch (cause) {
        this.logger.warn({ cause }, 'daemon: failed to remove PID file');
      }
    }

    this._state = 'stopped';
    this.startedAt = null;
    this.ctx = null;
    this.agentRunner = null;
    this.logger.info('daemon: stopped');
  }

  private async failStartup(message: string, cause: Error): Promise<Result<void, DaemonError>> {
    const context = this.ctx;
    this.ctx = null;
    this.agentRunner = null;
    this._state = 'error';

    if (context !== null) {
      try {
        await context.channelRegistry.stopAll();
      } catch (cleanupCause) {
        this.logger.warn(
          { cleanupCause },
          'daemon: failed to stop channel connectors after startup failure',
        );
      }
      context.scheduler.stop();
      if (context.scriptService) {
        await context.scriptService.shutdown();
        context.hostToolsBridge.setScriptService(null);
      }
      try {
        await context.voiceSessionService?.shutdown();
        await context.voiceServer?.stop();
      } catch (cleanupCause) {
        this.logger.warn(
          { cleanupCause },
          'daemon: failed to stop browser voice runtime after startup failure',
        );
      }
      if (this.mcpRegistry !== null) {
        await this.mcpRegistry.stopAll();
        this.mcpRegistry = null;
      }
      context.queueManager.stopProcessing();
      context.hostToolsBridge.stop();
      try {
        await context.backgroundAgentManager?.shutdown();
      } catch (cleanupCause) {
        this.logger.warn(
          { cleanupCause },
          'daemon: failed to stop background agents after startup failure',
        );
      }
      try {
        await context.observability.shutdown();
      } catch (cleanupCause) {
        this.logger.warn(
          { cleanupCause },
          'daemon: failed to stop observability after startup failure',
        );
      }
      try {
        context.db.close();
      } catch (cleanupCause) {
        this.logger.warn(
          { cleanupCause },
          'daemon: failed to close database after startup failure',
        );
      }
    }

    return err(new DaemonError(`${message}: ${cause.message}`, cause));
  }

  // ---------------------------------------------------------------------------
  // Health
  // ---------------------------------------------------------------------------

  health(): DaemonHealth {
    if (this.ctx === null) {
      return {
        state: this._state,
        uptime: 0,
        queueStats: { pending: 0, claimed: 0, processing: 0, deadLetter: 0 },
        activeChannels: [],
        schedulerRunning: false,
      };
    }

    return {
      state: this._state,
      uptime: this.startedAt !== null ? Date.now() - this.startedAt : 0,
      queueStats: this.ctx.queueManager.stats(),
      activeChannels: this.ctx.channelRegistry.listAll().map((c) => c.name),
      schedulerRunning: true,
    };
  }

  // ---------------------------------------------------------------------------
  // Reload
  // ---------------------------------------------------------------------------

  async reload(configPath?: string): Promise<Result<void, DaemonError>> {
    if (this._state !== 'running' || this.ctx === null) {
      return err(
        new DaemonError(`Cannot reload daemon in state '${this._state}' (expected 'running')`),
      );
    }

    // Overlapping reloads interleave stopAll/unregister/register on the shared
    // channel registry and orphan connectors that keep polling (Telegram 409s).
    if (this.reloading) {
      return err(new DaemonError('Reload already in progress'));
    }
    this.reloading = true;
    try {
      return await this.applyReload(configPath);
    } finally {
      this.reloading = false;
    }
  }

  private async applyReload(configPath?: string): Promise<Result<void, DaemonError>> {
    if (this.ctx === null) {
      return err(new DaemonError('Cannot reload daemon without a context'));
    }

    const effectivePath = configPath ?? this.ctx.configPath;
    if (effectivePath === null) {
      this.logger.info('daemon: reload requested but no configPath is known — skipping');
      return ok(undefined);
    }

    const configResult = loadConfig(effectivePath);
    if (configResult.isErr()) {
      return err(
        new DaemonError(
          `Failed to reload config: ${configResult.error.message}`,
          configResult.error,
        ),
      );
    }

    const oldConfig = this.ctx.config;
    // Image settings are fixed for the life of the process: the ingestion
    // coordinator, normalizer, retention timer and vision limits captured them
    // at bootstrap. Keep the running values so rebuilt connectors cannot select
    // or fetch under limits the coordinator would then reject.
    // The script runtime and the outbound attachment policy are fixed for the
    // life of the process too: the broker allowlist, the scripts root, the
    // limits and the attachment roots were captured at bootstrap.
    const newConfig: TalondConfig = {
      ...configResult.value,
      images: oldConfig.images,
      scripts: oldConfig.scripts,
      attachments: oldConfig.attachments,
    };
    if (JSON.stringify(oldConfig.scripts) !== JSON.stringify(configResult.value.scripts)) {
      this.logger.warn(
        'daemon: reload — scripts config changed; restart required to apply (running values kept)',
      );
    }
    if (JSON.stringify(oldConfig.images) !== JSON.stringify(configResult.value.images)) {
      this.logger.warn(
        'daemon: reload — images config changed; restart required to apply (running limits kept)',
      );
    }
    if (JSON.stringify(oldConfig.attachments) !== JSON.stringify(configResult.value.attachments)) {
      this.logger.warn(
        'daemon: reload — attachments config changed; restart required to apply (running roots and limits kept)',
      );
    }

    // Freeze voice admission and invalidate browser auth before personas,
    // skills, or MCP definitions become mutable. This preserves the policy
    // generation captured by every existing delegation.
    const voiceReload = this.ctx.voiceSessionService;
    const voiceConfigChanged = JSON.stringify(oldConfig.voice) !== JSON.stringify(newConfig.voice);
    if (voiceReload) {
      voiceReload.closeAdmission();
      voiceReload.bumpGeneration();
      if (this.ctx.voiceGeneration) this.ctx.voiceGeneration.value += 1;
    }
    const invalidated = this.ctx.voiceAuth?.invalidateRuntime();
    if (invalidated?.isErr()) {
      return err(
        new DaemonError('Failed to revoke browser voice authentication', invalidated.error),
      );
    }
    if (voiceReload) {
      await voiceReload.shutdown();
      if (voiceConfigChanged) {
        try {
          await this.ctx.voiceServer?.stop();
        } catch (cause) {
          this.logger.warn({ cause }, 'daemon: reload — failed to stop old browser voice server');
        }
      }
    }

    if (this.ctx.voiceAuth && !newConfig.voice?.enabled) this.ctx.voiceAuth.disable();

    if (this.ctx.voiceAuth && newConfig.voice?.enabled) {
      const voiceAccessToken = resolveVoiceAccessToken(newConfig);
      const voicePersonaName = newConfig.voice.persona ?? newConfig.personas[0]?.name;
      if (!voiceAccessToken || !voicePersonaName) {
        this.ctx.voiceAuth.disable();
        return err(new DaemonError('Failed to reload browser voice authentication'));
      }
      const rebound = this.ctx.voiceAuth.rebind(voiceAccessToken, `voice:${voicePersonaName}`);
      if (rebound.isErr()) {
        this.ctx.voiceAuth.disable();
        return err(new DaemonError('Failed to reload browser voice authentication', rebound.error));
      }
    }

    this.logger.info({ configPath: effectivePath }, 'daemon: applying hot-reload');

    // Log level — apply immediately.
    if (newConfig.logLevel !== oldConfig.logLevel) {
      this.logger.info(
        { from: oldConfig.logLevel, to: newConfig.logLevel },
        'daemon: log level changed — applying immediately',
      );
      this.logger.level = newConfig.logLevel;
    }

    // Channel diff.
    this.logChannelDiff(oldConfig, newConfig);

    // Persona diff.
    this.logPersonaDiff(oldConfig, newConfig);

    // Queue/scheduler config — require restart.
    if (JSON.stringify(oldConfig.queue) !== JSON.stringify(newConfig.queue)) {
      this.logger.warn('daemon: reload — queue config changed; restart required to apply');
    }
    if (JSON.stringify(oldConfig.scheduler) !== JSON.stringify(newConfig.scheduler)) {
      this.logger.warn('daemon: reload — scheduler config changed; restart required to apply');
    }
    if (JSON.stringify(oldConfig.a2a) !== JSON.stringify(newConfig.a2a)) {
      this.logger.warn('daemon: reload — a2a limits changed; restart required to apply');
    }
    // Providers are built once at bootstrap and keep their own config, so
    // edited provider settings (command, options such as baseUrl,
    // requestIdleTimeoutSeconds or commandTimeoutSeconds) are not picked up.
    const providerSettings = (config: TalondConfig): string =>
      JSON.stringify([config.agentRunner?.providers, config.backgroundAgent?.providers]);
    if (providerSettings(oldConfig) !== providerSettings(newConfig)) {
      this.logger.warn('daemon: reload — provider config changed; restart required to apply');
    }
    if (
      JSON.stringify(oldConfig.subagentCli) !== JSON.stringify(newConfig.subagentCli) ||
      JSON.stringify(oldConfig.subagentSandbox) !== JSON.stringify(newConfig.subagentSandbox) ||
      JSON.stringify(oldConfig.subagents) !== JSON.stringify(newConfig.subagents)
    ) {
      this.logger.warn(
        'daemon: reload — subscription sub-agent configuration changed; restart required to rebuild runners and verify the Codex dependency',
      );
    }

    // Container image change — warn.
    if (oldConfig.sandbox.image !== newConfig.sandbox.image) {
      this.logger.warn(
        { from: oldConfig.sandbox.image, to: newConfig.sandbox.image },
        'daemon: reload — container image changed — manual rolling restart required',
      );
    }

    // Reload personas.
    const personaReload = await this.ctx.personaLoader.loadFromConfig(newConfig.personas);
    if (personaReload.isErr()) {
      if (voiceReload && !voiceConfigChanged) voiceReload.openAdmission();
      return err(new DaemonError(`Failed to reload personas: ${personaReload.error.message}`));
    }

    // The scripts section is fixed, but personas just changed: repeat the
    // host-safety warning for the new persona set.
    const nativeToolsWarning = nativeToolsWithScriptsWarning(
      newConfig,
      this.ctx.scriptDockerMode ?? 'unknown',
    );
    if (nativeToolsWarning) {
      this.logger.warn(
        { personas: nativeToolsWarning.personas, dockerSocket: nativeToolsWarning.dockerSocket },
        nativeToolsWarning.message,
      );
    }

    // Rebuild the A2A agent-card registry in place (shared Map instance held by
    // A2ATaskMapper and A2AServer) so newly added personas are routable.
    if (this.ctx.a2aCardRegistry) {
      const rebuilt = buildAgentCardRegistry(personaReload.value);
      this.ctx.a2aCardRegistry.clear();
      for (const [name, card] of rebuilt) this.ctx.a2aCardRegistry.set(name, card);
    }

    // Reload skills.
    const skillLoader = new SkillLoader(this.logger);
    const loadedSkillsResult = await skillLoader.loadFromPersonaConfig(
      newConfig.personas,
      this.ctx.dataDir,
    );
    if (loadedSkillsResult.isErr()) {
      if (voiceReload && !voiceConfigChanged) voiceReload.openAdmission();
      return err(new DaemonError(`Failed to reload skills: ${loadedSkillsResult.error.message}`));
    }
    // Update loadedSkills in-place on the context (mutable field for reload).
    (this.ctx as unknown as { loadedSkills: DaemonContext['loadedSkills'] }).loadedSkills =
      loadedSkillsResult.value;

    // Rebuild MCP registrations.
    if (this.mcpRegistry !== null) {
      await this.mcpRegistry.stopAll();
    }
    this.mcpRegistry = new McpRegistry(this.logger);
    for (const skill of this.ctx.loadedSkills) {
      for (const server of skill.resolvedMcpServers) {
        try {
          this.mcpRegistry.register(server.name, server.config);
        } catch (cause) {
          this.logger.warn(
            { mcpServer: server.name, cause: String(cause) },
            'daemon: failed to register MCP server definition',
          );
        }
      }
    }
    await this.mcpRegistry.startAll();

    // Reconfigure channels: stop all → unregister → re-register → start.
    await this.ctx.channelRegistry.stopAll();
    for (const connector of this.ctx.channelRegistry.listAll()) {
      this.ctx.channelRegistry.unregister(connector.name);
    }
    registerChannels(newConfig, this.ctx.channelRegistry, {
      channelRepo: this.ctx.repos.channel,
      bindingRepo: this.ctx.repos.binding,
      personaRepo: this.ctx.repos.persona,
      messagePipeline: this.ctx.messagePipeline,
      logger: this.logger,
      threadRepo: this.ctx.repos.thread,
      messageRepo: this.ctx.repos.message,
      runRepo: this.ctx.repos.run,
      isPersonaLoaded: (name) => {
        const result = this.ctx!.personaLoader.getByName(name);
        return result.isOk() && result.value !== undefined;
      },
      auditLogger: this.ctx.auditLogger,
    });
    if (newConfig.voice?.enabled && this.ctx.voiceSessionService) {
      const voiceConnector = registerVoiceConnector(
        {
          channelRegistry: this.ctx.channelRegistry,
          channelRepo: this.ctx.repos.channel,
          threadRepository: this.ctx.repos.thread,
          sessionService: this.ctx.voiceSessionService,
          logger: this.logger,
        },
        BROWSER_VOICE_CHANNEL_NAME,
      );
      if (voiceConnector.isErr()) {
        this.logger.error(
          { cause: voiceConnector.error },
          'daemon: reload — failed to register browser voice connector',
        );
      }
    }
    try {
      await this.ctx.channelRegistry.startAll();
      this.logger.info('daemon: all channel connectors started');
    } catch (cause) {
      this.logger.error(
        { cause },
        'daemon: one or more channel connectors failed to start — continuing without them',
      );
    }
    injectSiblingBotIds(this.ctx.channelRegistry, this.logger);

    // Rebuild AgentRunner so it picks up the new loadedSkills.
    this.agentRunner = new AgentRunner(this.ctx, {
      imageContextSource: this.ctx.imageContextSource,
      runRegistry: this.ctx.runRegistry,
      voiceOutputSink: this.ctx.voiceOutputSink ?? undefined,
      voiceExecutionGate: this.ctx.voiceBackendBridge?.beforeProvider.bind(
        this.ctx.voiceBackendBridge,
      ),
    });

    // Update config snapshot.
    (this.ctx as { config: TalondConfig }).config = newConfig;
    if (this.ctx.voiceRuntimeConfig) this.ctx.voiceRuntimeConfig.current = newConfig;
    if (voiceReload && !voiceConfigChanged && newConfig.voice?.enabled) {
      voiceReload.openAdmission();
    } else if (voiceReload && voiceConfigChanged) {
      this.logger.warn(
        'daemon: reload — browser voice configuration changed; restart required to rebuild its provider and auth runtime',
      );
    } else if (!voiceReload && newConfig.voice?.enabled) {
      this.logger.warn(
        'daemon: reload — browser voice was enabled; restart required to initialize its provider and auth runtime',
      );
    }

    this.logger.info('daemon: hot-reload complete');
    return ok(undefined);
  }

  // ---------------------------------------------------------------------------
  // IPC command handler
  // ---------------------------------------------------------------------------

  private async handleIpcCommand(command: DaemonCommand): Promise<DaemonResponse> {
    const { randomUUID } = await import('crypto');
    const responseId = randomUUID();

    switch (command.command) {
      case 'status': {
        const healthData = this.health();
        const runRepo = this.ctx?.repos.run ?? null;
        const tokenUsage24h =
          runRepo === null
            ? undefined
            : runRepo.aggregateByPeriod(Date.now() - 24 * 60 * 60 * 1000).match(
                (aggregate) => ({
                  inputTokens: aggregate.total_input_tokens,
                  outputTokens: aggregate.total_output_tokens,
                  cacheReadTokens: aggregate.total_cache_read_tokens,
                  cacheWriteTokens: aggregate.total_cache_write_tokens,
                  costUsd: aggregate.total_cost_usd,
                }),
                () => undefined,
              );

        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: {
            uptimeMs: healthData.uptime,
            activeContainers: 0,
            queueDepth:
              healthData.queueStats.pending +
              healthData.queueStats.claimed +
              healthData.queueStats.processing,
            personaCount: this.ctx?.config.personas.length ?? 0,
            channelCount:
              this.ctx?.config.channels.filter((channel) => channel.enabled).length ?? 0,
            deadLetterCount: healthData.queueStats.deadLetter,
            ...(tokenUsage24h !== undefined ? { tokenUsage24h } : {}),
          },
        };
      }

      case 'reload': {
        const reloadConfigPath =
          typeof command.payload?.configPath === 'string' ? command.payload.configPath : undefined;
        const reloadResult = await this.reload(reloadConfigPath);
        if (reloadResult.isErr()) {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: reloadResult.error.message,
          };
        }
        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: {
            configReloaded: true,
            personasReloaded: true,
            channelsReloaded: true,
          },
        };
      }

      case 'shutdown': {
        setImmediate(() => {
          void this.stop();
        });
        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: { message: 'Shutdown initiated' },
        };
      }

      case 'queue-purge': {
        if (!this.ctx) {
          return { id: responseId, commandId: command.id, success: false, error: 'Daemon not running' };
        }

        // Default: purge pending, failed, and completed. Accept override via payload.
        type QS = 'pending' | 'claimed' | 'processing' | 'completed' | 'failed' | 'dead_letter';
        const validStatuses: readonly QS[] = [
          'pending',
          'claimed',
          'processing',
          'completed',
          'failed',
          'dead_letter',
        ];
        const requestedStatuses: QS[] = Array.isArray(command.payload?.statuses)
          ? (command.payload.statuses as string[]).filter((s): s is QS =>
              (validStatuses as readonly string[]).includes(s),
            )
          : ['pending', 'failed', 'completed'];

        const purgeResult = this.ctx.repos.queue.purge(requestedStatuses);
        if (purgeResult.isErr()) {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: purgeResult.error.message,
          };
        }

        this.logger.info(
          { purged: purgeResult.value, statuses: requestedStatuses },
          'daemon: queue purged',
        );

        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: { purged: purgeResult.value, statuses: requestedStatuses },
        };
      }

      case 'a2a-cancel': {
        // Runs inside the daemon so cancelTask's abort hook can stop an
        // in-flight run (a CLI-side DB cancel cannot).
        const mapper = this.ctx?.a2aTaskMapper ?? null;
        if (!mapper) {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: 'A2A is not available in this daemon',
          };
        }
        const taskId =
          typeof command.payload?.taskId === 'string' ? command.payload.taskId.trim() : '';
        if (taskId === '') {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: 'a2a-cancel requires payload.taskId',
          };
        }
        const reason =
          typeof command.payload?.reason === 'string' && command.payload.reason.trim() !== ''
            ? command.payload.reason.trim()
            : 'canceled via talonctl';

        const before = mapper.getTaskStatus(taskId);
        if (before.isErr()) {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: before.error.message,
          };
        }
        if (before.value === null) {
          return {
            id: responseId,
            commandId: command.id,
            success: true,
            data: { taskId, found: false, canceled: false },
          };
        }
        // An operator cancel is not the caller: the delegator must learn of it.
        const cancelResult = mapper.cancelTask(taskId, reason, { wakeCaller: true });
        if (cancelResult.isErr()) {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: cancelResult.error.message,
          };
        }
        const after = mapper.getTaskStatus(taskId);
        const state = after.isOk() && after.value ? after.value.state : before.value.state;
        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: { taskId, found: true, canceled: cancelResult.value, state },
        };
      }

      case 'run-list': {
        if (!this.ctx) {
          return { id: responseId, commandId: command.id, success: false, error: 'Daemon not running' };
        }
        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: { runs: this.ctx.runStopService.listRuns() },
        };
      }

      case 'run-cancel': {
        // Runs inside the daemon: only the daemon holds the abort switches.
        if (!this.ctx) {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: 'Daemon not running',
          };
        }
        const target =
          typeof command.payload?.target === 'string' ? command.payload.target.trim() : '';
        if (target === '') {
          return {
            id: responseId,
            commandId: command.id,
            success: false,
            error: 'run-cancel requires payload.target (a run ID or a thread ID)',
          };
        }
        const requester = { source: 'cli' as const, requestedBy: 'talonctl' };
        const stopService = this.ctx.runStopService;
        // A run ID wins; otherwise the target is a thread ID and every
        // foreground run of that thread is stopped, like `/stop` in the chat.
        if (this.ctx.runRegistry.get(target) !== null) {
          const result = stopService.stopRun(target, requester);
          return {
            id: responseId,
            commandId: command.id,
            success: true,
            data: {
              target,
              matched: 'run',
              stoppedRunIds: result.stopped && result.run ? [result.run.runId] : [],
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            },
          };
        }
        const stopped = stopService.stopThread(target, requester);
        return {
          id: responseId,
          commandId: command.id,
          success: true,
          data: {
            target,
            matched: stopped.length > 0 ? 'thread' : 'none',
            stoppedRunIds: stopped.map((run) => run.runId),
          },
        };
      }

      default: {
        const unknownCommand = command.command;
        return {
          id: responseId,
          commandId: command.id,
          success: false,
          error: `Unknown command: ${String(unknownCommand)}`,
        };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private logChannelDiff(oldConfig: TalondConfig, newConfig: TalondConfig): void {
    const oldNames = new Set(oldConfig.channels.map((c) => c.name));
    const newNames = new Set(newConfig.channels.map((c) => c.name));

    const added = newConfig.channels.filter((c) => !oldNames.has(c.name)).map((c) => c.name);
    const removed = oldConfig.channels.filter((c) => !newNames.has(c.name)).map((c) => c.name);

    if (added.length > 0) this.logger.info({ added }, 'daemon: reload — new channels detected');
    if (removed.length > 0) this.logger.info({ removed }, 'daemon: reload — channels removed');
  }

  private logPersonaDiff(oldConfig: TalondConfig, newConfig: TalondConfig): void {
    const oldNames = new Set(oldConfig.personas.map((p) => p.name));
    const newNames = new Set(newConfig.personas.map((p) => p.name));

    const added = newConfig.personas.filter((p) => !oldNames.has(p.name)).map((p) => p.name);
    const removed = oldConfig.personas.filter((p) => !newNames.has(p.name)).map((p) => p.name);
    const changed = newConfig.personas
      .filter((p) => {
        if (!oldNames.has(p.name)) return false;
        const old = oldConfig.personas.find((op) => op.name === p.name);
        return JSON.stringify(old) !== JSON.stringify(p);
      })
      .map((p) => p.name);

    if (added.length > 0) this.logger.info({ added: added }, 'daemon: reload — personas added');
    if (removed.length > 0)
      this.logger.info({ removed: removed }, 'daemon: reload — personas removed');
    if (changed.length > 0)
      this.logger.info({ changed: changed }, 'daemon: reload — personas changed');
  }
}

function resolveVoiceAccessToken(config: TalondConfig): string | undefined {
  const voice = config.voice;
  if (!voice?.enabled) return undefined;
  return (
    voice.accessToken ?? config.auth.providers[voice.accessTokenRef]?.apiKey ?? config.auth.apiKey
  );
}
