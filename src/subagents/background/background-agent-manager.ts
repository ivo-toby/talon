import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok, type Result } from 'neverthrow';
import type pino from 'pino';
import { BackgroundAgentError } from '../../core/errors/error-types.js';
import type { PersonaExecutionEnvConfig, ReasoningEffort } from '../../core/config/config-types.js';
import type { QueueManager } from '../../queue/queue-manager.js';
import type { BackgroundTask, BackgroundTaskResult } from './background-agent-types.js';
import type { BuiltinProfile } from './builtin-profiles.js';
import {
  BackgroundAgentProcess,
  type BackgroundAgentProcessOptions,
} from './background-agent-process.js';
import type { BackgroundTaskRepository } from '../../core/database/repositories/background-task-repository.js';
import type { ThreadRepository } from '../../core/database/repositories/thread-repository.js';
import type { ChannelRepository } from '../../core/database/repositories/channel-repository.js';
import type {
  CanonicalMcpServer,
  PreparedProviderResultFiles,
  ProviderResult,
} from '../../providers/provider-types.js';
import type { AgentProvider } from '../../providers/provider.js';
import { warnIfMcpAllowedToolsIgnored } from '../../providers/mcp-allowed-tools-support.js';
import type { ProviderRegistry } from '../../providers/provider-registry.js';
import type {
  ObservabilityService,
  StartedObservationHandle,
} from '../../observability/langfuse/observability-types.js';
import {
  createVoiceSafeLogger,
  createVoiceObservationContext,
  classifyVoiceChannelType,
  isVoiceObservationContext,
  startVoiceObservationSafely,
  type VoiceObservationContext,
  type VoicePrivacyClassification,
} from '../../observability/langfuse/voice-observation.js';
import type { ExecutionEnvManager } from '../../execution-env/execution-env-manager.js';
import type { OAuthTokenStore } from '../../auth/oauth-token-store.js';
import {
  assertMcpServersSafeForProvider,
  hasOAuthMcpAuth,
  resolveMcpServers,
} from '../../mcp/resolve-mcp-servers.js';
import type { HostToolsBridge } from '../../tools/host-tools-bridge.js';
import {
  generateBridgeSecret,
  TALOND_BRIDGE_SECRET_ENV,
} from '../../tools/host-tools-bridge-auth.js';
import { HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS } from '../../tools/tool-timeouts.js';

export interface SpawnBackgroundAgentInput {
  prompt: string;
  personaPrompt: string;
  threadContext?: string;
  /** Pre-formatted channel list so the background agent knows which channels are available. */
  channelContext?: string;
  /** Pre-formatted timestamp string so the background agent can reason about time. */
  timeContext?: string;
  /** Resolved tool instruction blocks for the persona's allowed tools. */
  toolInstructions?: string;
  /** When true, __talond_skill_loader MCP server is added so the agent can lazy-load skills. */
  hasSkills?: boolean;
  mcpServers: Record<string, CanonicalMcpServer>;
  personaId: string;
  workerPersonaId: string;
  threadId: string;
  channelId: string;
  channelName: string;
  provider?: string;
  /** When set, indicates the spawn used a named persona profile instead of the thread's persona. */
  profileName?: string;
  /**
   * Built-in profile. Its prompt replaces the persona text, tool instructions,
   * channel list and thread summary in the system prompt.
   */
  builtinProfile?: BuiltinProfile;
  /** Wait up to this long for a free slot instead of failing at once. */
  waitForSlotMs?: number;
  /** Ends the slot wait when the caller's run stops. Nothing is started then. */
  abortSignal?: AbortSignal;
  /** Ends the slot wait when the caller's run ends another way. Nothing is started then. */
  detachSignal?: AbortSignal;
  /** Model override for the provider (e.g. "claude-opus-4-6"). Passed through to the provider. */
  model?: string;
  /** Optional persona-level OpenAI/Codex reasoning effort. Passed through to capable providers. */
  reasoningEffort?: ReasoningEffort;
  workingDirectory?: string;
  timeoutMinutes?: number;
  traceparent?: string;
  /** Server-owned context inherited from a voice run; never supplied by the worker. */
  voiceObservation?: VoiceObservationContext;
  allowedMcpTools: string[];
  /** Voice-only host-tool families that remain approval-gated. */
  deniedMcpTools?: string[];
  sandbox?: boolean;
  controlDirectory?: string;
  executionEnvDefaults?: PersonaExecutionEnvConfig;
  /**
   * Disable provider-native shell and filesystem tools for this run. Set when
   * the spawning persona or the worker profile has `nativeTools: false`.
   */
  disableNativeTools?: boolean;
}

interface BackgroundAgentManagerDeps {
  repository: BackgroundTaskRepository;
  queueManager: QueueManager;
  maxConcurrent: number;
  defaultTimeoutMinutes: number;
  defaultProvider: string;
  providerRegistry: Pick<ProviderRegistry, 'get' | 'getDefault' | 'listEnabled' | 'hasProvider'>;
  logger: pino.Logger;
  processFactory?: (options: BackgroundAgentProcessOptions) => BackgroundAgentProcess;
  isPidAlive?: (pid: number) => boolean;
  readProcessCommandLine?: (pid: number) => string | null;
  observability?: ObservabilityService;
  executionEnvManager?: Pick<
    ExecutionEnvManager,
    'create' | 'upload' | 'destroyOwnedByTask'
  > | null;
  hostToolsSocketPath?: string;
  hostToolsBridge?: Pick<
    HostToolsBridge,
    'registerRunAuthentication' | 'unregisterRunAuthentication'
  >;
  /**
   * Token store used to materialize `Authorization: Bearer …` headers on
   * HTTP MCP servers that declare `auth: { kind: 'oauth2' }`. Optional so
   * existing test scaffolds that don't construct one keep working — when
   * absent, server entries with `auth` set are passed through unresolved
   * (and the MCP server is expected to 401 loudly).
   */
  oauthTokenStore?: OAuthTokenStore;
  /** Trusted persisted ownership used to classify completion diagnostics after restart. */
  threadRepository?: Pick<ThreadRepository, 'findById'>;
  channelRepository?: Pick<ChannelRepository, 'findById'>;
}

