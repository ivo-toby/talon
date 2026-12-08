/**
 * Builds the script runtime of the daemon from the `scripts` configuration.
 *
 * Called one time at bootstrap, only when `scripts.enabled` is true.
 * `buildScriptRuntime` does not connect to Docker. `reapScriptContainers` does:
 * the bootstrap calls it one time, with a bound of 5 seconds.
 */

import { mkdirSync } from 'node:fs';
import { relative, resolve, isAbsolute } from 'node:path';
import type Database from 'better-sqlite3';
import { err, ok, type Result } from 'neverthrow';
import type { Logger } from 'pino';
import type { ChannelRegistry } from '../channels/channel-registry.js';
import type { ScriptsConfig } from '../core/config/config-schema.js';
import type {
  ChannelRepository,
  PersonaRepository,
  ThreadRepository,
} from '../core/database/repositories/index.js';
import { ScriptRepository } from '../core/database/repositories/script-repository.js';
import type { AuditLogger } from '../core/logging/audit-logger.js';
import { resolveThreadRecipient } from '../daemon/schedule-thread-utils.js';
import { createDockerEngineClient, reapBrokerContainers } from '../execution-broker/index.js';
import type { DockerEngineClient } from '../execution-broker/docker-types.js';
import type { PersonaLoader } from '../personas/persona-loader.js';
import type { ResolvedCapabilities } from '../personas/persona-types.js';
import { createApprovalService } from './approval.js';
import { approvalKeyDir, loadApprovalKey } from './approval-key.js';
import { buildScriptBroker } from './config.js';
import { createDaemonProviderFactory, type DaemonProviderDeps } from './daemon-provider.js';
import { installScriptSdk } from './sdk-install.js';
import { createScriptService, type ScriptScheduleChange, type ScriptService } from './service.js';
import { createScriptStore } from './store.js';
import type { ScriptDockerMode } from './host-safety.js';
import { ScriptError } from './types.js';

export interface ScriptRuntimeDeps {
  config: ScriptsConfig;
  db: Database.Database;
  personaRepo: Pick<PersonaRepository, 'findAll' | 'findById'>;
  threadRepo: Pick<ThreadRepository, 'findById'>;
  channelRepo: Pick<ChannelRepository, 'findById'>;
  channelRegistry: Pick<ChannelRegistry, 'get'>;
  auditLogger: Pick<AuditLogger, 'logToolExecution' | 'logApprovalDecision'>;
  provider: Omit<DaemonProviderDeps, 'logger' | 'personaLoader'> & {
    personaLoader: Pick<PersonaLoader, 'getById' | 'getByName'>;
  };
  /** Writes an approved schedule change. The bootstrap binds it to the schedule tool. */
  applyScheduleChange: (input: {
    personaId: string;
    threadId: string;
    scriptName: string;
    change: ScriptScheduleChange;
  }) => Result<{ scheduleId: string }, Error>;
  logger: Logger;
}

type Send = (
  channelName: string,
  externalThreadId: string,
  body: string,
) => Promise<Result<void, ScriptError>>;

/** Sends plain text through the connector of a channel. Never throws. */
export function createChannelSender(channelRegistry: Pick<ChannelRegistry, 'get'>): Send {
  return async (channelName, externalThreadId, body) => {
    try {
      const connector = channelRegistry.get(channelName);
      if (!connector) return err(new ScriptError('TOOL_FAILED', 'the channel is not available'));
      const sent = await connector.send(externalThreadId, { body });
      if (sent.isErr()) {
        return err(new ScriptError('TOOL_FAILED', 'the message could not be sent', sent.error));
      }
      return ok(undefined);
    } catch (cause) {
      return err(
        new ScriptError(
          'TOOL_FAILED',
          'the message could not be sent',
          cause instanceof Error ? cause : undefined,
        ),
      );
    }
  };
}

/** The bound of the start cleanup. Docker that does not answer must not hold the boot. */
const REAP_TIMEOUT_MS = 5_000;

