/**
 * Unit tests for daemon-bootstrap bootstrap().
 *
 * Nearly every dependency is mocked at the module level since bootstrap()
 * wires together the entire daemon subsystem graph. Tests verify that
 * failures at each stage are handled correctly and that a successful
 * bootstrap produces a fully populated DaemonContext.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ok, err } from 'neverthrow';
import { loadBuiltinProfiles } from '../../../src/subagents/background/builtin-profiles.js';
import type pino from 'pino';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Module-level mocks
// ---------------------------------------------------------------------------

vi.mock('../../../src/subagents/background/builtin-profiles.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/subagents/background/builtin-profiles.js')>();
  return { ...actual, loadBuiltinProfiles: vi.fn(actual.loadBuiltinProfiles) };
});
vi.mock('../../../src/core/config/config-loader.js', () => ({
  loadConfig: vi.fn(),
  isAgentRunnerDefaultProviderSet: vi.fn(() => false),
}));

vi.mock('../../../src/core/database/connection.js', () => ({
  createDatabase: vi.fn(),
}));

vi.mock('../../../src/core/database/migrations/runner.js', () => ({
  runMigrations: vi.fn(),
}));

vi.mock('../../../src/core/database/repositories/index.js', () => ({
  QueueRepository: vi.fn().mockImplementation(() => ({})),
  ThreadRepository: vi.fn().mockImplementation(() => ({})),
  ChannelRepository: vi.fn().mockImplementation(() => ({})),
  PersonaRepository: vi.fn().mockImplementation(() => ({})),
  BackgroundTaskRepository: vi.fn().mockImplementation(() => ({})),
  ExecutionEnvRepository: vi.fn().mockImplementation(() => ({})),
  ExecutionEnvCheckpointRepository: vi.fn().mockImplementation(() => ({})),
  ScheduleRepository: vi.fn().mockImplementation(() => ({
    // Bootstrap now invokes migrateLegacySchedules() before the scheduler
    // starts ticking; mock findAll() so the mocked repo satisfies it.
    findAll: vi.fn().mockReturnValue({ isErr: () => true, isOk: () => false, error: new Error('mock: migration skipped') }),
  })),
  AuditRepository: vi.fn().mockImplementation(() => ({})),
  MessageRepository: vi.fn().mockImplementation(() => ({})),
  RunRepository: vi.fn().mockImplementation(() => ({})),
  BindingRepository: vi.fn().mockImplementation(() => ({})),
  MemoryRepository: vi.fn().mockImplementation(() => ({})),
  A2ATaskRepository: vi.fn().mockImplementation(() => ({})),
  ImageRepository: vi.fn().mockImplementation(() => ({})),
  ImageIngestionRepository: vi.fn().mockImplementation(() => ({})),
  MessageRefRepository: vi.fn().mockImplementation(() => ({})),
  FindingRepository: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/core/database/repositories/audit-repository.js', () => ({
  RepositoryAuditStore: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/core/logging/audit-logger.js', () => ({
  AuditLogger: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/observability/langfuse/index.js', () => ({
  createObservabilityService: vi.fn(),
}));

vi.mock('../../../src/personas/persona-loader.js', () => ({
  PersonaLoader: vi.fn().mockImplementation(() => ({
    loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
    getByName: vi.fn().mockReturnValue(ok({})),
  })),
}));

vi.mock('../../../src/skills/skill-loader.js', () => ({
  SkillLoader: vi.fn().mockImplementation(() => ({
    loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
  })),
}));

vi.mock('../../../src/skills/skill-resolver.js', () => ({
  SkillResolver: vi.fn().mockImplementation(() => ({
    mergePromptFragments: vi.fn().mockReturnValue(''),
  })),
}));

vi.mock('../../../src/channels/channel-registry.js', () => ({
  ChannelRegistry: vi.fn().mockImplementation(() => ({
    get: vi.fn(),
    list: vi.fn().mockReturnValue([]),
  })),
}));

vi.mock('../../../src/channels/channel-router.js', () => ({
  ChannelRouter: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/channels/channel-setup.js', () => ({
  BROWSER_VOICE_CHANNEL_NAME: 'browser-voice',
  registerChannels: vi.fn(),
  registerVoiceChannel: vi.fn().mockReturnValue({
    isErr: () => false,
    isOk: () => true,
    value: 'voice-channel-id',
  }),
  registerVoiceConnector: vi.fn().mockReturnValue({
    isErr: () => false,
    isOk: () => true,
    value: undefined,
  }),
}));

vi.mock('../../../src/pipeline/message-pipeline.js', () => ({
  MessagePipeline: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/images/image-store.js', () => ({
  ImageStore: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/images/image-ingestion.js', () => ({
  ImageIngestionCoordinator: vi.fn().mockImplementation(() => ({
    recoverPending: vi.fn().mockResolvedValue(ok({ inspected: 0, enqueued: 0, skipped: 0, failed: 0 })),
  })),
}));

vi.mock('../../../src/images/image-service.js', () => ({
  ImageService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/images/image-lifecycle.js', () => ({
  ImageLifecycleManager: vi.fn().mockImplementation(() => ({
    start: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/queue/queue-manager.js', () => ({
  QueueManager: vi.fn().mockImplementation(() => ({})),
  createQueueDiagnosticResolver: vi.fn().mockReturnValue({
    resolveThread: vi.fn().mockReturnValue('unknown'),
    resolveRow: vi.fn().mockReturnValue('unknown'),
  }),
}));

vi.mock('../../../src/scheduler/scheduler.js', () => ({
  Scheduler: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/memory/thread-workspace.js', () => ({
  ThreadWorkspace: vi.fn().mockImplementation(() => ({
    ensureDirectories: vi.fn().mockReturnValue(ok('/tmp/workspace')),
  })),
}));

vi.mock('../../../src/sandbox/session-tracker.js', () => ({
  SessionTracker: vi.fn().mockImplementation(() => ({
    getSessionId: vi.fn(),
    setSessionId: vi.fn(),
  })),
}));

vi.mock('../../../src/tools/host-tools-bridge.js', () => ({
  HostToolsBridge: vi.fn().mockImplementation(() => ({
    path: '/tmp/host-tools.sock',
    start: vi.fn(),
    stop: vi.fn(),
    setScriptGuide: vi.fn(),
    setScriptService: vi.fn(),
  })),
}));

vi.mock('../../../src/subagents/background/background-agent-manager.js', () => ({
  BackgroundAgentManager: vi.fn().mockImplementation(() => ({
    recoverOrphanedTasks: vi.fn(),
    shutdown: vi.fn(),
    setHostToolsBridge: vi.fn(),
  })),
}));

vi.mock('../../../src/execution-env/execution-env-manager.js', () => ({
  ExecutionEnvManager: vi.fn().mockImplementation(() => ({
    recoverOrphanedEnvironments: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/execution-env/sprites-client.js', () => ({
  SpritesClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/daemon/lifecycle.js', () => ({
  recoverFromCrash: vi.fn(),
}));

vi.mock('../../../src/voice/voice-session-reconciler.js', () => ({
  reconcileVoiceSessions: vi.fn().mockReturnValue({
    isErr: () => false,
    value: {
      sessions: 0,
      unknownDelegations: [],
      skippedDelegations: [],
      preservedFinalResults: [],
    },
  }),
}));

vi.mock('../../../src/a2a/index.js', () => ({
  buildAgentCardRegistry: vi.fn().mockReturnValue(new Map()),
  A2ATaskMapper: vi.fn().mockImplementation(() => ({})),
  A2AServer: vi.fn().mockImplementation(() => ({ fetch: vi.fn() })),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { bootstrap } from '../../../src/daemon/daemon-bootstrap.js';
import { loadConfig } from '../../../src/core/config/config-loader.js';
import { createDatabase } from '../../../src/core/database/connection.js';
import { runMigrations } from '../../../src/core/database/migrations/runner.js';
import { PersonaLoader } from '../../../src/personas/persona-loader.js';
import { SkillLoader } from '../../../src/skills/skill-loader.js';
import { HostToolsBridge } from '../../../src/tools/host-tools-bridge.js';
import { recoverFromCrash } from '../../../src/daemon/lifecycle.js';
import { reconcileVoiceSessions } from '../../../src/voice/voice-session-reconciler.js';
import { registerChannels } from '../../../src/channels/channel-setup.js';
import { MessagePipeline } from '../../../src/pipeline/message-pipeline.js';
import { Scheduler } from '../../../src/scheduler/scheduler.js';
import { ScriptsConfigSchema, TalondConfigSchema } from '../../../src/core/config/config-schema.js';
import {
  BackgroundTaskRepository,
  PersonaRepository,
} from '../../../src/core/database/repositories/index.js';
import { ImageStore } from '../../../src/images/image-store.js';
import { ImageIngestionCoordinator } from '../../../src/images/image-ingestion.js';
import { ImageService } from '../../../src/images/image-service.js';
import { RepositoryAuditStore } from '../../../src/core/database/repositories/audit-repository.js';
import { ImageLifecycleManager } from '../../../src/images/image-lifecycle.js';
import { BackgroundAgentManager } from '../../../src/subagents/background/background-agent-manager.js';
import { ExecutionEnvManager } from '../../../src/execution-env/execution-env-manager.js';
import { FindingRepository } from '../../../src/core/database/repositories/index.js';
import {
  DaemonImageContextSource,
  ImageLookupAccessAdapter,
} from '../../../src/daemon/image-context-source.js';
import { createDiscardLogger } from './helpers.js';
import { createObservabilityService } from '../../../src/observability/langfuse/index.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function createSilentLogger(): pino.Logger {
  return createDiscardLogger('silent');
}

function makeContextManagementConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    triggerMetric: 'cache_read_input_tokens',
    thresholdRatio: 0.4,
    recentMessageCount: 10,
    summarizer: 'session-summarizer',
    ...overrides,
  };
}

function makeAgentRunnerProviderConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    command: 'claude',
    contextWindowTokens: 200000,
    contextManagement: makeContextManagementConfig(),
    ...overrides,
  };
}

function makeBackgroundProviderConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    command: 'claude',
    contextWindowTokens: 200000,
    ...overrides,
  };
}

/** Minimal valid TalondConfig fixture. */
function makeConfig(overrides: Record<string, unknown> = {}): unknown {
  return {
    storage: { type: 'sqlite', path: ':memory:' },
    dataDir: '/tmp/test-data',
    logLevel: 'info',
    channels: [],
    personas: [],
    schedules: [],
    ipc: { pollIntervalMs: 500, daemonSocketDir: 'data/ipc/daemon' },
    queue: { maxAttempts: 3, backoffBaseMs: 1000, backoffMaxMs: 60000, concurrencyLimit: 2 },
    scheduler: { tickIntervalMs: 5000 },
    sandbox: {
      runtime: 'docker',
      image: 'talon-sandbox:latest',
      maxConcurrent: 3,
      networkDefault: 'off',
      idleTimeoutMs: 1800000,
      hardTimeoutMs: 3600000,
      resourceLimits: { memoryMb: 1024, cpus: 1, pidsLimit: 256 },
    },
    auth: { mode: 'subscription' },
    agentRunner: {
      defaultProvider: 'claude-code',
      providers: {
        'claude-code': makeAgentRunnerProviderConfig(),
      },
    },
    backgroundAgent: {
      enabled: true,
      maxConcurrent: 3,
      defaultTimeoutMinutes: 30,
      defaultProvider: 'claude-code',
      providers: {
        'claude-code': makeBackgroundProviderConfig(),
      },
    },
    sprites: {
      enabled: false,
      token: '',
      apiBaseUrl: 'https://api.sprites.dev',
      workingDirectory: '/workspace',
      createTimeoutMs: 60000,
      execTimeoutMs: 1200000,
      autoDestroyOnCompletion: true,
      resourceLimits: { cpus: 2, memoryMb: 4096, diskGb: 20 },
    },
    langfuse: {
      enabled: false,
      publicKey: '',
      secretKey: '',
      baseUrl: 'https://cloud.langfuse.com',
      environment: 'production',
      exportMode: 'batched',
      flushAt: 20,
      flushIntervalSeconds: 5,
    },
    subagentSandbox: {
      codex: {
        enabled: false,
        endpoint: 'http://codex-runner:9700',
        startupTimeoutMs: 30000,
      },
    },
    subagents: {},
    images: {
      maxInputBytes: 10_485_760,
      maxPerMessage: 5,
      maxPerInspection: 5,
      maxEdge: 4096,
      jpegQuality: 85,
      retentionHours: 24,
    },
    ...overrides,
  };
}