interface ManagedProcess {
  kill: () => void;
  cleanupPaths: string[];
  provider: AgentProvider;
  resultFiles?: PreparedProviderResultFiles;
  observation?: StartedObservationHandle;
  voiceObservation?: VoiceObservationContext;
}

interface SandboxContext {
  primaryExecutionEnvId: string;
  envWorkingDirectory: string;
  controlDirectory: string;
}

const MAX_STORED_OUTPUT = 100 * 1024;
const SLOT_POLL_INTERVAL_MS = 1000;
const SHUTTING_DOWN_MESSAGE = 'Daemon is shutting down; no background agent was started';

/** Sleeps `ms`, or less when one of the signals aborts first. */
function sleepUnlessSignalled(ms: number, signals: (AbortSignal | undefined)[]): Promise<void> {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      for (const signal of active) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const signal of active) signal.addEventListener('abort', done, { once: true });
  });
}

export class BackgroundAgentManager {
  private readonly processFactory: (
    options: BackgroundAgentProcessOptions,
  ) => BackgroundAgentProcess;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly readProcessCommandLine: (pid: number) => string | null;
  private readonly processes = new Map<string, ManagedProcess>();
  private stopping = false;
  private readonly waiters = new Map<string, Set<(task: BackgroundTask) => void>>();

  constructor(private readonly deps: BackgroundAgentManagerDeps) {
    this.processFactory = deps.processFactory ?? ((options) => new BackgroundAgentProcess(options));
    this.isPidAlive =
      deps.isPidAlive ??
      ((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
    this.readProcessCommandLine =
      deps.readProcessCommandLine ??
      ((pid) => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        } catch {
          return null;
        }
      });
  }

  setHostToolsBridge(
    hostToolsBridge: Pick<
      HostToolsBridge,
      'registerRunAuthentication' | 'unregisterRunAuthentication'
    >,
  ): void {
    (this.deps as { hostToolsBridge?: typeof hostToolsBridge }).hostToolsBridge = hostToolsBridge;
  }