/**
 * Force-removes the script containers that an earlier process left behind: only
 * containers with the broker label that mount the scripts root. A failure is a
 * warning, never a boot failure. Never throws.
 */
export async function reapScriptContainers(
  config: Pick<ScriptsConfig, 'root' | 'dockerSocket'>,
  logger: Logger,
  client: DockerEngineClient = createDockerEngineClient({ socketPath: config.dockerSocket }),
  timeoutMs = REAP_TIMEOUT_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((done) => {
    timer = setTimeout(() => done('timeout'), timeoutMs);
    timer.unref();
  });
  try {
    const reaped = await Promise.race([
      reapBrokerContainers(client, resolve(config.root)),
      timeout,
    ]);
    if (reaped === 'timeout') {
      logger.warn('scripts: the removal of old script containers took too long; the start goes on');
    } else if (reaped.isErr()) {
      logger.warn(
        { brokerCode: reaped.error.brokerCode },
        'scripts: old script containers could not be removed',
      );
    } else if (reaped.value > 0) {
      logger.warn({ count: reaped.value }, 'scripts: removed containers of an earlier process');
    }
  } catch {
    logger.warn('scripts: old script containers could not be removed');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks the Docker Engine whether it runs rootless (`GET /info`, `SecurityOptions`
 * holds `name=rootless`). A rootful daemon gets a warning, because access to its
 * socket is root on the host. Returns what it found, `unknown` when the check
 * failed. Never fails the boot, never throws, bounded by a timeout.
 */
export async function checkScriptDockerRootless(
  config: Pick<ScriptsConfig, 'dockerSocket'>,
  logger: Logger,
  client: DockerEngineClient = createDockerEngineClient({ socketPath: config.dockerSocket }),
  timeoutMs = REAP_TIMEOUT_MS,
): Promise<ScriptDockerMode> {
  const couldNotCheck = 'scripts: could not check whether Docker is rootless';
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((done) => {
    timer = setTimeout(() => {
      controller.abort();
      done('timeout');
    }, timeoutMs);
    timer.unref();
  });
  try {
    const res = await Promise.race([
      client.request({ method: 'GET', path: '/info', signal: controller.signal }),
      timeout,
    ]);
    if (res === 'timeout' || res.isErr() || res.value.status !== 200) {
      logger.warn(couldNotCheck);
      return 'unknown';
    }
    const parsed: unknown = JSON.parse(res.value.body.toString('utf8'));
    const options =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { SecurityOptions?: unknown }).SecurityOptions
        : undefined;
    if (!Array.isArray(options)) {
      logger.warn(couldNotCheck);
      return 'unknown';
    }
    if (options.some((o) => typeof o === 'string' && o.split(',').includes('name=rootless'))) {
      logger.info('scripts: the Docker daemon is rootless');
      return 'rootless';
    }
    logger.warn(
      'scripts: the Docker daemon is not rootless. Access to its socket is root on the host. Prefer rootless Docker or a dedicated VM',
    );
    return 'rootful';
  } catch {
    logger.warn(couldNotCheck);
    return 'unknown';
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** The connector type of a channel by name, or `undefined`. Never throws. */
export function createChannelTypeResolver(
  registry: Pick<ChannelRegistry, 'get'>,
): (channelName: string) => string | undefined {
  return (channelName) => {
    try {
      return registry.get(channelName)?.type;
    } catch {
      return undefined;
    }
  };
}

/** The chat of a thread: its channel name and recipient. Never throws. */
export function createChatResolver(
  threadRepo: Pick<ThreadRepository, 'findById'>,
  channelRepo: Pick<ChannelRepository, 'findById'>,
): (threadId: string) => { channelName: string; externalThreadId: string } | undefined {
  return (threadId) => {
    try {
      const thread = threadRepo.findById(threadId);
      if (thread.isErr() || !thread.value) return undefined;
      const channel = channelRepo.findById(thread.value.channel_id);
      const recipient = resolveThreadRecipient(thread.value);
      if (channel.isErr() || !channel.value || recipient === null) return undefined;
      return { channelName: channel.value.name, externalThreadId: recipient };
    } catch {
      return undefined;
    }
  };
}

/**
 * Capabilities of the loaded persona behind a database ID, read at every call so
 * a hot reload shows at the next run. `undefined` if the persona is unknown or
 * not loaded. Never throws.
 */
export function createCapabilityResolver(
  personaRepo: Pick<PersonaRepository, 'findById'>,
  personaLoader: Pick<PersonaLoader, 'getByName'>,
): (personaId: string) => ResolvedCapabilities | undefined {
  return (personaId) => {
    try {
      const row = personaRepo.findById(personaId);
      if (row.isErr() || row.value === null) return undefined;
      const loaded = personaLoader.getByName(row.value.name);
      if (loaded.isErr() || loaded.value === undefined) return undefined;
      return loaded.value.resolvedCapabilities;
    } catch {
      return undefined;
    }
  };
}

export function buildScriptRuntime(deps: ScriptRuntimeDeps): Result<ScriptService, ScriptError> {
  const { config, logger } = deps;
  const root = resolve(config.root);
  try {
    mkdirSync(root, { recursive: true, mode: 0o755 });
  } catch (cause) {
    return err(
      new ScriptError(
        'INVALID_ARGUMENT',
        'the scripts root could not be created',
        cause instanceof Error ? cause : undefined,
      ),
    );
  }
  const installed = installScriptSdk(root);
  if (installed.isErr()) return err(installed.error);

  const personas = deps.personaRepo.findAll();
  if (personas.isErr()) {
    return err(new ScriptError('SANDBOX', 'the personas could not be read', personas.error));
  }
  const broker = buildScriptBroker(
    config,
    personas.value.map((persona) => persona.id),
  );
  if (broker.isErr()) return err(broker.error);

  const repo = new ScriptRepository(deps.db);
  const store = createScriptStore({ root, repo, logger });
  const keyDir = approvalKeyDir(deps.db.name);
  if (keyDir !== undefined) {
    const fromRoot = relative(root, resolve(keyDir));
    if (fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot))) {
      return err(new ScriptError('INVALID_ARGUMENT', 'the approval key could not be read'));
    }
  }
  const hashKey = loadApprovalKey(deps.db.name);
  if (hashKey.isErr()) return err(hashKey.error);
  const approval = createApprovalService({
    repo,
    hashKey: hashKey.value,
    ttlMinutes: config.approvalTtlMinutes,
    logger,
  });
  if (approval.isErr()) {
    return err(new ScriptError('SANDBOX', 'the open approvals could not be read', approval.error));
  }
  const send = createChannelSender(deps.channelRegistry);

  const service = createScriptService({
    store,
    repo,
    approval: approval.value,
    broker: broker.value,
    config,
    createProvider: createDaemonProviderFactory({ ...deps.provider, logger }),
    send,
    resolveChat: createChatResolver(deps.threadRepo, deps.channelRepo),
    channelTypeOf: createChannelTypeResolver(deps.channelRegistry),
    capabilities: createCapabilityResolver(deps.personaRepo, deps.provider.personaLoader),
    applyScheduleChange(input) {
      try {
        return deps
          .applyScheduleChange(input)
          .mapErr(
            (cause) => new ScriptError('TOOL_FAILED', 'the schedule could not be saved', cause),
          );
      } catch (cause) {
        return err(
          new ScriptError(
            'TOOL_FAILED',
            'the schedule could not be saved',
            cause instanceof Error ? cause : undefined,
          ),
        );
      }
    },
    audit(entry) {
      if (entry.action === 'script.approval') deps.auditLogger.logApprovalDecision(entry);
      else deps.auditLogger.logToolExecution(entry);
    },
    logger,
  });

  const recovered = service.recoverStaleRuns();
  if (recovered.isErr()) {
    logger.warn('scripts: open runs of an earlier process could not be closed');
  } else if (recovered.value > 0) {
    logger.warn(
      { count: recovered.value },
      'scripts: closed runs that an earlier process left open',
    );
  }
  return ok(service);
}