function makeVoicePersonaFixture(personaName = 'assistant') {
  const personaConfig = {
    name: personaName,
    model: 'backend-model',
    provider: 'voice-backend',
    skills: [],
    capabilities: { allow: [], requireApproval: [] },
    mounts: [],
  };
  const loadedPersona = {
    config: personaConfig,
    resolvedCapabilities: { allow: [], requireApproval: [] },
  };
  const config = makeConfig({
    personas: [personaConfig],
    auth: {
      mode: 'api_key',
      apiKey: 'global-secret',
      providers: {
        openai: { apiKey: 'live-secret' },
      },
    },
    agentRunner: {
      defaultProvider: 'voice-backend',
      providers: {
        'voice-backend': makeAgentRunnerProviderConfig({
          type: 'openai-compatible',
          command: 'offline-voice-provider',
          contextManagement: { enabled: false },
        }),
      },
    },
    voice: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      persona: personaName,
      provider: 'voice-backend',
      accessToken: 'voice-secret',
      accessTokenRef: 'voice',
      liveApiKeyRef: 'openai',
      model: 'gpt-live-offline',
      voice: 'marin',
      instructions: 'Offline voice test.',
      allowedTransportTypes: ['webrtc'],
      allowedOrigins: [],
      allowedToolNames: [],
      allowedMcpServerNames: [],
      maxSessionLifetimeMs: 900_000,
      maxContextChars: 32_000,
      maxConcurrentSessions: 1,
      maxSessionCreations: 5,
      sessionCreationWindowMs: 60_000,
      heartbeatIntervalMs: 15_000,
    },
  });
  return { config, loadedPersona };
}

function makeMockDb() {
  const mockStatement = {
    run: vi.fn().mockReturnValue({ changes: 0, lastInsertRowid: 0 }),
    get: vi.fn().mockReturnValue(undefined),
    all: vi.fn().mockReturnValue([]),
  };
  return {
    name: ':memory:',
    prepare: vi.fn().mockReturnValue(mockStatement),
    pragma: vi.fn().mockReturnValue(0),
    exec: vi.fn(),
    close: vi.fn(),
  };
}

/**
 * Sets up mocks for a fully successful bootstrap.
 * Returns the mock DB for assertions.
 */
function setupSuccessfulMocks() {
  const config = makeConfig();
  const db = makeMockDb();
  const observability = {
    observe: vi.fn(),
    observeWithTraceparent: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
  };

  vi.mocked(loadConfig).mockReturnValue(ok(config as any));
  vi.mocked(createDatabase).mockReturnValue(ok(db as any));
  vi.mocked(runMigrations).mockReturnValue(ok(1));
  vi.mocked(createObservabilityService).mockResolvedValue(observability as any);

  // Restore constructor mocks in case previous tests overrode them.
  vi.mocked(PersonaLoader).mockImplementation(() => ({
    loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
    getByName: vi.fn().mockReturnValue(ok({})),
  }) as any);
  vi.mocked(PersonaRepository).mockImplementation(() => ({}) as any);
  vi.mocked(SkillLoader).mockImplementation(() => ({
    loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
  }) as any);

  return { config, db, observability };
}