  async spawn(input: SpawnBackgroundAgentInput): Promise<Result<string, BackgroundAgentError>> {
    const requestedProvider =
      typeof input.provider === 'string' && input.provider.trim().length > 0
        ? input.provider.trim()
        : undefined;

    // Explicit provider requests (from tool args) must be honored strictly.
    // If the requested provider is unavailable, fail with a clear error rather
    // than silently running on the wrong backend.
    let providerEntry;
    if (requestedProvider) {
      providerEntry = this.deps.providerRegistry.get(requestedProvider);
      if (!providerEntry) {
        const enabled = this.deps.providerRegistry.listEnabled().join(', ') || 'none';
        return err(
          new BackgroundAgentError(
            `Requested provider "${requestedProvider}" is not available. Enabled providers: ${enabled}.`,
          ),
        );
      }
    } else {
      providerEntry = this.deps.providerRegistry.getDefault([this.deps.defaultProvider]);
    }
    if (!providerEntry) {
      return err(
        new BackgroundAgentError(
          `No enabled background agent provider found (default: ${this.deps.defaultProvider})`,
        ),
      );
    }

    // Checked before the slot wait, so a spawn that can never run fails at once.
    if (input.builtinProfile && providerEntry.provider.enforcesMcpAllowedTools !== true) {
      return err(
        new BackgroundAgentError(
          `Built-in profile "${input.builtinProfile.name}" needs an openai-compatible background provider; "${providerEntry.provider.name}" does not enforce MCP allowedTools`,
        ),
      );
    }

    if (this.stopping) {
      return err(new BackgroundAgentError(SHUTTING_DOWN_MESSAGE));
    }
    const slot = await this.waitForSlot(input);
    if (slot.isErr()) {
      return err(slot.error);
    }

    const taskId = randomUUID();
    const spawnLogger = input.voiceObservation
      ? createVoiceSafeLogger(this.deps.logger)
      : this.deps.logger;
    spawnLogger.info(
      {
        taskId,
        personaId: input.personaId,
        ...(input.voiceObservation ? { voice: true } : { profileName: input.profileName }),
      },
      'background agent spawning',
    );
    const MIN_TIMEOUT_MINUTES = 15;
    const requested = input.timeoutMinutes ?? this.deps.defaultTimeoutMinutes;
    const timeoutMinutes = Math.max(MIN_TIMEOUT_MINUTES, requested);
    if (requested < MIN_TIMEOUT_MINUTES) {
      spawnLogger.warn(
        { taskId, requested, clamped: timeoutMinutes },
        'background-agent: timeout clamped to minimum',
      );
    }

    // Resolve the model name for telemetry: prefer the explicit override the
    // handler computed (tier 2/3 of the resolution chain), otherwise fall back
    // to the provider's configured defaultModel. This is the same string the
    // worker will actually run with, so LangFuse pricing lookups land on the
    // right model.
    const providerOptions = providerEntry.config.options;
    const observationModel =
      input.model ??
      (providerOptions && typeof providerOptions['defaultModel'] === 'string'
        ? providerOptions['defaultModel']
        : undefined);

    const inheritedVoiceObservation = isVoiceObservationContext(input.voiceObservation)
      ? input.voiceObservation
      : undefined;
    const voiceObservation = inheritedVoiceObservation
      ? createVoiceObservationContext({
          ...inheritedVoiceObservation,
          runId: taskId,
        })
      : undefined;

    // Start a LangFuse observation span if observability is available. Voice
    // spans are sanitized before entering the SDK; ordinary tracing is kept
    // byte-for-byte compatible with the existing background path.
    const observation = this.deps.observability
      ? voiceObservation
        ? startVoiceObservationSafely(
            this.deps.observability,
            input.traceparent ?? null,
            {
              type: 'agent',
              name: 'background-agent',
              input: { prompt: input.prompt, taskId, threadId: input.threadId },
              ...(observationModel ? { model: observationModel } : {}),
            },
            voiceObservation,
          )
        : this.deps.observability.startWithTraceparent(input.traceparent ?? null, {
            type: 'agent',
            name: 'background-agent',
            input: { prompt: input.prompt, taskId, threadId: input.threadId },
            ...(observationModel ? { model: observationModel } : {}),
            trace: {
              userId: undefined,
              tags: ['background-agent', `provider:${providerEntry.provider.name}`],
            },
          })
      : undefined;

    const childTraceparent = observation?.getTraceparent() ?? undefined;
    const bridgeSecret = generateBridgeSecret();

    const systemPrompt = this.buildSystemPrompt({
      builtinProfile: input.builtinProfile,
      personaPrompt: input.personaPrompt,
      taskPrompt: input.prompt,
      taskId,
      threadId: input.threadId,
      channelName: input.channelName,
      threadContext: input.threadContext,
      channelContext: input.channelContext,
      timeContext: input.timeContext,
      toolInstructions: input.toolInstructions,
    });

    const sandboxContextResult = input.sandbox
      ? await this.createSandboxContext(taskId, input)
      : ok<SandboxContext | null, BackgroundAgentError>(null);
    if (sandboxContextResult.isErr()) {
      observation?.end();
      return err(sandboxContextResult.error);
    }
    const sandboxContext = sandboxContextResult.value;

    const workerMcpServers = this.buildWorkerMcpServers({
      baseMcpServers: input.mcpServers,
      taskId,
      threadId: input.threadId,
      workerPersonaId: input.workerPersonaId,
      allowedMcpTools: input.allowedMcpTools,
      bridgeSecret,
      ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      traceparent: childTraceparent,
      sandboxContext,
      hasSkills: input.hasSkills ?? false,
    });

    // Materialize dynamic auth (OAuth bearers) on HTTP MCP entries the
    // same way the foreground agent-runner path does in
    // src/daemon/agent-runner.ts. Without this step a background run
    // would receive raw `auth: { kind: 'oauth2' }` entries and the
    // remote MCP would 401 because the Authorization header is never
    // injected (issue surfaced in PR #212 codex review). When no token
    // store is provided we pass through unresolved — the MCP server
    // will surface the failure clearly, but still reject provider-expandable
    // header/env values before they reach a provider.
    let resolvedWorkerMcpServers: Record<string, CanonicalMcpServer>;
    try {
      if (this.deps.oauthTokenStore) {
        resolvedWorkerMcpServers = await resolveMcpServers(workerMcpServers, {
          tokenStore: this.deps.oauthTokenStore,
        });
      } else {
        assertMcpServersSafeForProvider(workerMcpServers);
        resolvedWorkerMcpServers = workerMcpServers;
      }
    } catch (cause) {
      observation?.end();
      this.cleanupPaths(this.mergeCleanupPaths([], sandboxContext));
      await this.destroyOwnedExecutionEnv(taskId, voiceObservation !== undefined);
      return err(
        new BackgroundAgentError(
          `Failed to prepare MCP servers for background agent: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause instanceof Error ? cause : undefined,
        ),
      );
    }
    const disableNativeShellAndFilesystemTools =
      input.disableNativeTools === true || hasOAuthMcpAuth(workerMcpServers);
    warnIfMcpAllowedToolsIgnored(providerEntry.provider, workerMcpServers, spawnLogger, {
      taskId,
    });

    const invocationResult = providerEntry.provider.prepareBackgroundInvocation({
      prompt: input.prompt,
      systemPrompt,
      mcpServers: resolvedWorkerMcpServers,
      ...(disableNativeShellAndFilesystemTools
        ? { disableNativeShellAndFilesystemTools: true }
        : {}),
      cwd: sandboxContext?.controlDirectory ?? input.workingDirectory ?? process.cwd(),
      timeoutMs: timeoutMinutes * 60 * 1000,
      traceparent: childTraceparent,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    });
    if (invocationResult.isErr()) {
      observation?.end();
      this.cleanupPaths(this.mergeCleanupPaths([], sandboxContext));
      await this.destroyOwnedExecutionEnv(taskId, voiceObservation !== undefined);
      return err(invocationResult.error);
    }

    const invocation = invocationResult.value;
    const cleanupPaths = this.mergeCleanupPaths(invocation.cleanupPaths, sandboxContext);

    const createResult = this.deps.repository.create({
      id: taskId,
      personaId: input.workerPersonaId,
      providerName: providerEntry.provider.name,
      threadId: input.threadId,
      channelId: input.channelId,
      prompt: input.prompt,
      workingDirectory: input.workingDirectory ?? null,
      status: 'running',
      output: null,
      error: null,
      pid: null,
      timeoutMinutes,
      profileName: input.profileName ?? input.builtinProfile?.name ?? null,
      parentTraceparent: input.traceparent ?? null,
      sandboxEnabled: input.sandbox ?? false,
      primaryExecutionEnvId: sandboxContext?.primaryExecutionEnvId ?? null,
    });

    if (createResult.isErr()) {
      observation?.end();
      this.cleanupPaths(cleanupPaths);
      await this.destroyOwnedExecutionEnv(taskId, voiceObservation !== undefined);
      return err(new BackgroundAgentError(createResult.error.message, createResult.error));
    }

    if (sandboxContext && input.workingDirectory) {
      const uploadResult = await this.deps.executionEnvManager!.upload({
        envId: sandboxContext.primaryExecutionEnvId,
        sourcePath: input.workingDirectory,
        destinationPath: sandboxContext.envWorkingDirectory,
        recursive: true,
        allowedHostRoots: [input.workingDirectory],
      });
      if (uploadResult.isErr()) {
        observation?.end();
        this.deps.repository.updateStatus(taskId, 'failed', undefined, uploadResult.error.message);
        this.cleanupPaths(cleanupPaths);
        await this.destroyOwnedExecutionEnv(taskId, voiceObservation !== undefined);
        return err(new BackgroundAgentError(uploadResult.error.message, uploadResult.error));
      }
    }

    const processInstance = this.processFactory({
      command: invocation.command,
      args: invocation.args,
      cwd: invocation.cwd,
      stdin: invocation.stdin,
      env: this.buildProviderEnv(taskId, invocation.env, sandboxContext),
      ...(invocation.inheritEnv === false ? { inheritEnv: false } : {}),
      timeoutMs: invocation.timeoutMs,
    });

    // Shutdown can run during the awaits above. Nothing may start after it.
    if (this.stopping) {
      observation?.end();
      this.deps.repository.updateStatus(taskId, 'cancelled', undefined, 'Daemon shutting down');
      this.cleanupPaths(cleanupPaths);
      await this.destroyOwnedExecutionEnv(taskId, voiceObservation !== undefined);
      return err(new BackgroundAgentError(SHUTTING_DOWN_MESSAGE));
    }

    this.deps.hostToolsBridge?.registerRunAuthentication({
      runId: taskId,
      threadId: input.threadId,
      personaId: input.workerPersonaId,
      bridgeSecret,
      ...(input.builtinProfile ? { builtinProfile: input.builtinProfile.name } : {}),
      ...(voiceObservation && input.deniedMcpTools
        ? { deniedToolNames: input.deniedMcpTools }
        : {}),
      ...(childTraceparent ? { traceparent: childTraceparent } : {}),
      ...(voiceObservation ? { voiceObservation } : {}),
    });

    const startResult = processInstance.start();
    if (startResult.isErr()) {
      this.deps.hostToolsBridge?.unregisterRunAuthentication(taskId);
      observation?.end();
      this.deps.repository.updateStatus(taskId, 'failed', undefined, startResult.error.message);
      this.cleanupPaths(cleanupPaths);
      await this.destroyOwnedExecutionEnv(taskId, voiceObservation !== undefined);
      return err(startResult.error);
    }

    const { pid, completion } = startResult.value;
    if (pid !== null) {
      this.deps.repository.updatePid(taskId, pid);
    }

    this.processes.set(taskId, {
      kill: () => processInstance.kill(),
      cleanupPaths,
      provider: providerEntry.provider,
      resultFiles: invocation.resultFiles,
      observation,
      ...(voiceObservation ? { voiceObservation } : {}),
    });

    const isVoiceCompletion = voiceObservation !== undefined;
    void completion
      .then((result) => this.handleCompletion(taskId, result))
      .catch((cause) => {
        if (isVoiceCompletion) {
          createVoiceSafeLogger(this.deps.logger).error(
            { taskId, voice: true, errorCategory: 'unknown' },
            'background-agent: voice completion handling failed',
          );
        } else {
          this.deps.logger.error(
            { err: cause, taskId },
            'background-agent: completion handling failed',
          );
        }
      });

    return ok(taskId);
  }

  getTask(taskId: string): Result<BackgroundTask | null, BackgroundAgentError> {
    const result = this.deps.repository.findById(taskId);
    return result.isOk()
      ? ok(result.value)
      : err(new BackgroundAgentError(result.error.message, result.error));
  }

  listTasksForThread(threadId: string, limit = 10): Result<BackgroundTask[], BackgroundAgentError> {
    const result = this.deps.repository.findByThread(threadId, limit);
    return result.isOk()
      ? ok(result.value)
      : err(new BackgroundAgentError(result.error.message, result.error));
  }

  getResult(taskId: string): Result<BackgroundTaskResult | null, BackgroundAgentError> {
    const taskResult = this.getTask(taskId);
    if (taskResult.isErr()) {
      return err(taskResult.error);
    }

    const task = taskResult.value;
    if (!task) {
      return ok(null);
    }

    const durationSeconds =
      task.completedAt && task.startedAt
        ? Math.max(0, Math.round((task.completedAt - task.startedAt) / 1000))
        : 0;

    return ok({
      taskId: task.id,
      providerName: task.providerName,
      status: task.status,
      output: task.output,
      error: task.error,
      durationSeconds,
    });
  }

  async cancel(taskId: string): Promise<Result<boolean, BackgroundAgentError>> {
    const taskResult = this.deps.repository.findById(taskId);
    if (taskResult.isErr()) {
      return err(new BackgroundAgentError(taskResult.error.message, taskResult.error));
    }
    if (!taskResult.value || taskResult.value.status !== 'running') {
      return ok(false);
    }

    const managedProcess = this.processes.get(taskId);
    managedProcess?.kill();
    if (managedProcess) {
      managedProcess.observation?.update({ statusMessage: 'Cancelled by user' });
      managedProcess.observation?.end();
    }
    const updateResult = this.deps.repository.updateStatus(
      taskId,
      'cancelled',
      undefined,
      'Cancelled by user',
    );
    this.resolveWaiters(taskId);
    // A persisted task may outlive its in-memory process after a restart.
    // Treat that missing classification as unknown so cleanup failures stay
    // content-free instead of falling back to the ordinary raw-error log.
    const privacy = this.classifyTaskPrivacy(taskResult.value, managedProcess?.voiceObservation);
    this.cleanupTask(taskId);
    await this.destroyOwnedExecutionEnv(taskId, privacy);

    return updateResult.isOk()
      ? ok(true)
      : err(new BackgroundAgentError(updateResult.error.message, updateResult.error));
  }

  async recoverOrphanedTasks(): Promise<void> {
    const result = this.deps.repository.findActive();
    if (result.isErr()) {
      createVoiceSafeLogger(this.deps.logger).error(
        { err: result.error },
        'background-agent: failed to load active tasks',
      );
      return;
    }

    for (const task of result.value) {
      if (!task.pid) {
        this.deps.repository.updateStatus(
          task.id,
          'failed',
          undefined,
          'daemon restarted during execution',
        );
        await this.destroyOwnedExecutionEnv(task.id, this.classifyTaskPrivacy(task));
        continue;
      }

      if (!this.isPidAlive(task.pid)) {
        this.deps.repository.updateStatus(
          task.id,
          'failed',
          undefined,
          'daemon restarted during execution',
        );
        await this.destroyOwnedExecutionEnv(task.id, this.classifyTaskPrivacy(task));
        continue;
      }

      const commandLine = this.readProcessCommandLine(task.pid);
      if (
        !commandLine ||
        !this.enabledProviderCommands().some((command) => commandLine.includes(command))
      ) {
        this.deps.repository.updateStatus(
          task.id,
          'failed',
          undefined,
          'daemon restarted during execution (pid reused)',
        );
        await this.destroyOwnedExecutionEnv(task.id, this.classifyTaskPrivacy(task));
        continue;
      }

      this.deps.repository.updateStatus(
        task.id,
        'failed',
        undefined,
        'daemon restarted during execution (cannot reattach)',
      );
      await this.destroyOwnedExecutionEnv(task.id, this.classifyTaskPrivacy(task));
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const [taskId, process] of this.processes) {
      process.kill();
      process.observation?.update({ statusMessage: 'Daemon shutting down' });
      process.observation?.end();
      this.deps.repository.updateStatus(taskId, 'cancelled', undefined, 'Daemon shutting down');
      this.resolveWaiters(taskId);
      this.cleanupTask(taskId);
      await this.destroyOwnedExecutionEnv(
        taskId,
        this.classifyTaskPrivacyById(taskId, process.voiceObservation),
      );
    }
    this.processes.clear();
  }

  private async handleCompletion(
    taskId: string,
    result: Result<unknown, BackgroundAgentError>,
  ): Promise<void> {
    const currentTaskResult = this.deps.repository.findById(taskId);
    if (currentTaskResult.isErr() || !currentTaskResult.value) {
      this.cleanupTask(taskId);
      return;
    }

    if (currentTaskResult.value.status === 'cancelled') {
      this.cleanupTask(taskId);
      return;
    }

    const task = currentTaskResult.value;
    const managedProcess = this.processes.get(taskId);
    const privacy = this.classifyTaskPrivacy(task, managedProcess?.voiceObservation);

    if (result.isErr()) {
      this.deps.repository.updateStatus(
        taskId,
        'failed',
        undefined,
        this.truncate(result.error.message),
      );
      this.notifyCompletion(taskId, privacy);
      managedProcess?.observation?.update({ statusMessage: result.error.message });
      managedProcess?.observation?.end();
      this.cleanupTask(taskId);
      await this.destroyOwnedExecutionEnv(taskId, privacy);
      return;
    }

    const processResult = result.value as {
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
    };
    let parsedResult: ProviderResult;
    try {
      parsedResult = managedProcess
        ? managedProcess.provider.parseBackgroundResult(
            {
              stdout: processResult.stdout,
              stderr: processResult.stderr,
              exitCode: processResult.exitCode,
              timedOut: processResult.timedOut,
            },
            managedProcess.resultFiles,
          )
        : {
            output: processResult.stdout,
            stderr: processResult.stderr,
            exitCode: processResult.exitCode,
            timedOut: processResult.timedOut,
          };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const debugOutput =
        processResult.stderr.trim().length > 0
          ? `${processResult.stdout}\n\nstderr:\n${processResult.stderr}`
          : processResult.stdout;
      this.deps.repository.updateStatus(
        taskId,
        'failed',
        this.truncate(debugOutput),
        this.truncate(message),
      );
      this.notifyCompletion(taskId, privacy);
      managedProcess?.observation?.update({ statusMessage: message });
      managedProcess?.observation?.end();
      this.cleanupTask(taskId);
      await this.destroyOwnedExecutionEnv(taskId, privacy);
      return;
    }

    let finalStatus: string;
    let finalStatusMessage: string | undefined;
    if (parsedResult.timedOut) {
      finalStatus = 'timed_out';
      finalStatusMessage = 'Process timed out';
      this.deps.repository.updateStatus(
        taskId,
        'timed_out',
        this.truncate(parsedResult.output),
        finalStatusMessage,
      );
    } else if (parsedResult.exitCode === 0) {
      finalStatus = 'completed';
      this.deps.repository.updateStatus(taskId, 'completed', this.truncate(parsedResult.output));
    } else {
      finalStatus = 'failed';
      finalStatusMessage =
        parsedResult.stderr || `Process exited with code ${parsedResult.exitCode}`;
      this.deps.repository.updateStatus(
        taskId,
        'failed',
        this.truncate(parsedResult.output),
        this.truncate(finalStatusMessage),
      );
    }

    // Forward provider-reported token usage and cost so LangFuse can show what
    // the worker actually consumed. Snake_case keys match Anthropic's API
    // fields and LangFuse's pricing regexes (e.g. "^input" → input_tokens),
    // mirroring the foreground emit in src/daemon/agent-runner.ts.
    const usage = parsedResult.usage;
    const usageDetails = usage
      ? {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          cache_read_input_tokens: usage.cacheReadTokens ?? 0,
          cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
        }
      : undefined;
    const costDetails =
      usage?.totalCostUsd !== undefined ? { totalCostUsd: usage.totalCostUsd } : undefined;

    managedProcess?.observation?.update({
      output: parsedResult.output?.trim(),
      statusMessage: finalStatusMessage ?? finalStatus,
      ...(usageDetails ? { usageDetails } : {}),
      ...(costDetails ? { costDetails } : {}),
    });
    managedProcess?.observation?.end();

    this.notifyCompletion(taskId, privacy);
    this.cleanupTask(taskId);
    await this.destroyOwnedExecutionEnv(taskId, privacy);
  }

  /** Resolves waiters with the stored task, without queuing a completion message. */
  private resolveWaiters(taskId: string): void {
    const waiting = this.waiters.get(taskId);
    if (!waiting || waiting.size === 0) return;
    const taskResult = this.deps.repository.findById(taskId);
    if (taskResult.isErr() || !taskResult.value) return;
    this.waiters.delete(taskId);
    for (const resolve of [...waiting]) {
      resolve(taskResult.value);
    }
  }

  /** Hands the finished task to its waiters; with none, queues the completion message. */
  private notifyCompletion(taskId: string, privacy?: VoicePrivacyClassification): void {
    const waiting = this.waiters.get(taskId);
    if (waiting && waiting.size > 0) {
      const taskResult = this.deps.repository.findById(taskId);
      if (taskResult.isOk() && taskResult.value) {
        this.waiters.delete(taskId);
        for (const resolve of [...waiting]) {
          resolve(taskResult.value);
        }
        return;
      }
    }
    this.enqueueNotification(taskId, privacy);
  }

  /**
   * Waits until fewer than `maxConcurrent` tasks run, at most
   * `input.waitForSlotMs`. A stop or end of the caller's run ends the wait
   * with an error, and nothing is started.
   */
  private async waitForSlot(
    input: Pick<SpawnBackgroundAgentInput, 'waitForSlotMs' | 'abortSignal' | 'detachSignal'>,
  ): Promise<Result<void, BackgroundAgentError>> {
    const deadline = Date.now() + (input.waitForSlotMs ?? 0);
    for (;;) {
      if (input.abortSignal?.aborted) {
        return err(
          new BackgroundAgentError(
            'Run stopped before a background slot was free; nothing was started',
          ),
        );
      }
      if (input.detachSignal?.aborted) {
        return err(
          new BackgroundAgentError(
            'Run ended before a background slot was free; nothing was started',
          ),
        );
      }
      if (this.stopping) {
        return err(new BackgroundAgentError(SHUTTING_DOWN_MESSAGE));
      }
      const countResult = this.deps.repository.countActive();
      if (countResult.isErr()) {
        return err(new BackgroundAgentError(countResult.error.message, countResult.error));
      }
      if (countResult.value < this.deps.maxConcurrent) {
        return ok(undefined);
      }
      if (Date.now() + SLOT_POLL_INTERVAL_MS > deadline) {
        return err(
          new BackgroundAgentError(
            `Background agent concurrency limit reached (${this.deps.maxConcurrent})`,
          ),
        );
      }
      await sleepUnlessSignalled(SLOT_POLL_INTERVAL_MS, [input.abortSignal, input.detachSignal]);
    }
  }

  /**
   * Resolves with the finished task, or null on timeout or abort. A timed-out
   * or aborted waiter is removed, so the completion message still goes out.
   */
  waitForTask(
    taskId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BackgroundTask | null> {
    const current = this.deps.repository.findById(taskId);
    if (current.isOk() && current.value && current.value.status !== 'running') {
      return Promise.resolve(current.value);
    }
    if (signal?.aborted) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const finish = (task: BackgroundTask | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this.waiters.get(taskId);
        set?.delete(onDone);
        if (set && set.size === 0) {
          this.waiters.delete(taskId);
        }
        resolve(task);
      };
      const onDone = (task: BackgroundTask): void => finish(task);
      const onAbort = (): void => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      let set = this.waiters.get(taskId);
      if (!set) {
        set = new Set();
        this.waiters.set(taskId, set);
      }
      set.add(onDone);
    });
  }

  private enqueueNotification(taskId: string, privacy?: VoicePrivacyClassification): void {
    const taskResult = this.deps.repository.findById(taskId);
    if (taskResult.isErr() || !taskResult.value) {
      return;
    }

    const task = taskResult.value;
    // A completion can arrive after the process map was cleared during a
    // restart. Derive privacy from persisted task/thread/channel state.
    const diagnosticPrivacy = privacy ?? this.classifyTaskPrivacy(task);
    const voiceCompletion = diagnosticPrivacy !== 'nonvoice';
    const title = this.notificationTitle(task.status);
    const preview = task.prompt.length > 80 ? `${task.prompt.slice(0, 77)}...` : task.prompt;
    const summary = this.notificationSummary(task).slice(0, 500);
    const durationSeconds =
      task.completedAt && task.startedAt
        ? Math.max(0, Math.round((task.completedAt - task.startedAt) / 1000))
        : 0;

    const content = [
      `[Background Task ${title}] Task ${task.id}: "${preview}"`,
      `Status: ${task.status}`,
      `Provider: ${task.providerName}`,
      `Output summary: ${summary}`,
      `Working directory: ${task.workingDirectory ?? 'n/a'}`,
      `Duration: ${durationSeconds}s`,
    ].join('\n');

    const notifyResult = this.deps.queueManager.enqueue(task.threadId, 'collaboration', {
      personaId: task.personaId,
      kind: 'background_task_notification',
      taskId: task.id,
      providerName: task.providerName,
      status: task.status,
      content,
    });
    if (notifyResult.isErr()) {
      if (voiceCompletion) {
        createVoiceSafeLogger(this.deps.logger).error(
          { taskId: task.id, voice: true, errorCategory: 'unknown' },
          'background-agent: failed to enqueue voice completion notification',
        );
      } else {
        this.deps.logger.error(
          { taskId: task.id, err: notifyResult.error },
          'background-agent: failed to enqueue completion notification',
        );
      }
    }

    const messageResult = this.deps.queueManager.enqueue(task.threadId, 'message', {
      personaId: task.personaId,
      content,
      providerName: task.providerName,
    });
    if (messageResult.isErr()) {
      if (voiceCompletion) {
        createVoiceSafeLogger(this.deps.logger).error(
          { taskId: task.id, voice: true, errorCategory: 'unknown' },
          'background-agent: failed to enqueue voice completion message',
        );
      } else {
        this.deps.logger.error(
          { taskId: task.id, err: messageResult.error },
          'background-agent: failed to enqueue completion message',
        );
      }
    }
  }

  private cleanupTask(taskId: string): void {
    this.deps.hostToolsBridge?.unregisterRunAuthentication(taskId);
    const managedProcess = this.processes.get(taskId);
    if (managedProcess) {
      this.cleanupPaths(managedProcess.cleanupPaths);
      this.processes.delete(taskId);
    }
  }

  private cleanupPaths(paths: string[]): void {
    for (const path of new Set(paths)) {
      rmSync(path, { recursive: true, force: true });
    }
  }

  private async createSandboxContext(
    taskId: string,
    input: SpawnBackgroundAgentInput,
  ): Promise<Result<SandboxContext, BackgroundAgentError>> {
    if (!this.deps.executionEnvManager) {
      return err(
        new BackgroundAgentError(
          'Sandboxed background agents require execution environment support to be enabled',
        ),
      );
    }

    const controlDirectory =
      input.controlDirectory ?? mkdtempSync(join(tmpdir(), `talon-bg-control-${taskId}-`));
    mkdirSync(controlDirectory, { recursive: true, mode: 0o700 });

    const envResult = await this.deps.executionEnvManager.create({
      threadId: input.threadId,
      personaId: input.workerPersonaId,
      ownerTaskId: taskId,
      ...(input.executionEnvDefaults?.baseSnapshot
        ? { baseSnapshot: input.executionEnvDefaults.baseSnapshot }
        : {}),
      ...(input.executionEnvDefaults?.workingDirectory
        ? { workingDirectory: input.executionEnvDefaults.workingDirectory }
        : {}),
      ...(input.executionEnvDefaults?.resourceLimits
        ? { resourceLimits: input.executionEnvDefaults.resourceLimits }
        : {}),
    });

    if (envResult.isErr()) {
      this.cleanupPaths([controlDirectory]);
      return err(new BackgroundAgentError(envResult.error.message, envResult.error));
    }

    return ok({
      primaryExecutionEnvId: envResult.value.id,
      envWorkingDirectory: envResult.value.workingDirectory,
      controlDirectory,
    });
  }

  private buildWorkerMcpServers(options: {
    baseMcpServers: Record<string, CanonicalMcpServer>;
    taskId: string;
    threadId: string;
    workerPersonaId: string;
    allowedMcpTools: string[];
    bridgeSecret: string;
    workingDirectory?: string;
    traceparent?: string;
    sandboxContext: SandboxContext | null;
    hasSkills: boolean;
  }): Record<string, CanonicalMcpServer> {
    const mcpServers: Record<string, CanonicalMcpServer> = {
      ...options.baseMcpServers,
    };

    if (!this.deps.hostToolsSocketPath) {
      return mcpServers;
    }

    // Host tools are only mounted when the persona has allowed tool capabilities.
    if (options.allowedMcpTools.length > 0) {
      mcpServers.__talond_host_tools = {
        transport: 'stdio',
        command: process.execPath,
        args: [join(import.meta.dirname, '../../../dist/tools/host-tools-mcp-server.js')],
        // Same client-side MCP request timeout as the foreground runner: a
        // Mastra-based worker would otherwise cut host tools at 60 s.
        timeoutMs: HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS,
        env: {
          [TALOND_BRIDGE_SECRET_ENV]: options.bridgeSecret,
          TALOND_SOCKET: this.deps.hostToolsSocketPath,
          TALOND_RUN_ID: options.taskId,
          TALOND_THREAD_ID: options.threadId,
          TALOND_PERSONA_ID: options.workerPersonaId,
          TALOND_ALLOWED_TOOLS: options.allowedMcpTools.join(','),
          TALOND_TRACEPARENT: options.traceparent ?? '',
          TALOND_BACKGROUND_TASK_ID: options.taskId,
          ...this.buildAllowedHostRootsEnv({
            workingDirectory: options.workingDirectory,
            sandboxContext: options.sandboxContext,
          }),
          ...(options.sandboxContext
            ? { TALOND_PRIMARY_EXECUTION_ENV_ID: options.sandboxContext.primaryExecutionEnvId }
            : {}),
        },
      };
    }

    // Skill loader is mounted independently of host tools — a persona may have
    // skills but no other host-tool capabilities, and lazy loading must still work.
    if (options.hasSkills) {
      mcpServers.__talond_skill_loader = {
        transport: 'stdio',
        command: process.execPath,
        args: [join(import.meta.dirname, '../../../dist/tools/skill-loader-mcp-server.js')],
        env: {
          [TALOND_BRIDGE_SECRET_ENV]: options.bridgeSecret,
          TALOND_SOCKET: this.deps.hostToolsSocketPath,
          TALOND_RUN_ID: options.taskId,
          TALOND_THREAD_ID: options.threadId,
          TALOND_PERSONA_ID: options.workerPersonaId,
          TALOND_TRACEPARENT: options.traceparent ?? '',
          TALOND_BACKGROUND_TASK_ID: options.taskId,
        },
      };
    }

    return mcpServers;
  }

  private buildAllowedHostRootsEnv(options: {
    workingDirectory?: string;
    sandboxContext: SandboxContext | null;
  }): Record<string, string> {
    const allowedHostRoots: string[] = [];

    if (options.workingDirectory) {
      allowedHostRoots.push(options.workingDirectory);
    }
    if (options.sandboxContext) {
      allowedHostRoots.push(options.sandboxContext.controlDirectory);
    }

    return allowedHostRoots.length > 0
      ? { TALOND_ALLOWED_HOST_ROOTS: JSON.stringify(allowedHostRoots) }
      : {};
  }

  private buildProviderEnv(
    taskId: string,
    invocationEnv: Record<string, string> | undefined,
    sandboxContext: SandboxContext | null,
  ): Record<string, string> | undefined {
    const env = {
      ...(invocationEnv ?? {}),
      TALON_BACKGROUND_TASK_ID: taskId,
      ...(sandboxContext
        ? {
            TALON_PRIMARY_EXECUTION_ENV_ID: sandboxContext.primaryExecutionEnvId,
            TALON_PRIMARY_EXECUTION_ENV_CWD: sandboxContext.envWorkingDirectory,
          }
        : {}),
    };

    return Object.keys(env).length > 0 ? env : undefined;
  }

  /** Resolve completion privacy from persisted task → thread → channel state. */
  private classifyTaskPrivacy(
    task: Pick<BackgroundTask, 'threadId' | 'channelId'>,
    fallbackVoiceObservation?: VoiceObservationContext,
  ): VoicePrivacyClassification {
    const threadRepository = this.deps.threadRepository;
    const channelRepository = this.deps.channelRepository;
    if (!threadRepository || !channelRepository) {
      return fallbackVoiceObservation ? 'voice' : 'unknown';
    }

    try {
      const threadResult = threadRepository.findById(task.threadId);
      if (threadResult.isErr() || threadResult.value === null) return 'unknown';
      if (threadResult.value.channel_id !== task.channelId) return 'unknown';
      const channelResult = channelRepository.findById(threadResult.value.channel_id);
      if (channelResult.isErr() || channelResult.value === null) return 'unknown';
      return classifyVoiceChannelType(channelResult.value.type);
    } catch {
      return 'unknown';
    }
  }

  private classifyTaskPrivacyById(
    taskId: string,
    fallbackVoiceObservation?: VoiceObservationContext,
  ): VoicePrivacyClassification {
    try {
      const taskResult = this.deps.repository.findById(taskId);
      return taskResult.isOk() && taskResult.value
        ? this.classifyTaskPrivacy(taskResult.value, fallbackVoiceObservation)
        : fallbackVoiceObservation
          ? 'voice'
          : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private mergeCleanupPaths(
    invocationCleanupPaths: string[],
    sandboxContext: SandboxContext | null,
  ): string[] {
    return sandboxContext
      ? [...invocationCleanupPaths, sandboxContext.controlDirectory]
      : invocationCleanupPaths;
  }

  private async destroyOwnedExecutionEnv(
    taskId: string,
    privacy: VoicePrivacyClassification | boolean = 'unknown',
  ): Promise<void> {
    if (!this.deps.executionEnvManager) {
      return;
    }

    try {
      await this.deps.executionEnvManager.destroyOwnedByTask(taskId);
    } catch (cause) {
      const classification =
        typeof privacy === 'boolean' ? (privacy ? 'voice' : 'nonvoice') : privacy;
      const logger =
        classification === 'nonvoice' ? this.deps.logger : createVoiceSafeLogger(this.deps.logger);
      logger.warn(
        classification === 'nonvoice'
          ? { err: cause, taskId }
          : classification === 'voice'
            ? { taskId, voice: true, errorCategory: 'unknown' }
            : { voice: true, errorCategory: 'unknown' },
        'background-agent: failed to destroy owned execution environment',
      );
    }
  }

  private enabledProviderCommands(): string[] {
    return this.deps.providerRegistry
      .listEnabled()
      .map((name) => this.deps.providerRegistry.get(name)?.config.command)
      .filter((command): command is string => typeof command === 'string' && command.length > 0);
  }

  private buildSystemPrompt(options: {
    builtinProfile?: BuiltinProfile;
    personaPrompt: string;
    taskPrompt: string;
    taskId: string;
    threadId: string;
    channelName: string;
    threadContext?: string;
    channelContext?: string;
    timeContext?: string;
    toolInstructions?: string;
  }): string {
    const builtin = options.builtinProfile;
    return [
      builtin ? builtin.prompt : options.personaPrompt,
      builtin ? '' : options.toolInstructions || '',
      builtin ? '' : options.channelContext || '',
      options.timeContext || '',
      '## Background Task Context',
      `Task ID: ${options.taskId}`,
      `Thread ID: ${options.threadId}`,
      builtin ? '' : `Channel: ${options.channelName}`,
      !builtin && options.threadContext ? `Thread summary:\n${options.threadContext}` : '',
      '## Background Task Instructions',
      'You are running as an autonomous background agent.',
      'No human is watching this session, so make reasonable decisions and continue.',
      builtin
        ? 'Finish the task and report your result as your profile prompt says.'
        : 'Finish the task and leave a concise final summary of what you changed or learned.',
      '## Task',
      options.taskPrompt,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  private truncate(value?: string): string | undefined {
    return value === undefined ? undefined : value.slice(0, MAX_STORED_OUTPUT);
  }

  private notificationTitle(status: BackgroundTask['status']): string {
    switch (status) {
      case 'completed':
        return 'Complete';
      case 'timed_out':
        return 'Timed Out';
      case 'cancelled':
        return 'Cancelled';
      default:
        return 'Failed';
    }
  }

  private notificationSummary(task: BackgroundTask): string {
    if (task.status === 'completed') {
      return task.output ?? 'No output';
    }

    return task.error ?? task.output ?? 'No output';
  }
}