function setupVoiceBootstrapMocks(
  config: unknown,
  loadedPersona: unknown,
  personaRowResult: unknown,
) {
  const db = makeMockDb();
  const observability = {
    observe: vi.fn(),
    observeWithTraceparent: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
  };
  const personaRepo = {
    findByName: vi.fn().mockReturnValue(personaRowResult),
  };

  vi.mocked(loadConfig).mockReturnValue(ok(config as any));
  vi.mocked(createDatabase).mockReturnValue(ok(db as any));
  vi.mocked(runMigrations).mockReturnValue(ok(1));
  vi.mocked(createObservabilityService).mockResolvedValue(observability as any);
  vi.mocked(PersonaRepository).mockImplementation(() => personaRepo as any);
  vi.mocked(PersonaLoader).mockImplementation(() => ({
    loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
    getByName: vi.fn().mockReturnValue(ok(loadedPersona)),
  }) as any);

  return { db, observability, personaRepo };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('bootstrap', () => {
  let logger: pino.Logger;

  beforeEach(() => {
    logger = createSilentLogger();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Failure scenarios
  // -------------------------------------------------------------------------

  describe('failure scenarios', () => {
    it('returns error when config loading fails', async () => {
      vi.mocked(loadConfig).mockReturnValue(
        err(new Error('config file not found') as any),
      );

      const result = await bootstrap('/missing.yaml', logger);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Failed to load config');
    });

    it('returns error when database creation fails', async () => {
      const config = makeConfig();
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));
      vi.mocked(createDatabase).mockReturnValue(
        err(new Error('cannot open database') as any),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Failed to open database');
    });

    it('returns error when migrations fail and closes db', async () => {
      const config = makeConfig();
      const db = makeMockDb();
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));
      vi.mocked(createDatabase).mockReturnValue(ok(db as any));
      vi.mocked(runMigrations).mockReturnValue(
        err(new Error('migration 003 failed') as any),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Failed to run migrations');
      expect(db.close).toHaveBeenCalledOnce();
    });

    it('returns error when persona loading fails and closes db', async () => {
      const config = makeConfig();
      const db = makeMockDb();
      const observability = {
        observe: vi.fn(),
        observeWithTraceparent: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));
      vi.mocked(createDatabase).mockReturnValue(ok(db as any));
      vi.mocked(runMigrations).mockReturnValue(ok(0));
      vi.mocked(createObservabilityService).mockResolvedValue(observability as any);

      // Override the PersonaLoader mock to make loadFromConfig fail.
      vi.mocked(PersonaLoader).mockImplementation(() => ({
        loadFromConfig: vi.fn().mockResolvedValue(err(new Error('persona parse error'))),
        getByName: vi.fn(),
      }) as any);

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Failed to load personas');
      expect(db.close).toHaveBeenCalledOnce();
      expect(observability.shutdown).toHaveBeenCalledOnce();
    });

    it('returns error when skill loading fails and closes db', async () => {
      const config = makeConfig();
      const db = makeMockDb();
      const observability = {
        observe: vi.fn(),
        observeWithTraceparent: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));
      vi.mocked(createDatabase).mockReturnValue(ok(db as any));
      vi.mocked(runMigrations).mockReturnValue(ok(0));
      vi.mocked(createObservabilityService).mockResolvedValue(observability as any);

      // Restore PersonaLoader to success (may have been overridden by previous test).
      vi.mocked(PersonaLoader).mockImplementation(() => ({
        loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
        getByName: vi.fn().mockReturnValue(ok({})),
      }) as any);

      // Override the SkillLoader mock to make loadFromPersonaConfig fail.
      vi.mocked(SkillLoader).mockImplementation(() => ({
        loadFromPersonaConfig: vi.fn().mockResolvedValue(err(new Error('skill manifest invalid'))),
      }) as any);

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Failed to load skills');
      expect(db.close).toHaveBeenCalledOnce();
      expect(observability.shutdown).toHaveBeenCalledOnce();
    });

    it('returns error when built-in profiles fail to load and closes db', async () => {
      const config = makeConfig();
      const db = makeMockDb();
      const observability = {
        observe: vi.fn(),
        observeWithTraceparent: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));
      vi.mocked(createDatabase).mockReturnValue(ok(db as any));
      vi.mocked(runMigrations).mockReturnValue(ok(0));
      vi.mocked(createObservabilityService).mockResolvedValue(observability as any);
      vi.mocked(PersonaLoader).mockImplementation(() => ({
        loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
        getByName: vi.fn().mockReturnValue(ok({})),
      }) as any);
      vi.mocked(SkillLoader).mockImplementation(() => ({
        loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
      }) as any);
      vi.mocked(loadBuiltinProfiles).mockReturnValueOnce(err(new Error('profiles missing')) as any);

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Failed to load built-in background profiles');
      expect(db.close).toHaveBeenCalledOnce();
      expect(observability.shutdown).toHaveBeenCalledOnce();
    });

    it('fails bootstrap when a loaded manifest needs Codex but the contained runner is disabled', async () => {
      vi.doMock('../../../src/subagents/subagent-loader.js', () => ({
        SubAgentLoader: vi.fn().mockImplementation(() => ({
          loadAll: vi.fn().mockImplementation(async (dir: string) => {
            if (!dir.includes('subagents/default')) return ok([]);
            return ok([
              {
                manifest: {
                  name: 'contained-codex-agent',
                  version: '0.1.0',
                  description: 'Requires the contained Codex runner',
                  model: { provider: 'codex-sandbox', name: 'gpt-5.6-terra', maxTokens: 2048 },
                  requiredCapabilities: [],
                  rootPaths: [],
                  timeoutMs: 30000,
                  requiresEnv: [],
                },
                promptContents: ['Complete the bounded task.'],
                run: vi.fn(),
                rootDir: '/tmp/contained-codex-agent',
              },
            ]);
          }),
        })),
      }));
      vi.resetModules();

      try {
        const { loadConfig: isolatedLoadConfig } = await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } = await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } = await import('../../../src/core/database/migrations/runner.js');
        const { createObservabilityService: isolatedCreateObservabilityService } = await import('../../../src/observability/langfuse/index.js');
        const { SkillLoader: isolatedSkillLoader } = await import('../../../src/skills/skill-loader.js');
        const { bootstrap: isolatedBootstrap } = await import('../../../src/daemon/daemon-bootstrap.js');
        const config = makeConfig();
        const db = makeMockDb();
        const observability = {
          observe: vi.fn(),
          observeWithTraceparent: vi.fn(),
          shutdown: vi.fn().mockResolvedValue(undefined),
        };

        vi.mocked(isolatedLoadConfig).mockReturnValue(ok(config as any));
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(db as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue(observability as any);
        vi.mocked(isolatedSkillLoader).mockImplementation(() => ({
          loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
        }) as any);

        const result = await isolatedBootstrap('/config.yaml', logger);

        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr().message).toContain('contained-codex-agent');
        expect(result._unsafeUnwrapErr().message).toContain('subagentSandbox.codex is disabled');
        expect(db.close).toHaveBeenCalledOnce();
        expect(observability.shutdown).toHaveBeenCalledOnce();
      } finally {
        vi.doUnmock('../../../src/subagents/subagent-loader.js');
        vi.resetModules();
      }
    });

    it('returns error when a persona backgroundProvider passes schema validation but has no registered factory', async () => {
      // Scenario: user writes a provider name that is enabled in
      // backgroundAgent.providers (so schema validation passes) but whose
      // key has no matching factory in the ProviderRegistry constructor
      // (e.g. a typo like "claud-code" instead of "claude-code"). The
      // registry silently drops it; without this bootstrap-time guard the
      // misconfiguration would only surface at first background-agent spawn.
      const config = makeConfig({
        backgroundAgent: {
          enabled: true,
          maxConcurrent: 3,
          defaultTimeoutMinutes: 30,
          defaultProvider: 'claude-code',
          providers: {
            'claude-code': makeBackgroundProviderConfig(),
            // "typoed-provider" has enabled:true so schema superRefine
            // accepts it, but no factory exists for this key, so the
            // ProviderRegistry drops it silently.
            'typoed-provider': makeBackgroundProviderConfig({ command: 'nonexistent' }),
          },
        },
        personas: [
          {
            name: 'testbot',
            backgroundProvider: 'typoed-provider',
          },
        ],
      });
      const db = makeMockDb();
      const observability = {
        observe: vi.fn(),
        observeWithTraceparent: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));
      vi.mocked(createDatabase).mockReturnValue(ok(db as any));
      vi.mocked(runMigrations).mockReturnValue(ok(1));
      vi.mocked(createObservabilityService).mockResolvedValue(observability as any);
      // Restore PersonaLoader and SkillLoader to success — previous failure
      // tests override these and clearAllMocks does not reset implementations.
      vi.mocked(PersonaLoader).mockImplementation(() => ({
        loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
        getByName: vi.fn().mockReturnValue(ok({})),
      }) as any);
      vi.mocked(SkillLoader).mockImplementation(() => ({
        loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
      }) as any);

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      const msg = result._unsafeUnwrapErr().message;
      expect(msg).toContain('testbot');
      expect(msg).toContain('typoed-provider');
      expect(msg).toContain('not available in the background agent registry');
    });
  });

  // -------------------------------------------------------------------------
  // Successful bootstrap
  // -------------------------------------------------------------------------

  describe('successful bootstrap', () => {
    it('returns Ok(DaemonContext) with all fields populated', async () => {
      setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();

      expect(ctx.db).toBeDefined();
      expect(ctx.config).toBeDefined();
      expect(ctx.configPath).toBe('/config.yaml');
      expect(ctx.dataDir).toBe('/tmp/test-data');
      expect(ctx.repos).toBeDefined();
      expect(ctx.repos.queue).toBeDefined();
      expect(ctx.repos.thread).toBeDefined();
      expect(ctx.repos.channel).toBeDefined();
      expect(ctx.repos.persona).toBeDefined();
      expect(ctx.repos.backgroundTask).toBeDefined();
      expect(ctx.repos.executionEnv).toBeDefined();
      expect(ctx.repos.executionEnvCheckpoint).toBeDefined();
      expect(ctx.repos.schedule).toBeDefined();
      expect(ctx.repos.audit).toBeDefined();
      expect(ctx.repos.message).toBeDefined();
      expect(ctx.repos.run).toBeDefined();
      expect(ctx.repos.binding).toBeDefined();
      expect(ctx.repos.memory).toBeDefined();
      expect(ctx.repos.image).toBeDefined();
      expect(ctx.repos.imageIngestion).toBeDefined();
      expect(ctx.imageStore).toBeDefined();
      expect(ctx.imageIngestionCoordinator).toBeDefined();
      expect(ctx.imageAccess).toBeDefined();
      expect(ctx.imageLifecycle).toBeDefined();
      // ADR-0002 context reads are wired, not left optional.
      expect(ctx.imageContextSource).toBeDefined();
      expect(ctx.channelRegistry).toBeDefined();
      expect(ctx.queueManager).toBeDefined();
      expect(ctx.scheduler).toBeDefined();
      expect(ctx.personaLoader).toBeDefined();
      expect(ctx.sessionTracker).toBeDefined();
      expect(ctx.threadWorkspace).toBeDefined();
      expect(ctx.auditLogger).toBeDefined();
      expect(ctx.skillResolver).toBeDefined();
      expect(ctx.loadedSkills).toBeDefined();
      expect(ctx.hostToolsBridge).toBeDefined();
      expect(ctx.backgroundAgentManager).toBeDefined();
      expect(ctx.providerRegistry).toBeDefined();
      expect(ctx.observability).toBeDefined();
      expect(ctx.logger).toBeDefined();
    });

    it('normalizes dataDir to an absolute path before wiring runtime dependencies', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            dataDir: 'data',
            agentRunner: {
              defaultProvider: 'codex-cli',
              providers: {
                'codex-cli': {
                  ...makeAgentRunnerProviderConfig({
                    command: 'codex',
                    contextWindowTokens: 400000,
                    contextManagement: makeContextManagementConfig({
                      triggerMetric: 'input_tokens',
                      thresholdRatio: 0.8,
                    }),
                  }),
                  options: {
                    defaultModel: 'gpt-5.4',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'codex-cli',
              providers: {
                'codex-cli': {
                  ...makeBackgroundProviderConfig({
                    command: 'codex',
                    contextWindowTokens: 400000,
                  }),
                  options: {
                    defaultModel: 'gpt-5.4',
                  },
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      expect(ctx.dataDir.startsWith('/')).toBe(true);
      expect(ctx.dataDir.endsWith('/data')).toBe(true);
      expect(ctx.threadWorkspace.ensureDirectories('thread-abs')._unsafeUnwrap().startsWith('/')).toBe(true);
    });

    it('applies the configured log level during bootstrap', async () => {
      setupSuccessfulMocks();
      const configuredLogger = createDiscardLogger('info');
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig({ logLevel: 'debug' }) as any));

      const result = await bootstrap('/config.yaml', configuredLogger);

      expect(result.isOk()).toBe(true);
      expect(configuredLogger.level).toBe('debug');
    });

    it('creates the observability service from config and attaches it to the context', async () => {
      const { config, observability } = setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      // Bootstrap may augment langfuse config with auto-resolved release version (F9).
      // Use objectContaining to verify the base config is passed through unchanged.
      expect(createObservabilityService).toHaveBeenCalledWith(
        expect.objectContaining(
          (config as { langfuse: Record<string, unknown> }).langfuse,
        ),
        logger,
      );
      expect(result._unsafeUnwrap().observability).toBe(observability);
    });
    it('calls recoverFromCrash during bootstrap', async () => {
      setupSuccessfulMocks();

      await bootstrap('/config.yaml', logger);

      expect(recoverFromCrash).toHaveBeenCalledOnce();
    });

    it('passes the configured voice rate to startup reconciliation', async () => {
      setupSuccessfulMocks();
      const config = makeConfig({ voice: { usdPerMinute: 0.06 } });
      vi.mocked(loadConfig).mockReturnValue(ok(config as any));

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(reconcileVoiceSessions).toHaveBeenCalledWith(
        expect.anything(),
        { usdPerMinute: 0.06 },
      );
    });

    it('uses the persisted persona id for voice startup and current policy capture', async () => {
      const persistedPersonaId = 'persona-uuid-1234';
      const personaName = 'assistant';
      const { config, loadedPersona } = makeVoicePersonaFixture(personaName);
      const { personaRepo } = setupVoiceBootstrapMocks(
        config,
        loadedPersona,
        ok({
          id: persistedPersonaId,
          name: personaName,
          model: 'backend-model',
        }),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const service = result._unsafeUnwrap().voiceSessionService as unknown as {
        options: {
          personaId: string;
          capturePolicy: (owner: { ownerId: string; loginRevision: number }) => ReturnType<typeof ok>;
        };
      };
      expect(service.options.personaId).toBe(persistedPersonaId);
      const captured = service.options.capturePolicy({ ownerId: 'voice:assistant', loginRevision: 1 });
      expect(captured.isOk()).toBe(true);
      expect(captured._unsafeUnwrap()).toMatchObject({ personaId: persistedPersonaId });

      personaRepo.findByName.mockReturnValueOnce(ok(null));
      const missingCurrentPersona = service.options.capturePolicy({
        ownerId: 'voice:assistant',
        loginRevision: 1,
      });
      expect(missingCurrentPersona.isErr()).toBe(true);

      personaRepo.findByName.mockReturnValueOnce(err(new Error('persona row lookup failed')));
      const erroredCurrentPersona = service.options.capturePolicy({
        ownerId: 'voice:assistant',
        loginRevision: 1,
      });
      expect(erroredCurrentPersona.isErr()).toBe(true);
      expect(erroredCurrentPersona._unsafeUnwrapErr().message).toContain('persona row lookup failed');
      expect(personaRepo.findByName).toHaveBeenCalledWith(personaName);
      expect(personaRepo.findByName).toHaveBeenCalledTimes(4);
    });

    it('injects the shared voice telemetry facade into the browser server', async () => {
      const fixture = makeVoicePersonaFixture();
      const { personaRepo } = setupVoiceBootstrapMocks(
        fixture.config,
        fixture.loadedPersona,
        ok({ id: 'persona-uuid-1234', name: 'assistant', model: 'backend-model' }),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const context = result._unsafeUnwrap();
      const server = context.voiceServer as unknown as { telemetry?: unknown };
      expect(server.telemetry).toBe(context.voiceTelemetry);
      expect(personaRepo.findByName).toHaveBeenCalledWith('assistant');
    });

    it('captures normal persona tools and instructions while ignoring the legacy voice provider override', async () => {
      const fixture = makeVoicePersonaFixture();
      const config = fixture.config as any;
      const { loadedPersona } = fixture;
      const personaConfig = config.personas[0] as Record<string, unknown>;
      personaConfig.provider = 'claude-code';
      loadedPersona.config.provider = 'claude-code';
      loadedPersona.systemPromptContent = 'PRIVATE PERSONA SYSTEM PROMPT';
      loadedPersona.resolvedCapabilities = {
        allow: ['memory.access'],
        requireApproval: ['db.query'],
      };
      config.agentRunner = {
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': makeAgentRunnerProviderConfig(),
        },
      };
      config.voice.provider = 'unavailable-legacy-provider';
      config.voice.allowedToolNames = ['legacy_tool'];
      config.voice.allowedMcpServerNames = ['legacy_server'];
      config.voice.instructions = 'Gebruik Nederlands in de stem.';
      const { personaRepo } = setupVoiceBootstrapMocks(
        config,
        loadedPersona,
        ok({ id: 'persona-uuid-1234', name: 'assistant', model: 'backend-model' }),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const service = result._unsafeUnwrap().voiceSessionService as unknown as {
        options: {
          providerName: string;
          instructions: string;
          capturePolicy: (owner: { ownerId: string; loginRevision: number }) => ReturnType<typeof ok>;
        };
      };
      expect(service.options.providerName).toBe('claude-code');
      expect(service.options.instructions).toContain('Talon persona "assistant"');
      expect(service.options.instructions).toContain('Speech role:');
      expect(service.options.instructions).toContain('Delegation contract:');
      expect(service.options.instructions).toContain('Gebruik Nederlands in de stem.');
      expect(service.options.instructions).not.toContain('PRIVATE PERSONA SYSTEM PROMPT');

      const captured = service.options.capturePolicy({ ownerId: 'voice:assistant', loginRevision: 1 });
      expect(captured.isOk()).toBe(true);
      expect(captured._unsafeUnwrap()).toMatchObject({
        providerName: 'claude-code',
        allowedToolNames: ['memory_access'],
        allowedMcpServerNames: [],
        // Native tools are off by default, so the snapshot lists none; the
        // runner computes the same list, which is what the voice gate compares.
        nativeToolNames: [],
        requireApproval: false,
      });
      expect(personaRepo.findByName).toHaveBeenCalledWith('assistant');
    });

    it('captures current loaded skills after a hot reload', async () => {
      const fixture = makeVoicePersonaFixture();
      const config = fixture.config as any;
      config.personas[0].skills = ['voice-tools'];
      fixture.loadedPersona.config.skills = ['voice-tools'];
      const initialSkill = {
        manifest: { name: 'voice-tools', description: '', eager: false },
        resolvedMcpServers: [
          {
            name: 'stale-search',
            config: { transport: 'stdio', command: 'stale-search' },
          },
        ],
      };
      const reloadedSkill = {
        manifest: { name: 'voice-tools', description: '', eager: false },
        resolvedMcpServers: [
          {
            name: 'current-search',
            config: { transport: 'stdio', command: 'current-search' },
          },
        ],
      };
      vi.mocked(SkillLoader).mockImplementation(() => ({
        loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([initialSkill])),
      }) as any);
      setupVoiceBootstrapMocks(
        config,
        fixture.loadedPersona,
        ok({ id: 'persona-uuid-1234', name: 'assistant', model: 'backend-model' }),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      const service = ctx.voiceSessionService as unknown as {
        options: {
          capturePolicy: (owner: { ownerId: string; loginRevision: number }) => ReturnType<typeof ok>;
        };
      };
      const initial = service.options.capturePolicy({ ownerId: 'voice:assistant', loginRevision: 1 });
      expect(initial.isOk()).toBe(true);
      expect(initial._unsafeUnwrap()).toMatchObject({
        allowedMcpServerNames: ['stale-search'],
      });

      (ctx as unknown as { loadedSkills: unknown[] }).loadedSkills = [reloadedSkill];
      const reloaded = service.options.capturePolicy({ ownerId: 'voice:assistant', loginRevision: 1 });
      expect(reloaded.isOk()).toBe(true);
      expect(reloaded._unsafeUnwrap()).toMatchObject({
        allowedMcpServerNames: ['current-search'],
      });
    });

    it.each([
      ['missing', ok(null), 'Voice persona not found'],
      ['lookup error', err(new Error('persona row lookup failed')), 'persona row lookup failed'],
    ])('fails voice startup when the persisted persona row is %s', async (_state, personaRowResult, expectedMessage) => {
      const { config, loadedPersona } = makeVoicePersonaFixture();
      const { db, observability } = setupVoiceBootstrapMocks(
        config,
        loadedPersona,
        personaRowResult,
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      const bootstrapError = result._unsafeUnwrapErr();
      expect(bootstrapError.cause?.message ?? bootstrapError.message).toContain(expectedMessage);
      expect(db.close).toHaveBeenCalledOnce();
      expect(observability.shutdown).toHaveBeenCalledOnce();
    });

    it('creates HostToolsBridge and attaches it to context', async () => {
      setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(HostToolsBridge).toHaveBeenCalledOnce();
      // Verify bridge was constructed with the context object AND the real
      // image lookup services — without the second argument `image_lookup`
      // stays disabled for every persona.
      expect(HostToolsBridge).toHaveBeenCalledWith(
        expect.objectContaining({ dataDir: '/tmp/test-data' }),
        expect.objectContaining({
          images: expect.any(Object),
          findings: expect.any(Object),
        }),
        // The built-in background profiles load from templates/background-profiles.
        expect.objectContaining({
          get: expect.any(Function),
        }),
      );
      const profiles = vi.mocked(HostToolsBridge).mock.calls[0][2] as ReadonlyMap<string, unknown>;
      expect([...profiles.keys()].sort()).toEqual(['researcher', 'script-writer']);
      const ctx = result._unsafeUnwrap();
      expect(ctx.hostToolsBridge).toBeDefined();
    });

    it('wires the Image/Finding context sources over the shipped image services', async () => {
      setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();

      // The same ADR-0002 port the AgentRunner is constructed with, and the
      // same Finding ledger the bridge reads, are built from this context's
      // repositories — no separate in-memory state.
      expect(ctx.imageContextSource).toBeInstanceOf(DaemonImageContextSource);
      const [, lookupServices] = vi.mocked(HostToolsBridge).mock.calls[0]! as [
        unknown,
        { images: unknown; findings: unknown },
      ];
      expect(lookupServices.images).toBeInstanceOf(ImageLookupAccessAdapter);
      // The Finding ledger handed to the bridge is the canonical repository,
      // not a per-tool copy (constructed exactly once per bootstrap).
      expect(lookupServices.findings).toBeTypeOf('object');
      expect(lookupServices.findings).not.toBeNull();
      expect(FindingRepository).toHaveBeenCalledOnce();
    });

    it('constructs background task persistence and background agent manager', async () => {
      setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(BackgroundTaskRepository).toHaveBeenCalledOnce();
      expect(BackgroundAgentManager).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: expect.anything(),
          queueManager: expect.anything(),
          maxConcurrent: 3,
          defaultTimeoutMinutes: 30,
          defaultProvider: 'claude-code',
          providerRegistry: expect.anything(),
        }),
      );
      expect(
        (vi.mocked(BackgroundAgentManager).mock.results[0]?.value as any).recoverOrphanedTasks,
      ).toHaveBeenCalledOnce();
    });

    it('wires ExecutionEnvManager when sprites are enabled', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(makeConfig({
          sprites: {
            enabled: true,
            token: 'sprites-token',
            apiBaseUrl: 'https://api.sprites.dev',
            workingDirectory: '/workspace',
            createTimeoutMs: 60000,
            execTimeoutMs: 1200000,
            autoDestroyOnCompletion: true,
            resourceLimits: { cpus: 2, memoryMb: 4096, diskGb: 20 },
          },
        }) as any),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().executionEnvManager).toBeDefined();
      expect(ExecutionEnvManager).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: expect.anything(),
          checkpointRepository: expect.anything(),
          defaultWorkingDirectory: '/workspace',
          defaultExecTimeoutMs: 1200000,
        }),
      );
    });

    it('registers gemini-cli when enabled in provider config', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            agentRunner: {
              defaultProvider: 'gemini-cli',
              providers: {
                'claude-code': {
                  ...makeAgentRunnerProviderConfig(),
                },
                'gemini-cli': {
                  ...makeAgentRunnerProviderConfig({
                    command: 'gemini',
                    contextWindowTokens: 1000000,
                    contextManagement: makeContextManagementConfig({
                      triggerMetric: 'input_tokens',
                      thresholdRatio: 0.8,
                    }),
                  }),
                  options: {
                    defaultModel: 'gemini-2.5-pro',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'gemini-cli',
              providers: {
                'claude-code': {
                  ...makeBackgroundProviderConfig(),
                },
                'gemini-cli': {
                  ...makeBackgroundProviderConfig({
                    command: 'gemini',
                    contextWindowTokens: 1000000,
                  }),
                  options: {
                    defaultModel: 'gemini-2.5-pro',
                  },
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      expect(ctx.providerRegistry.get('gemini-cli')?.provider.name).toBe('gemini-cli');
      expect(ctx.providerRegistry.getDefault(['gemini-cli'])?.provider.name).toBe('gemini-cli');
      expect(BackgroundAgentManager).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: 'gemini-cli',
        }),
      );
    });

    it('registers codex-cli when enabled as the default provider in both registries', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            agentRunner: {
              defaultProvider: 'codex-cli',
              providers: {
                'claude-code': {
                  ...makeAgentRunnerProviderConfig(),
                },
                'codex-cli': {
                  ...makeAgentRunnerProviderConfig({
                    command: 'codex',
                    contextWindowTokens: 200000,
                    contextManagement: makeContextManagementConfig({
                      triggerMetric: 'input_tokens',
                      thresholdRatio: 0.6,
                    }),
                  }),
                  options: {
                    defaultModel: 'gpt-5-codex',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'codex-cli',
              providers: {
                'claude-code': {
                  ...makeBackgroundProviderConfig(),
                },
                'codex-cli': {
                  ...makeBackgroundProviderConfig({
                    command: 'codex',
                    contextWindowTokens: 200000,
                  }),
                  options: {
                    defaultModel: 'gpt-5-codex',
                  },
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      expect(ctx.providerRegistry.get('codex-cli')?.provider.name).toBe('codex-cli');
      expect(ctx.providerRegistry.getDefault(['codex-cli'])?.provider.name).toBe('codex-cli');

      const backgroundProviderRegistry = vi.mocked(BackgroundAgentManager).mock.calls[0]?.[0]
        .providerRegistry;
      expect(backgroundProviderRegistry.get('codex-cli')?.provider.name).toBe('codex-cli');
      expect(backgroundProviderRegistry.getDefault(['codex-cli'])?.provider.name).toBe('codex-cli');
      expect(BackgroundAgentManager).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: 'codex-cli',
        }),
      );
    });

    it('registers openai-compatible when enabled as the default provider in both registries', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            agentRunner: {
              defaultProvider: 'openai-compatible',
              providers: {
                'claude-code': {
                  ...makeAgentRunnerProviderConfig(),
                },
                'openai-compatible': {
                  ...makeAgentRunnerProviderConfig({
                    command: 'node',
                    contextWindowTokens: 256000,
                    contextManagement: makeContextManagementConfig({
                      triggerMetric: 'input_tokens',
                      thresholdRatio: 0.75,
                    }),
                  }),
                  options: {
                    defaultModel: 'qwen3-coder:30b',
                    baseUrl: 'http://127.0.0.1:11434/v1',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'openai-compatible',
              providers: {
                'claude-code': {
                  ...makeBackgroundProviderConfig(),
                },
                'openai-compatible': {
                  ...makeBackgroundProviderConfig({
                    command: 'node',
                    contextWindowTokens: 256000,
                  }),
                  options: {
                    defaultModel: 'qwen3-coder:30b',
                    baseUrl: 'http://127.0.0.1:11434/v1',
                  },
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      expect(ctx.providerRegistry.get('openai-compatible')?.provider.name).toBe(
        'openai-compatible',
      );
      expect(ctx.providerRegistry.getDefault(['openai-compatible'])?.provider.name).toBe(
        'openai-compatible',
      );

      const backgroundProviderRegistry = vi.mocked(BackgroundAgentManager).mock.calls[0]?.[0]
        .providerRegistry;
      expect(backgroundProviderRegistry.get('openai-compatible')?.provider.name).toBe(
        'openai-compatible',
      );
      expect(backgroundProviderRegistry.getDefault(['openai-compatible'])?.provider.name).toBe(
        'openai-compatible',
      );
      expect(BackgroundAgentManager).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: 'openai-compatible',
        }),
      );
    });

    it('registers provider aliases through their configured type', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            auth: {
              mode: 'subscription',
              providers: {
                'ollama-mac': {
                  apiKey: 'local-key',
                  baseURL: 'http://mac.local:11434/v1',
                },
              },
            },
            agentRunner: {
              defaultProvider: 'ollama-mac',
              providers: {
                'ollama-mac': {
                  ...makeAgentRunnerProviderConfig({
                    type: 'openai-compatible',
                    command: 'node',
                    contextWindowTokens: 128000,
                    contextManagement: makeContextManagementConfig({
                      triggerMetric: 'input_tokens',
                      thresholdRatio: 0.75,
                    }),
                  }),
                  options: {
                    defaultModel: 'qwen3-coder:30b',
                    providerId: 'ollama-mac',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'ollama-mac',
              providers: {
                'ollama-mac': {
                  ...makeBackgroundProviderConfig({
                    type: 'openai-compatible',
                    command: 'node',
                    contextWindowTokens: 128000,
                  }),
                  options: {
                    defaultModel: 'qwen3-coder:30b',
                    providerId: 'ollama-mac',
                  },
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      const foregroundEntry = ctx.providerRegistry.get('ollama-mac');
      expect(foregroundEntry?.type).toBe('openai-compatible');
      expect(foregroundEntry?.provider.name).toBe('ollama-mac');
      expect(ctx.providerRegistry.getDefault(['ollama-mac'])?.provider.name).toBe('ollama-mac');

      const prepared = foregroundEntry!.provider.prepareBackgroundInvocation!({
        prompt: 'hello',
        systemPrompt: 'system',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 60_000,
        model: undefined,
      });
      expect(prepared.isOk()).toBe(true);
      const payload = JSON.parse(prepared._unsafeUnwrap().stdin!) as {
        providerId: string;
        baseUrl: string;
        apiKey: string;
      };
      expect(payload.providerId).toBe('ollama-mac');
      expect(payload.baseUrl).toBe('http://mac.local:11434/v1');
      expect(payload.apiKey).toBe('local-key');

      const backgroundProviderRegistry = vi.mocked(BackgroundAgentManager).mock.calls[0]?.[0]
        .providerRegistry;
      expect(backgroundProviderRegistry.get('ollama-mac')?.type).toBe('openai-compatible');
      expect(backgroundProviderRegistry.get('ollama-mac')?.provider.name).toBe('ollama-mac');
    });

    it('passes auth.providers["openai-compatible"] credentials to the provider as runtime fallback', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            auth: {
              mode: 'subscription',
              providers: {
                'openai-compatible': {
                  apiKey: 'ollama-cloud-key',
                  baseURL: 'https://ollama.com/v1',
                },
              },
            },
            agentRunner: {
              defaultProvider: 'openai-compatible',
              providers: {
                'claude-code': {
                  ...makeAgentRunnerProviderConfig(),
                },
                // Intentionally omit options.baseUrl so the provider must
                // fall back to auth.providers['openai-compatible'].baseURL.
                'openai-compatible': {
                  ...makeAgentRunnerProviderConfig({
                    command: 'node',
                    contextWindowTokens: 256000,
                  }),
                  options: {
                    defaultModel: 'qwen3.5:cloud',
                    providerId: 'ollama',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'claude-code',
              providers: {
                'claude-code': {
                  ...makeBackgroundProviderConfig(),
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      const entry = ctx.providerRegistry.get('openai-compatible');
      expect(entry).toBeDefined();

      const prepared = entry!.provider.prepareBackgroundInvocation!({
        prompt: 'hello',
        systemPrompt: 'system',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 60_000,
        model: undefined,
      });

      expect(prepared.isOk()).toBe(true);
      const payload = JSON.parse(prepared._unsafeUnwrap().stdin!) as {
        baseUrl: string;
        apiKey: string;
      };
      expect(payload.baseUrl).toBe('https://ollama.com/v1');
      expect(payload.apiKey).toBe('ollama-cloud-key');
    });

    it('prefers auth.providers.<options.providerId> credentials over the openai-compatible fallback', async () => {
      setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            auth: {
              mode: 'subscription',
              providers: {
                // Natural provider slot (shared with the ollama sub-agent).
                ollama: {
                  apiKey: 'ollama-natural-key',
                  baseURL: 'https://ollama.com/v1',
                },
                // Dedicated fallback slot — should NOT be picked when the
                // providerId-keyed slot exists.
                'openai-compatible': {
                  apiKey: 'should-not-be-used',
                  baseURL: 'https://should-not-be-used.test/v1',
                },
              },
            },
            agentRunner: {
              defaultProvider: 'openai-compatible',
              providers: {
                'claude-code': {
                  ...makeAgentRunnerProviderConfig(),
                },
                'openai-compatible': {
                  ...makeAgentRunnerProviderConfig({
                    command: 'node',
                    contextWindowTokens: 256000,
                  }),
                  options: {
                    defaultModel: 'qwen3.5:cloud',
                    providerId: 'ollama',
                  },
                },
              },
            },
            backgroundAgent: {
              enabled: true,
              maxConcurrent: 3,
              defaultTimeoutMinutes: 30,
              defaultProvider: 'claude-code',
              providers: {
                'claude-code': {
                  ...makeBackgroundProviderConfig(),
                },
              },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();
      const entry = ctx.providerRegistry.get('openai-compatible');
      expect(entry).toBeDefined();

      const prepared = entry!.provider.prepareBackgroundInvocation!({
        prompt: 'hello',
        systemPrompt: 'system',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 60_000,
        model: undefined,
      });

      expect(prepared.isOk()).toBe(true);
      const payload = JSON.parse(prepared._unsafeUnwrap().stdin!) as {
        baseUrl: string;
        apiKey: string;
      };
      expect(payload.baseUrl).toBe('https://ollama.com/v1');
      expect(payload.apiKey).toBe('ollama-natural-key');
    });

    it('calls registerChannels during bootstrap', async () => {
      setupSuccessfulMocks();

      await bootstrap('/config.yaml', logger);

      expect(registerChannels).toHaveBeenCalledOnce();
    });

    it('wires the image subsystem into the pipeline and does not start the lifecycle', async () => {
      setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      const ctx = result._unsafeUnwrap();

      // Store is rooted at the data dir; the port and lifecycle share it.
      expect(ImageStore).toHaveBeenCalledWith('/tmp/test-data');
      const imageServiceDeps = vi.mocked(ImageService).mock.calls.at(-1)![0];
      expect(imageServiceDeps).toEqual(
        expect.objectContaining({
          imageRepo: ctx.repos.image,
          store: ctx.imageStore,
        }),
      );
      // P2-7: read-triggered mutations audit through the SAME shared
      // AuditStore instance (built over the audit repository).
      const auditStoreInstances = vi
        .mocked(RepositoryAuditStore)
        .mock.results.map((r) => r.value);
      expect(auditStoreInstances).toContain(imageServiceDeps.auditStore);
      expect(RepositoryAuditStore).toHaveBeenCalledWith(ctx.repos.audit);
      expect(ImageIngestionCoordinator).toHaveBeenCalledWith(
        expect.objectContaining({
          queueManager: ctx.queueManager,
          imageRepo: ctx.repos.image,
          ingestionRepo: ctx.repos.imageIngestion,
          store: ctx.imageStore,
          imagesConfig: expect.objectContaining({ retentionHours: 24 }),
        }),
      );
      expect(ImageLifecycleManager).toHaveBeenCalledWith(
        expect.objectContaining({
          coordinator: ctx.imageIngestionCoordinator,
          imageRepo: ctx.repos.image,
          store: ctx.imageStore,
          dataDir: '/tmp/test-data',
        }),
      );

      // The pipeline receives the coordinator as its image ingestion service
      // (8th constructor argument), so image-bearing inbound events admit
      // durable Images.
      const pipelineArgs = vi.mocked(MessagePipeline).mock.calls[0]!;
      expect(pipelineArgs[7]).toBe(ctx.imageIngestionCoordinator);

      // Bootstrap must NOT start the lifecycle; the daemon orchestrator
      // starts it before channels come up.
      expect(ctx.imageLifecycle.start).not.toHaveBeenCalled();
    });

    it('binds the session summarizer with the manifest maxTokens budget', async () => {
      const summarizerRun = vi.fn().mockResolvedValue(ok({
        summary: 'Summarized.',
      }));

      vi.doMock('../../../src/subagents/subagent-loader.js', () => ({
        SubAgentLoader: vi.fn().mockImplementation(() => ({
          loadAll: vi.fn().mockImplementation(async (dir: string) => {
            if (dir.includes('subagents/default')) {
              return ok([
                {
                  manifest: {
                    name: 'session-summarizer',
                    version: '0.1.0',
                    description: 'Test summarizer',
                    model: {
                      provider: 'anthropic',
                      name: 'claude-sonnet-4-6',
                      maxTokens: 12345,
                    },
                    requiredCapabilities: [],
                    rootPaths: [],
                    timeoutMs: 30000,
                  },
                  promptContents: ['Summarize the transcript.'],
                  run: summarizerRun,
                  rootDir: '/tmp/session-summarizer',
                },
              ]);
            }
            return ok([]);
          }),
        })),
      }));
      vi.doMock('../../../src/subagents/model-resolver.js', () => ({
        ModelResolver: vi.fn().mockImplementation(() => ({
          resolve: vi.fn().mockReturnValue(ok({ provider: 'anthropic', model: 'resolved-model' })),
        })),
      }));
      vi.resetModules();

      try {
        const { loadConfig: isolatedLoadConfig } = await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } = await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } = await import('../../../src/core/database/migrations/runner.js');
        const { createObservabilityService: isolatedCreateObservabilityService } = await import('../../../src/observability/langfuse/index.js');
        const { bootstrap: isolatedBootstrap } = await import('../../../src/daemon/daemon-bootstrap.js');

        const config = makeConfig();
        const db = makeMockDb();
        const observability = {
          observe: vi.fn(),
          observeWithTraceparent: vi.fn(),
          shutdown: vi.fn().mockResolvedValue(undefined),
        };

        vi.mocked(isolatedLoadConfig).mockReturnValue(ok(config as any));
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(db as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue(observability as any);

        const result = await isolatedBootstrap('/config.yaml', logger);

        expect(result.isOk()).toBe(true);
        const ctx = result._unsafeUnwrap();
        expect(ctx.contextRoller).toBeTruthy();

        const boundSummarizer = (ctx.contextRoller as any).deps.summarizerRun as (
          threadId: string,
          personaId: string,
          input: { transcript: string },
        ) => Promise<unknown>;

        await boundSummarizer('thread-1', 'persona-1', { transcript: 'hello' });

        expect(summarizerRun).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: 'thread-1',
            personaId: 'persona-1',
            maxOutputTokens: 12345,
          }),
          { transcript: 'hello' },
        );
      } finally {
        vi.doUnmock('../../../src/subagents/subagent-loader.js');
        vi.doUnmock('../../../src/subagents/model-resolver.js');
        vi.resetModules();
      }
    });

    it('auto-binds session-reflector alongside session-observer for the OM path', async () => {
      // When a provider opts into observational memory by setting
      // summarizer: session-observer, bootstrap must also bind
      // session-reflector so the context-roller can consolidate the
      // observation log once it crosses MAX_OBSERVATION_CHARS. Without
      // this the roller logs "reflector not available, skipping
      // consolidation" and the log grows unbounded. Regression test for
      // the miswiring observed on the ollama/openai-compatible persona.
      const observerRun = vi.fn().mockResolvedValue(ok({ summary: 'obs' }));
      const reflectorRun = vi.fn().mockResolvedValue(ok({ summary: 'reflected' }));

      vi.doMock('../../../src/subagents/subagent-loader.js', () => ({
        SubAgentLoader: vi.fn().mockImplementation(() => ({
          loadAll: vi.fn().mockImplementation(async (dir: string) => {
            if (!dir.includes('subagents/default')) return ok([]);
            return ok([
              {
                manifest: {
                  name: 'session-observer',
                  version: '0.1.0',
                  description: 'Test observer',
                  model: { provider: 'anthropic', name: 'claude-sonnet-4-6', maxTokens: 8000 },
                  requiredCapabilities: [],
                  rootPaths: [],
                  timeoutMs: 30000,
                },
                promptContents: ['Observe.'],
                run: observerRun,
                rootDir: '/tmp/session-observer',
              },
              {
                manifest: {
                  name: 'session-reflector',
                  version: '0.1.0',
                  description: 'Test reflector',
                  model: { provider: 'anthropic', name: 'claude-sonnet-4-6', maxTokens: 8000 },
                  requiredCapabilities: [],
                  rootPaths: [],
                  timeoutMs: 30000,
                },
                promptContents: ['Reflect.'],
                run: reflectorRun,
                rootDir: '/tmp/session-reflector',
              },
            ]);
          }),
        })),
      }));
      vi.doMock('../../../src/subagents/model-resolver.js', () => ({
        ModelResolver: vi.fn().mockImplementation(() => ({
          resolve: vi.fn().mockReturnValue(ok({ provider: 'anthropic', model: 'resolved-model' })),
        })),
      }));
      vi.resetModules();

      try {
        const { loadConfig: isolatedLoadConfig } = await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } = await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } = await import('../../../src/core/database/migrations/runner.js');
        const { createObservabilityService: isolatedCreateObservabilityService } = await import('../../../src/observability/langfuse/index.js');
        const { bootstrap: isolatedBootstrap } = await import('../../../src/daemon/daemon-bootstrap.js');

        // Configure the provider to use the observer-based OM path.
        const config = makeConfig({
          agentRunner: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': makeAgentRunnerProviderConfig({
                contextManagement: makeContextManagementConfig({ summarizer: 'session-observer' }),
              }),
            },
          },
        });
        const db = makeMockDb();
        const observability = {
          observe: vi.fn(),
          observeWithTraceparent: vi.fn(),
          shutdown: vi.fn().mockResolvedValue(undefined),
        };

        vi.mocked(isolatedLoadConfig).mockReturnValue(ok(config as any));
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(db as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue(observability as any);

        const result = await isolatedBootstrap('/config.yaml', logger);
        expect(result.isOk()).toBe(true);
        const ctx = result._unsafeUnwrap();
        expect(ctx.contextRoller).toBeTruthy();

        const resolver = (ctx.contextRoller as any).deps.resolveSummarizerRun as
          | ((name: string) => ((threadId: string, personaId: string, input: unknown) => Promise<unknown>) | null)
          | undefined;
        expect(resolver).toBeTypeOf('function');

        // Observer IS resolvable (existing behavior).
        expect(resolver!('session-observer')).toBeTypeOf('function');
        // Reflector MUST be resolvable too — this is the fix.
        expect(resolver!('session-reflector')).toBeTypeOf('function');

        // And calling the reflector through the resolver actually reaches
        // the loaded run function, so reflection will succeed at runtime.
        await resolver!('session-reflector')!('t', 'p', { observationLog: 'x' });
        expect(reflectorRun).toHaveBeenCalledOnce();
      } finally {
        vi.doUnmock('../../../src/subagents/subagent-loader.js');
        vi.doUnmock('../../../src/subagents/model-resolver.js');
        vi.resetModules();
      }
    });

    describe('summarizer fallback to the main model of an openai-compatible provider', () => {
      const observerRun = vi.fn().mockResolvedValue(ok({ summary: 'obs' }));
      const reflectorRun = vi.fn().mockResolvedValue(ok({ summary: 'reflected' }));
      const resolverCtor = vi.fn();

      async function bootWith(extraConfig: Record<string, unknown>) {
        observerRun.mockClear();
        reflectorRun.mockClear();
        resolverCtor.mockClear();
        vi.doMock('../../../src/subagents/subagent-loader.js', () => ({
          SubAgentLoader: vi.fn().mockImplementation(() => ({
            loadAll: vi.fn().mockImplementation(async (dir: string) => {
              if (!dir.includes('subagents/default')) return ok([]);
              return ok(
                (['session-observer', 'session-reflector'] as const).map((name) => ({
                  manifest: {
                    name,
                    version: '0.1.0',
                    description: name,
                    model: { provider: 'anthropic', name: 'claude-sonnet-4-6', maxTokens: 16384 },
                    requiredCapabilities: [],
                    rootPaths: [],
                    timeoutMs: 30000,
                  },
                  promptContents: [name],
                  run: name === 'session-observer' ? observerRun : reflectorRun,
                  rootDir: `/tmp/${name}`,
                })),
              );
            }),
          })),
        }));
        // Hosted models do not resolve (no API key); only a provider's own
        // endpoint does.
        vi.doMock('../../../src/subagents/model-resolver.js', async (importOriginal) => {
          const actual = await importOriginal<typeof import('../../../src/subagents/model-resolver.js')>();
          return {
            ...actual,
            ModelResolver: vi.fn().mockImplementation((...args: unknown[]) => {
              resolverCtor(...args);
              return {
                resolve: vi.fn().mockImplementation(async (m: { provider: string }) =>
                  m.provider.startsWith('agent-provider:')
                    ? ok({ modelId: 'fallback-model' })
                    : err(new Error(`no credentials for ${m.provider}`)),
                ),
              };
            }),
          };
        });
        vi.resetModules();

        const { loadConfig: isolatedLoadConfig } = await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } = await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } = await import('../../../src/core/database/migrations/runner.js');
        const { createObservabilityService: isolatedCreateObservabilityService } = await import('../../../src/observability/langfuse/index.js');
        const { bootstrap: isolatedBootstrap } = await import('../../../src/daemon/daemon-bootstrap.js');

        const config = makeConfig({
          agentRunner: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': makeAgentRunnerProviderConfig({
                contextManagement: makeContextManagementConfig({ summarizer: 'session-observer' }),
              }),
              litellm: makeAgentRunnerProviderConfig({
                type: 'openai-compatible',
                command: 'node',
                contextWindowTokens: 16000,
                options: {
                  baseUrl: 'http://litellm:4000/v1',
                  defaultModel: 'glm-flash',
                  headers: { 'X-Gateway': 'talon' },
                },
                contextManagement: makeContextManagementConfig({ summarizer: 'session-observer' }),
              }),
              'litellm-off': makeAgentRunnerProviderConfig({
                enabled: false,
                type: 'openai-compatible',
                command: 'node',
                options: { baseUrl: 'http://off/v1', defaultModel: 'off' },
                contextManagement: makeContextManagementConfig({ summarizer: 'session-observer' }),
              }),
            },
          },
          ...extraConfig,
        });
        vi.mocked(isolatedLoadConfig).mockReturnValue(ok(config as any));
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(makeMockDb() as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue({
          observe: vi.fn(),
          observeWithTraceparent: vi.fn(),
          shutdown: vi.fn().mockResolvedValue(undefined),
        } as any);

        const result = await isolatedBootstrap('/config.yaml', logger);
        expect(result.isOk()).toBe(true);
        return result._unsafeUnwrap();
      }

      afterEach(() => {
        vi.doUnmock('../../../src/subagents/subagent-loader.js');
        vi.doUnmock('../../../src/subagents/model-resolver.js');
        vi.resetModules();
      });

      it('binds observer and reflector to the openai-compatible provider only', async () => {
        const ctx = await bootWith({});

        expect(ctx.contextRoller).toBeTruthy();
        const resolve = (ctx.contextRoller as any).deps.resolveSummarizerRun as (n: string) => unknown;
        expect(resolve('session-observer')).toBeNull();
        expect(resolve('session-observer@litellm')).toBeTypeOf('function');
        expect(resolve('session-reflector@litellm')).toBeTypeOf('function');
        // Claude Code compacts natively, a disabled provider is skipped.
        expect(resolve('session-observer@claude-code')).toBeNull();
        expect(resolve('session-observer@litellm-off')).toBeNull();
        expect(ctx.contextRoller!.summarizerNameFor('session-observer', 'litellm')).toBe(
          'session-observer@litellm',
        );
        expect(ctx.contextRoller!.summarizerNameFor('session-observer', 'claude-code')).toBeUndefined();

        // The endpoint is registered with its headers, the disabled one is not.
        const endpoints = resolverCtor.mock.calls[0]![3] as Record<string, unknown>;
        expect(endpoints).toEqual({
          litellm: { baseURL: 'http://litellm:4000/v1', headers: { 'X-Gateway': 'talon' } },
        });

        // Output budget is capped at a quarter of the provider window.
        await (resolve('session-observer@litellm') as (...a: unknown[]) => Promise<unknown>)(
          't',
          'p',
          { transcript: 'x' },
        );
        expect(observerRun).toHaveBeenCalledWith(
          expect.objectContaining({ maxOutputTokens: 4000 }),
          { transcript: 'x' },
        );
      });

      it('never replaces an explicit subagents override, even an unresolvable one', async () => {
        const ctx = await bootWith({
          subagents: { 'session-observer': { model: [{ provider: 'anthropic', name: 'typo-model' }] } },
        });

        const resolve = (ctx.contextRoller as any).deps.resolveSummarizerRun as (n: string) => unknown;
        expect(resolve('session-observer@litellm')).toBeNull();
        expect(resolve('session-reflector@litellm')).toBeTypeOf('function');
        // The reflector has no override, so it still falls back.
      });
    });

    it('executes bootstrap-bound summarizer, observer, and reflector runs with privacy-safe descendants', async () => {
      const generateObject = vi.fn().mockResolvedValue({
        object: {
          keyFacts: ['stored summary fact'],
          openThreads: ['stored open thread'],
          memoryUpdates: [],
          summary: 'stored summary result',
        },
        usage: { inputTokens: 11, outputTokens: 7 },
      });
      const generateText = vi.fn().mockImplementation(async ({ prompt }: { prompt: string }) => {
        if (prompt.includes('<observation-log>')) {
          return {
            text: 'Date: 2026-10-13\n- retained reflection result',
            usage: { inputTokens: 13, outputTokens: 5 },
          };
        }
        return {
          text: JSON.stringify({
            observations: [
              { date: '2026-10-13', time: '10:00', priority: 'high', text: 'stored observation' },
            ],
            taskComplete: true,
            currentTask: '',
            suggestedContinuation: '',
            memoryUpdates: [],
          }),
          usage: { inputTokens: 17, outputTokens: 9 },
        };
      });
      const fakeModel = {} as any;
      const loadedAgents: any[] = [];
      const executions: Array<{ name: string; context: any; input: unknown }> = [];

      vi.doMock('ai', () => ({ generateObject, generateText }));
      vi.doMock('../../../src/subagents/subagent-loader.js', () => ({
        SubAgentLoader: vi.fn().mockImplementation(() => ({
          loadAll: vi
            .fn()
            .mockImplementation(async (dir: string) =>
              dir.includes('subagents/default') ? ok(loadedAgents) : ok([]),
            ),
        })),
      }));
      vi.doMock('../../../src/subagents/model-resolver.js', () => ({
        ModelResolver: vi.fn().mockImplementation(() => ({
          resolve: vi.fn().mockResolvedValue(ok(fakeModel)),
        })),
      }));
      vi.resetModules();

      try {
        const [{ run: summarize }, { run: observe }, { run: reflect }] = await Promise.all([
          import('../../../src/subagents/default/session-summarizer/index.js'),
          import('../../../src/subagents/default/session-observer/index.js'),
          import('../../../src/subagents/default/session-reflector/index.js'),
        ]);

        const makeAgent = (name: string, run: typeof summarize) => ({
          manifest: {
            name,
            version: '0.1.0',
            description: `Test ${name}`,
            model: { provider: 'anthropic', name: `${name}-manifest`, maxTokens: 2048 },
            requiredCapabilities: [],
            rootPaths: [],
            timeoutMs: 30_000,
            requiresEnv: [],
          },
          promptContents: [`Prompt for ${name}`],
          run: async (context: any, input: unknown) => {
            executions.push({ name, context, input });
            return await run(context, input as any);
          },
          rootDir: `/tmp/${name}`,
        });

        loadedAgents.push(
          makeAgent('session-summarizer', summarize),
          makeAgent('session-observer', observe),
          makeAgent('session-reflector', reflect),
        );

        const { loadConfig: isolatedLoadConfig } =
          await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } =
          await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } =
          await import('../../../src/core/database/migrations/runner.js');
        const { PersonaLoader: isolatedPersonaLoader } =
          await import('../../../src/personas/persona-loader.js');
        const { SkillLoader: isolatedSkillLoader } =
          await import('../../../src/skills/skill-loader.js');
        const { createObservabilityService: isolatedCreateObservabilityService } =
          await import('../../../src/observability/langfuse/index.js');
        const { bootstrap: isolatedBootstrap } =
          await import('../../../src/daemon/daemon-bootstrap.js');

        const provider = (summarizer: string) =>
          makeAgentRunnerProviderConfig({
            type: 'claude-code',
            contextManagement: makeContextManagementConfig({ summarizer }),
          });
        const config = makeConfig({
          agentRunner: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': provider('session-summarizer'),
              'observer-provider': provider('session-observer'),
              'reflector-provider': provider('session-reflector'),
            },
          },
        });
        const db = makeMockDb();
        const observedHandles = [] as Array<{ update: ReturnType<typeof vi.fn> }>;
        const observeService = vi
          .fn()
          .mockImplementation(async (_input: unknown, callback: any) => {
            const handle = {
              update: vi.fn(),
              getTraceparent: vi.fn().mockReturnValue(null),
            };
            observedHandles.push(handle);
            await callback(handle);
            throw new Error('synthetic exporter failure');
          });
        const observability = {
          observe: observeService,
          observeWithTraceparent: observeService,
          shutdown: vi.fn().mockResolvedValue(undefined),
        };

        vi.mocked(isolatedLoadConfig).mockReturnValue(ok(config as any));
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(db as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue(observability as any);
        vi.mocked(isolatedPersonaLoader).mockImplementation(
          () =>
            ({
              loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
              getByName: vi.fn().mockReturnValue(ok({})),
            }) as any,
        );
        vi.mocked(isolatedSkillLoader).mockImplementation(
          () =>
            ({
              loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
            }) as any,
        );

        const result = await isolatedBootstrap('/config.yaml', logger);
        expect(result.isOk()).toBe(true);
        const context = result._unsafeUnwrap();
        const resolver = (context.contextRoller as any).deps.resolveSummarizerRun as (
          name: string,
        ) =>
          | ((
              threadId: string,
              personaId: string,
              input: Record<string, unknown>,
              diagnostics?: { privacy: 'voice' | 'nonvoice' | 'unknown' },
            ) => Promise<any>)
          | null;

        expect(resolver('session-summarizer')).toBeTypeOf('function');
        expect(resolver('session-observer')).toBeTypeOf('function');
        expect(resolver('session-reflector')).toBeTypeOf('function');

        const originalInfo = logger.info;
        const originalWarn = logger.warn;
        (logger as any).info = vi.fn(() => {
          throw new Error('logger unavailable');
        });
        (logger as any).warn = vi.fn(() => {
          throw new Error('logger unavailable');
        });
        let voiceResult: any;
        try {
          voiceResult = await resolver('session-summarizer')!(
            'voice-thread',
            'voice-persona',
            { transcript: 'voice transcript retained for inference' },
            { privacy: 'voice' },
          );
          expect(() =>
            (executions[0].context.services.logger as any).warn(
              { secret: 'voice prompt' },
              'voice output',
            ),
          ).not.toThrow();
        } finally {
          (logger as any).info = originalInfo;
          (logger as any).warn = originalWarn;
        }

        const unknownResult = await resolver('session-observer')!(
          'unknown-thread',
          'unknown-persona',
          { transcript: 'unknown transcript retained for inference' },
          { privacy: 'unknown' },
        );
        const nonVoiceResult = await resolver('session-reflector')!(
          'terminal-thread',
          'terminal-persona',
          { observationLog: 'stored observation input' },
          { privacy: 'nonvoice' },
        );

        expect(voiceResult.isOk()).toBe(true);
        expect(voiceResult._unsafeUnwrap().summary).toBe('stored summary result');
        expect(unknownResult.isOk()).toBe(true);
        expect((unknownResult._unsafeUnwrap().data as any).observations).toHaveLength(1);
        expect(nonVoiceResult.isOk()).toBe(true);
        expect((nonVoiceResult._unsafeUnwrap().data as any).consolidatedLog).toContain(
          'retained reflection result',
        );
        expect(executions.map(({ name }) => name)).toEqual([
          'session-summarizer',
          'session-observer',
          'session-reflector',
        ]);
        expect(executions.map(({ context: runContext }) => runContext.telemetry)).toEqual([
          { isEnabled: false },
          { isEnabled: false },
          { isEnabled: true },
        ]);
        expect(executions[0].context.services.logger).not.toBe(logger);
        expect(executions[1].context.services.logger).not.toBe(logger);
        expect(executions[2].context.services.logger).toBe(logger);
        expect(generateObject).toHaveBeenCalledOnce();
        expect(generateText).toHaveBeenCalledTimes(2);
        expect(generateObject.mock.calls[0][0].experimental_telemetry).toEqual({
          isEnabled: false,
        });
        expect(generateText.mock.calls.map(([options]) => options.experimental_telemetry)).toEqual([
          { isEnabled: false },
          { isEnabled: true },
        ]);
        expect(observeService).toHaveBeenCalledTimes(2);
        expect(observeService.mock.calls[0][0]).toMatchObject({
          type: 'agent',
          name: 'voice-agent',
          input: '[voice context redacted]',
        });
        expect(JSON.stringify(observeService.mock.calls)).not.toContain(
          'voice transcript retained',
        );
        expect(observedHandles).toHaveLength(2);
      } finally {
        vi.doUnmock('../../../src/subagents/subagent-loader.js');
        vi.doUnmock('../../../src/subagents/model-resolver.js');
        vi.doUnmock('ai');
        vi.resetModules();
      }
    });

    it('preserves actual observer and summarizer results across malformed output and model failover', async () => {
      const generateObject = vi
        .fn()
        .mockRejectedValueOnce(new Error('synthetic provider model failure'))
        .mockResolvedValueOnce({
          object: {
            keyFacts: ['failover fact'],
            openThreads: [],
            memoryUpdates: [],
            summary: 'failover summary result',
          },
          usage: { inputTokens: 19, outputTokens: 8 },
        });
      const generateText = vi
        .fn()
        .mockResolvedValueOnce({
          text: 'malformed observer output',
          usage: { inputTokens: 23, outputTokens: 3 },
        })
        .mockResolvedValueOnce({
          text: JSON.stringify({
            observations: [
              {
                date: '2026-10-13',
                time: '11:00',
                priority: 'medium',
                text: 'failover observation',
              },
            ],
            taskComplete: false,
            currentTask: 'stored current task',
            suggestedContinuation: 'stored continuation',
            memoryUpdates: [],
          }),
          usage: { inputTokens: 29, outputTokens: 11 },
        });
      const fakeModel = {} as any;
      const loadedAgents: any[] = [];
      const executions: Array<{ name: string; context: any }> = [];
      const resolve = vi.fn().mockResolvedValue(ok(fakeModel));

      vi.doMock('ai', () => ({ generateObject, generateText }));
      vi.doMock('../../../src/subagents/subagent-loader.js', () => ({
        SubAgentLoader: vi.fn().mockImplementation(() => ({
          loadAll: vi
            .fn()
            .mockImplementation(async (dir: string) =>
              dir.includes('subagents/default') ? ok(loadedAgents) : ok([]),
            ),
        })),
      }));
      vi.doMock('../../../src/subagents/model-resolver.js', () => ({
        ModelResolver: vi.fn().mockImplementation(() => ({ resolve })),
      }));
      vi.resetModules();

      try {
        const [{ run: summarize }, { run: observe }] = await Promise.all([
          import('../../../src/subagents/default/session-summarizer/index.js'),
          import('../../../src/subagents/default/session-observer/index.js'),
        ]);
        const makeAgent = (name: string, run: typeof summarize) => ({
          manifest: {
            name,
            version: '0.1.0',
            description: `Test ${name}`,
            model: { provider: 'anthropic', name: `${name}-manifest`, maxTokens: 2048 },
            requiredCapabilities: [],
            rootPaths: [],
            timeoutMs: 30_000,
            requiresEnv: [],
          },
          promptContents: [`Prompt for ${name}`],
          run: async (context: any, input: unknown) => {
            executions.push({ name, context });
            return await run(context, input as any);
          },
          rootDir: `/tmp/${name}`,
        });
        loadedAgents.push(
          makeAgent('session-summarizer', summarize),
          makeAgent('session-observer', observe),
        );

        const { loadConfig: isolatedLoadConfig } =
          await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } =
          await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } =
          await import('../../../src/core/database/migrations/runner.js');
        const { PersonaLoader: isolatedPersonaLoader } =
          await import('../../../src/personas/persona-loader.js');
        const { SkillLoader: isolatedSkillLoader } =
          await import('../../../src/skills/skill-loader.js');
        const { createObservabilityService: isolatedCreateObservabilityService } =
          await import('../../../src/observability/langfuse/index.js');
        const { bootstrap: isolatedBootstrap } =
          await import('../../../src/daemon/daemon-bootstrap.js');

        const provider = (summarizer: string) =>
          makeAgentRunnerProviderConfig({
            type: 'claude-code',
            contextManagement: makeContextManagementConfig({ summarizer }),
          });
        const config = makeConfig({
          agentRunner: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': provider('session-summarizer'),
              'observer-provider': provider('session-observer'),
            },
          },
          subagents: {
            'session-summarizer': {
              model: [{ provider: 'anthropic', name: 'summary-fallback', maxTokens: 1024 }],
            },
            'session-observer': {
              model: [{ provider: 'anthropic', name: 'observer-fallback', maxTokens: 1024 }],
            },
          },
        });
        const db = makeMockDb();
        const observeService = vi
          .fn()
          .mockImplementation(
            async (_input: unknown, callback: any) =>
              await callback({ update: vi.fn(), getTraceparent: vi.fn().mockReturnValue(null) }),
          );
        const observability = {
          observe: observeService,
          observeWithTraceparent: observeService,
          shutdown: vi.fn().mockResolvedValue(undefined),
        };

        vi.mocked(isolatedLoadConfig).mockReturnValue(ok(config as any));
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(db as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue(observability as any);
        vi.mocked(isolatedPersonaLoader).mockImplementation(
          () =>
            ({
              loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
              getByName: vi.fn().mockReturnValue(ok({})),
            }) as any,
        );
        vi.mocked(isolatedSkillLoader).mockImplementation(
          () =>
            ({
              loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
            }) as any,
        );

        const result = await isolatedBootstrap('/config.yaml', logger);
        expect(result.isOk()).toBe(true);
        const context = result._unsafeUnwrap();
        const resolver = (context.contextRoller as any).deps.resolveSummarizerRun as (
          name: string,
        ) =>
          | ((
              threadId: string,
              personaId: string,
              input: Record<string, unknown>,
              diagnostics?: { privacy: 'voice' | 'nonvoice' | 'unknown' },
            ) => Promise<any>)
          | null;

        const summaryResult = await resolver('session-summarizer')!(
          'summary-thread',
          'summary-persona',
          { transcript: 'failover transcript retained for inference' },
          { privacy: 'nonvoice' },
        );
        const observerResult = await resolver('session-observer')!(
          'observer-thread',
          'observer-persona',
          { transcript: 'malformed output must fail over' },
          { privacy: 'unknown' },
        );

        expect(summaryResult.isOk()).toBe(true);
        expect(summaryResult._unsafeUnwrap().summary).toBe('failover summary result');
        expect(observerResult.isOk()).toBe(true);
        expect(observerResult._unsafeUnwrap().summary).toBe('stored current task');
        expect((observerResult._unsafeUnwrap().data as any).taskComplete).toBe(false);
        expect((observerResult._unsafeUnwrap().data as any).suggestedContinuation).toBe(
          'stored continuation',
        );
        expect(generateObject).toHaveBeenCalledTimes(2);
        expect(generateText).toHaveBeenCalledTimes(2);
        expect(executions.map(({ name }) => name)).toEqual([
          'session-summarizer',
          'session-summarizer',
          'session-observer',
          'session-observer',
        ]);
        expect(
          executions.slice(0, 2).every(({ context: runContext }) => runContext.telemetry.isEnabled),
        ).toBe(true);
        expect(
          executions.slice(2).every(({ context: runContext }) => !runContext.telemetry.isEnabled),
        ).toBe(true);
        expect(
          generateObject.mock.calls.map(([options]) => options.experimental_telemetry),
        ).toEqual([{ isEnabled: true }, { isEnabled: true }]);
        expect(generateText.mock.calls.map(([options]) => options.experimental_telemetry)).toEqual([
          { isEnabled: false },
          { isEnabled: false },
        ]);
        expect(resolve).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'summary-fallback', source: 'override' }),
        );
        expect(resolve).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'observer-fallback', source: 'override' }),
        );
      } finally {
        vi.doUnmock('../../../src/subagents/subagent-loader.js');
        vi.doUnmock('../../../src/subagents/model-resolver.js');
        vi.doUnmock('ai');
        vi.resetModules();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Vision chain gate + Inspection service reachability (TASK-014)
  //
  // These fixtures drive the REAL merge order (built-in → cwd/subagents →
  // dataDir/subagents) by writing an actual `dataDir/subagents/vision` agent
  // on disk, so the assertion is about the merged chain the runner would
  // resolve — not a standalone predicate.
  // -------------------------------------------------------------------------

  describe('vision model chain gate', () => {
    let tempDataDir: string | undefined;

    /**
     * Creates a temp dataDir whose `subagents/vision` manifest replaces the
     * built-in vision sub-agent with the given model provider.
     */
    function writeVisionOverride(
      provider: string,
      modelName: string,
    ): string {
      tempDataDir = mkdtempSync(join(tmpdir(), 'talon-vision-chain-'));
      const agentDir = join(tempDataDir, 'subagents', 'vision');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, 'subagent.yaml'),
        [
          'name: vision',
          'version: 9.9.9',
          'description: Custom vision replacement used by the merged-chain gate test',
          'model:',
          `  provider: ${provider}`,
          `  name: ${modelName}`,
          '  maxTokens: 4096',
          'timeoutMs: 60000',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(agentDir, 'index.js'),
        'export async function run() {\n  return { summary: "must never run" };\n}\n',
      );
      return tempDataDir;
    }

    afterEach(() => {
      if (tempDataDir) {
        rmSync(tempDataDir, { recursive: true, force: true });
        tempDataDir = undefined;
      }
    });

    it('accepts the built-in vision chain and proceeds to channel registration', async () => {
      setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(registerChannels).toHaveBeenCalledOnce();
    });

    it('fails startup when a dataDir manifest replaces vision with a text-only model', async () => {
      const { db, observability } = setupSuccessfulMocks();
      const dataDir = writeVisionOverride('claude-code', 'claude-opus-4-7');
      // loadConfig is mocked, so the returned config decides dataDir.
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig({ dataDir }) as any));

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      const message = result._unsafeUnwrapErr().message;
      expect(message).toContain('Invalid vision model chain');
      expect(message).toContain('claude-code/claude-opus-4-7 (manifest)');
      // The merged winner replaced the built-in anthropic chain, so no
      // inference entry may appear as the offending line.
      expect(message).not.toContain('anthropic/');
      // Fail closed before any channel work.
      expect(registerChannels).not.toHaveBeenCalled();
      expect(db.close).toHaveBeenCalledOnce();
      expect(observability.shutdown).toHaveBeenCalledOnce();
    });

    it('fails startup when a configured vision override injects a text-only entry', async () => {
      const { db, observability } = setupSuccessfulMocks();
      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            subagents: {
              vision: { model: [{ provider: 'claude-code', name: 'claude-sonnet-4-6' }] },
            },
          }) as any,
        ),
      );

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isErr()).toBe(true);
      const message = result._unsafeUnwrapErr().message;
      expect(message).toContain('Invalid vision model chain');
      expect(message).toContain('claude-code/claude-sonnet-4-6 (override)');
      expect(registerChannels).not.toHaveBeenCalled();
      expect(db.close).toHaveBeenCalledOnce();
      expect(observability.shutdown).toHaveBeenCalledOnce();
    });

    it('accepts a custom dataDir vision manifest that keeps an inference provider', async () => {
      setupSuccessfulMocks();
      const dataDir = writeVisionOverride('ollama', 'llava-unicom-mini');
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig({ dataDir }) as any));

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(registerChannels).toHaveBeenCalledOnce();
    });
  });

  describe('Inspection service reachability', () => {
    it('supplies the Finding ledger and configured Inspection ceiling to the sub-agent services', async () => {
      const runnerCtorArgs: unknown[][] = [];
      vi.doMock('../../../src/subagents/subagent-runner.js', async (importOriginal) => {
        const actual = await importOriginal<typeof import('../../../src/subagents/subagent-runner.js')>();
        return {
          ...actual,
          SubAgentRunner: class extends actual.SubAgentRunner {
            constructor(...args: ConstructorParameters<typeof actual.SubAgentRunner>) {
              super(...args);
              runnerCtorArgs.push(args);
            }
          },
        };
      });
      vi.resetModules();

      try {
        const { loadConfig: isolatedLoadConfig } = await import('../../../src/core/config/config-loader.js');
        const { createDatabase: isolatedCreateDatabase } = await import('../../../src/core/database/connection.js');
        const { runMigrations: isolatedRunMigrations } = await import('../../../src/core/database/migrations/runner.js');
        const { createObservabilityService: isolatedCreateObservabilityService } = await import('../../../src/observability/langfuse/index.js');
        const isolatedRepos = await import('../../../src/core/database/repositories/index.js');
        const { ImageService: isolatedImageService } = await import('../../../src/images/image-service.js');
        const { bootstrap: isolatedBootstrap } = await import('../../../src/daemon/daemon-bootstrap.js');

        const db = makeMockDb();
        const observability = {
          observe: vi.fn(),
          observeWithTraceparent: vi.fn(),
          shutdown: vi.fn().mockResolvedValue(undefined),
        };
        vi.mocked(isolatedLoadConfig).mockReturnValue(
          ok(
            makeConfig({
              images: {
                maxInputBytes: 10_485_760,
                maxPerMessage: 5,
                maxPerInspection: 3,
                maxEdge: 4096,
                jpegQuality: 85,
                retentionHours: 24,
              },
            }) as any,
          ),
        );
        vi.mocked(isolatedCreateDatabase).mockReturnValue(ok(db as any));
        vi.mocked(isolatedRunMigrations).mockReturnValue(ok(1));
        vi.mocked(isolatedCreateObservabilityService).mockResolvedValue(observability as any);

        const result = await isolatedBootstrap('/config.yaml', logger);
        expect(result.isOk()).toBe(true);

        expect(runnerCtorArgs).toHaveLength(1);
        const services = runnerCtorArgs[0]?.[2] as {
          images?: unknown;
          findings?: unknown;
          imageInspectionLimits?: { maxPerInspection: number };
        };

        // ImageAccess port reaches the runner (wired by TASK-010/014).
        expect(services.images).toBeInstanceOf(Object);
        expect(isolatedImageService).toHaveBeenCalled();

        // Canonical Finding ledger reaches the runner, constructed over the
        // daemon's own database handle.
        expect(services.findings).toBeInstanceOf(Object);
        expect(isolatedRepos.FindingRepository).toHaveBeenCalledWith(db);
        expect(services.findings).toBe(
          vi.mocked(isolatedRepos.FindingRepository).mock.results[0]?.value,
        );

        // The ceiling comes from the validated images config section.
        expect(services.imageInspectionLimits).toEqual({ maxPerInspection: 3 });
      } finally {
        vi.doUnmock('../../../src/subagents/subagent-runner.js');
        vi.resetModules();
      }
    });

    it('constructs the Finding repository over the opened database', async () => {
      const { db } = setupSuccessfulMocks();

      const result = await bootstrap('/config.yaml', logger);

      expect(result.isOk()).toBe(true);
      expect(FindingRepository).toHaveBeenCalledWith(db);
    });
  });
});

describe('bootstrap with scripts enabled', () => {
  const DIGEST_IMAGE = `node@sha256:${'b'.repeat(64)}`;
  let logger: pino.Logger;
  let root: string;
  let setInboundCommandHandler: ReturnType<typeof vi.fn>;
  let setScriptRunner: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    logger = createSilentLogger();
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'bootstrap-scripts-'));
    const { config } = setupSuccessfulMocks();
    const scripts = ScriptsConfigSchema.parse({
      enabled: true,
      root: join(root, 'scripts'),
      image: DIGEST_IMAGE,
      // No Docker in a unit test: the reaper fails to connect and only warns.
      dockerSocket: join(root, 'no-docker.sock'),
    });
    vi.mocked(loadConfig).mockReturnValue(ok({ ...(config as object), scripts } as any));
    vi.mocked(PersonaRepository).mockImplementation(
      () => ({ findAll: vi.fn().mockReturnValue(ok([{ id: 'persona-1' }])) }) as any,
    );
    setInboundCommandHandler = vi.fn();
    vi.mocked(MessagePipeline).mockImplementation(() => ({ setInboundCommandHandler }) as any);
    setScriptRunner = vi.fn();
    vi.mocked(Scheduler).mockImplementation(() => ({ setScriptRunner }) as any);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.mocked(MessagePipeline).mockImplementation(() => ({}) as any);
    vi.mocked(Scheduler).mockImplementation(() => ({}) as any);
  });

  it('builds the script service and gives the pipeline a handler and the scheduler a runner', async () => {
    const result = await bootstrap('/config.yaml', logger);

    expect(result.isOk()).toBe(true);
    const ctx = result._unsafeUnwrap();
    expect(ctx.scriptService).toBeDefined();
    expect(ctx.scriptService).not.toBeNull();
    expect(setInboundCommandHandler).toHaveBeenCalledTimes(1);
    const [handler, sendReply] = setInboundCommandHandler.mock.calls[0];
    expect(typeof handler.matches).toBe('function');
    expect(typeof handler.handle).toBe('function');
    expect(typeof sendReply).toBe('function');
    expect(handler.matches({ channelName: 'c', externalThreadId: 't', content: 'hi' })).toBe(false);
    expect(setScriptRunner).toHaveBeenCalledWith(ctx.scriptService);
    // script_manage reads the service through the bridge, and the guide loads from templates/.
    expect(ctx.hostToolsBridge.setScriptService).toHaveBeenCalledWith(ctx.scriptService);
    expect(ctx.hostToolsBridge.setScriptGuide).toHaveBeenCalledWith(
      expect.stringContaining('script'),
    );
  });

  it('fails when the image is not pinned by digest', async () => {
    const loaded = vi.mocked(loadConfig).getMockImplementation()!('/config.yaml') as any;
    vi.mocked(loadConfig).mockReturnValue(
      ok({ ...loaded.value, scripts: { ...loaded.value.scripts, image: 'node:24' } }),
    );

    const result = await bootstrap('/config.yaml', logger);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('script runtime');
    expect(setInboundCommandHandler).not.toHaveBeenCalled();
    expect(setScriptRunner).not.toHaveBeenCalled();
  });

  it('rejects an image that is not pinned at config load', () => {
    const unpinned = TalondConfigSchema.safeParse({ scripts: { enabled: true, image: 'node:24' } });
    expect(unpinned.success).toBe(false);
    expect(unpinned.error?.issues.map((issue) => issue.path.join('.'))).toContain('scripts.image');
    const pinned = TalondConfigSchema.safeParse({ scripts: { enabled: true, image: DIGEST_IMAGE } });
    expect(pinned.success).toBe(true);
  });
});
