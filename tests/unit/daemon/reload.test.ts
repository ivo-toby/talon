/**
 * Unit tests for TalondDaemon hot-reload behaviour.
 *
 * Bootstrap is mocked to produce a DaemonContext. The reload path
 * calls loadConfig directly (not bootstrap), so we mock that too.
 * Focus is on config-diff detection and correct log output.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ok, err } from 'neverthrow';
import type pino from 'pino';

// ---------------------------------------------------------------------------
// Module-level mocks
// ---------------------------------------------------------------------------

vi.mock('../../../src/daemon/daemon-bootstrap.js', () => ({
  bootstrap: vi.fn(),
}));

vi.mock('../../../src/core/config/config-loader.js', () => ({
  loadConfig: vi.fn(),
}));

vi.mock('../../../src/daemon/lifecycle.js', () => ({
  recoverFromCrash: vi.fn(),
  writePidFile: vi.fn(),
  removePidFile: vi.fn(),
}));

vi.mock('../../../src/channels/channel-setup.js', () => ({
  registerChannels: vi.fn(),
  injectSiblingBotIds: vi.fn(),
}));

vi.mock('../../../src/skills/skill-loader.js', () => ({
  SkillLoader: vi.fn().mockImplementation(() => ({
    loadFromPersonaConfig: vi.fn().mockResolvedValue(ok([])),
  })),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { TalondDaemon } from '../../../src/daemon/daemon.js';
import { bootstrap } from '../../../src/daemon/daemon-bootstrap.js';
import { loadConfig } from '../../../src/core/config/config-loader.js';
import { registerChannels } from '../../../src/channels/channel-setup.js';
import { ConfigError } from '../../../src/core/errors/index.js';
import type { DaemonContext } from '../../../src/daemon/daemon-context.js';
import { createDiscardLogger } from './helpers.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function createSilentLogger(): pino.Logger {
  return createDiscardLogger('silent');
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
    a2a: { notifyBatchWindowSeconds: 20 },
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
    ...overrides,
  };
}

function makeMockContext(configOverrides: Record<string, unknown> = {}): DaemonContext {
  const config = makeConfig(configOverrides);
  return {
    db: { close: vi.fn() } as any,
    config: config as any,
    configPath: '/config.yaml',
    dataDir: '/tmp/test-data',
    repos: {
      queue: {} as any,
      a2aTask: {} as any,
      thread: {} as any,
      channel: {} as any,
      persona: {} as any,
      backgroundTask: {} as any,
      schedule: {} as any,
      audit: {} as any,
      message: {} as any,
      run: { aggregateByPeriod: vi.fn().mockReturnValue(ok({ total_input_tokens: 0, total_output_tokens: 0, total_cost_usd: 0 })) } as any,
      binding: {} as any,
      memory: {} as any,
    },
    channelRegistry: {
      startAll: vi.fn().mockResolvedValue(undefined),
      stopAll: vi.fn().mockResolvedValue(undefined),
      listAll: vi.fn().mockReturnValue([]),
      register: vi.fn(),
      unregister: vi.fn(),
      get: vi.fn(),
    } as any,
    queueManager: {
      startProcessing: vi.fn(),
      stopProcessing: vi.fn(),
      stats: vi.fn().mockReturnValue({ pending: 0, claimed: 0, processing: 0, deadLetter: 0 }),
    } as any,
    scheduler: { start: vi.fn(), stop: vi.fn() } as any,
    personaLoader: {
      loadFromConfig: vi.fn().mockResolvedValue(ok(undefined)),
    } as any,
    sessionTracker: { clearAll: vi.fn(), getSessionId: vi.fn(), setSessionId: vi.fn() } as any,
    threadWorkspace: {} as any,
    auditLogger: {} as any,
    skillResolver: {} as any,
    loadedSkills: [],
    messagePipeline: {} as any,
    backgroundAgentManager: { shutdown: vi.fn() } as any,
    contextAssembler: {} as any,
    hostToolsBridge: { path: '/tmp/host-tools.sock', start: vi.fn(), stop: vi.fn() } as any,
    imageStore: {} as any,
    imageIngestionCoordinator: {
      fenceAdmissions: vi.fn(),
      drainActiveIngestion: vi.fn().mockResolvedValue({ drained: 0, abandoned: 0 }),
      abandonActiveIngestion: vi.fn().mockResolvedValue({ retired: 0, stagingCleaned: 0, stagingFailed: 0 }),
    } as any,
    imageAccess: {} as any,
    imageLifecycle: {
      start: vi.fn().mockResolvedValue({ completed: true, timedOut: false, report: null }),
      stop: vi.fn().mockResolvedValue({ drained: true }),
    } as any,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() } as any,
    // Partial mock: only the fields exercised by reload/start/stop paths are
    // populated; the assertion keeps the historical mock shape compiling.
  } as unknown as DaemonContext;
}

function setupSuccessfulStart(configOverrides: Record<string, unknown> = {}) {
  const ctx = makeMockContext(configOverrides);
  vi.mocked(bootstrap).mockResolvedValue(ok(ctx));
  return ctx;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TalondDaemon.reload()', () => {
  let daemon: TalondDaemon;

  beforeEach(() => {
    daemon = new TalondDaemon(createSilentLogger());
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (daemon.state !== 'stopped') {
      await daemon.stop();
    }
  });

  // -------------------------------------------------------------------------
  // Guard conditions
  // -------------------------------------------------------------------------

  describe('guard conditions', () => {
    it('returns Err(DaemonError) when daemon is not running', async () => {
      const result = await daemon.reload('/config.yaml');

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().code).toBe('DAEMON_ERROR');
    });

    it('error message mentions current state', async () => {
      const result = await daemon.reload('/config.yaml');

      expect(result._unsafeUnwrapErr().message).toContain('stopped');
    });
  });

  // -------------------------------------------------------------------------
  // Config path resolution
  // -------------------------------------------------------------------------

  describe('config path resolution', () => {
    it('uses the provided configPath when given', async () => {
      setupSuccessfulStart();
      await daemon.start('/original.yaml');

      const newConfig = makeConfig();
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await daemon.reload('/updated.yaml');

      expect(loadConfig).toHaveBeenCalledWith('/updated.yaml');
    });

    it('falls back to the startup configPath when no argument given', async () => {
      const ctx = setupSuccessfulStart();
      await daemon.start('/startup.yaml');

      const newConfig = makeConfig();
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await daemon.reload();

      // configPath comes from the DaemonContext, which was set to '/config.yaml'
      expect(loadConfig).toHaveBeenCalledWith('/config.yaml');
    });

    it('returns Ok when configPath is omitted and startup path is known', async () => {
      setupSuccessfulStart();
      await daemon.start('/config.yaml');

      const newConfig = makeConfig();
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      const result = await daemon.reload();

      expect(result.isOk()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Config load failure
  // -------------------------------------------------------------------------

  describe('config load failure', () => {
    it('returns Err(DaemonError) when config re-read fails', async () => {
      setupSuccessfulStart();
      await daemon.start('/config.yaml');

      vi.mocked(loadConfig).mockReturnValue(err(new ConfigError('file not found')));

      const result = await daemon.reload('/bad.yaml');

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().code).toBe('DAEMON_ERROR');
    });

    it('error wraps the underlying ConfigError message', async () => {
      setupSuccessfulStart();
      await daemon.start('/config.yaml');

      vi.mocked(loadConfig).mockReturnValue(err(new ConfigError('YAML syntax error')));

      const result = await daemon.reload('/bad.yaml');

      expect(result._unsafeUnwrapErr().message).toContain('YAML syntax error');
    });

    it('does not change daemon state on config load failure', async () => {
      setupSuccessfulStart();
      await daemon.start('/config.yaml');

      vi.mocked(loadConfig).mockReturnValue(err(new ConfigError('fail')));
      await daemon.reload('/bad.yaml');

      expect(daemon.state).toBe('running');
    });
  });

  // -------------------------------------------------------------------------
  // Log level changes
  // -------------------------------------------------------------------------

  describe('images config', () => {
    const startupImages = {
      maxInputBytes: 10_485_760,
      maxPerMessage: 5,
      maxPerInspection: 5,
      maxEdge: 4096,
      jpegQuality: 85,
      retentionHours: 72,
    };

    it('keeps the running image limits for rebuilt connectors and warns', async () => {
      const ctx = setupSuccessfulStart({ images: startupImages });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warn = vi.spyOn(logger, 'warn');
      vi.mocked(registerChannels).mockClear();

      const changed = { ...startupImages, maxInputBytes: 20_971_520, maxPerMessage: 10 };
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig({ images: changed }) as any));

      const result = await localDaemon.reload('/config.yaml');
      expect(result.isOk()).toBe(true);

      const passed = vi.mocked(registerChannels).mock.calls[0]?.[0] as { images: unknown };
      expect(passed.images).toEqual(startupImages);
      expect((ctx.config as unknown as { images: unknown }).images).toEqual(startupImages);
      expect(
        warn.mock.calls.some(
          (args) => typeof args[0] === 'string' && args[0].includes('images config changed'),
        ),
      ).toBe(true);
      warn.mockRestore();

      await localDaemon.stop();
    });

    it('does not warn when images config is unchanged', async () => {
      setupSuccessfulStart({ images: startupImages });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warn = vi.spyOn(logger, 'warn');

      vi.mocked(loadConfig).mockReturnValue(
        ok(makeConfig({ images: { ...startupImages } }) as any),
      );
      await localDaemon.reload('/config.yaml');

      expect(
        warn.mock.calls.some(
          (args) => typeof args[0] === 'string' && args[0].includes('images config changed'),
        ),
      ).toBe(false);
      warn.mockRestore();
      await localDaemon.stop();
    });
  });

  describe('attachments config', () => {
    const startupAttachments = {
      outbound: {
        threadArtifacts: true,
        allowedRoots: [],
        deniedPaths: [],
        maxBytes: 20_971_520,
        maxPerMessage: 5,
        allowedMimeTypes: ['image/png'],
      },
    };

    it('keeps the running attachment policy and warns when it changed', async () => {
      const ctx = setupSuccessfulStart({ attachments: startupAttachments });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warn = vi.spyOn(logger, 'warn');

      const changed = {
        outbound: { ...startupAttachments.outbound, allowedRoots: ['/srv/reports'] },
      };
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig({ attachments: changed }) as any));

      expect((await localDaemon.reload('/config.yaml')).isOk()).toBe(true);
      expect((ctx.config as unknown as { attachments: unknown }).attachments).toEqual(
        startupAttachments,
      );
      expect(
        warn.mock.calls.some(
          (args) => typeof args[0] === 'string' && args[0].includes('attachments config changed'),
        ),
      ).toBe(true);
      warn.mockRestore();
      await localDaemon.stop();
    });
  });

  describe('log level changes', () => {
    it('updates logger level when logLevel changes', async () => {
      setupSuccessfulStart({ logLevel: 'info' });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');

      const newConfig = makeConfig({ logLevel: 'debug' });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      expect(logger.level).toBe('debug');

      await localDaemon.stop();
    });

    it('does not change logger level when logLevel is unchanged', async () => {
      setupSuccessfulStart({ logLevel: 'info' });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');

      const levelBeforeReload = logger.level;

      const newConfig = makeConfig({ logLevel: 'info' });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      expect(logger.level).toBe(levelBeforeReload);

      await localDaemon.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Channel diff logging
  // -------------------------------------------------------------------------

  describe('channel diff logging', () => {
    it('logs added channels', async () => {
      setupSuccessfulStart({ channels: [] });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const logSpy = vi.spyOn(logger, 'info');

      const newConfig = makeConfig({
        channels: [{ type: 'telegram', name: 'my-telegram', config: {}, enabled: true }],
      });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const calls = logSpy.mock.calls;
      const addedLog = calls.find(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          'added' in (args[0] as Record<string, unknown>) &&
          Array.isArray((args[0] as Record<string, unknown>).added) &&
          ((args[0] as Record<string, unknown>).added as string[]).includes('my-telegram'),
      );
      expect(addedLog).toBeDefined();

      logSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs removed channels', async () => {
      setupSuccessfulStart({
        channels: [{ type: 'telegram', name: 'old-channel', config: {}, enabled: true }],
      });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const logSpy = vi.spyOn(logger, 'info');

      const newConfig = makeConfig({ channels: [] });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const calls = logSpy.mock.calls;
      const removedLog = calls.find(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          'removed' in (args[0] as Record<string, unknown>) &&
          Array.isArray((args[0] as Record<string, unknown>).removed) &&
          ((args[0] as Record<string, unknown>).removed as string[]).includes('old-channel'),
      );
      expect(removedLog).toBeDefined();

      logSpy.mockRestore();
      await localDaemon.stop();
    });

    it('does not log channel changes when channels are identical', async () => {
      const channels = [{ type: 'telegram', name: 'stable', config: {}, enabled: true }];
      setupSuccessfulStart({ channels });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const logSpy = vi.spyOn(logger, 'info');

      const newConfig = makeConfig({ channels });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const calls = logSpy.mock.calls;
      const channelDiffLog = calls.find(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          ('added' in (args[0] as Record<string, unknown>) ||
            'removed' in (args[0] as Record<string, unknown>)),
      );
      expect(channelDiffLog).toBeUndefined();

      logSpy.mockRestore();
      await localDaemon.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Persona diff logging
  // -------------------------------------------------------------------------

  describe('persona diff logging', () => {
    it('logs added personas', async () => {
      setupSuccessfulStart({ personas: [] });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const logSpy = vi.spyOn(logger, 'info');

      const newConfig = makeConfig({
        personas: [{ name: 'new-bot', model: 'claude-sonnet-4-6', skills: [], capabilities: { allow: [], requireApproval: [] }, mounts: [] }],
      });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const calls = logSpy.mock.calls;
      const addedLog = calls.find(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          'added' in (args[0] as Record<string, unknown>) &&
          Array.isArray((args[0] as Record<string, unknown>).added) &&
          ((args[0] as Record<string, unknown>).added as string[]).includes('new-bot'),
      );
      expect(addedLog).toBeDefined();

      logSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs removed personas', async () => {
      setupSuccessfulStart({
        personas: [{ name: 'old-bot', model: 'claude-sonnet-4-6', skills: [], capabilities: { allow: [], requireApproval: [] }, mounts: [] }],
      });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const logSpy = vi.spyOn(logger, 'info');

      const newConfig = makeConfig({ personas: [] });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const calls = logSpy.mock.calls;
      const removedLog = calls.find(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          'removed' in (args[0] as Record<string, unknown>) &&
          Array.isArray((args[0] as Record<string, unknown>).removed) &&
          ((args[0] as Record<string, unknown>).removed as string[]).includes('old-bot'),
      );
      expect(removedLog).toBeDefined();

      logSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs changed personas', async () => {
      const persona = { name: 'agent', model: 'claude-sonnet-4-6', skills: [], capabilities: { allow: [], requireApproval: [] }, mounts: [] };
      setupSuccessfulStart({ personas: [persona] });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const logSpy = vi.spyOn(logger, 'info');

      const newConfig = makeConfig({
        personas: [{ ...persona, model: 'claude-opus-4-6' }],
      });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const calls = logSpy.mock.calls;
      const changedLog = calls.find(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          'changed' in (args[0] as Record<string, unknown>) &&
          Array.isArray((args[0] as Record<string, unknown>).changed) &&
          ((args[0] as Record<string, unknown>).changed as string[]).includes('agent'),
      );
      expect(changedLog).toBeDefined();

      logSpy.mockRestore();
      await localDaemon.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Queue / scheduler config changes
  // -------------------------------------------------------------------------

  describe('queue / scheduler config changes', () => {
    it('logs a warning when queue config changes', async () => {
      setupSuccessfulStart({ queue: { maxAttempts: 3, backoffBaseMs: 1000, backoffMaxMs: 60000, concurrencyLimit: 2 } });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warnSpy = vi.spyOn(logger, 'warn');

      const newConfig = makeConfig({ queue: { maxAttempts: 5, backoffBaseMs: 1000, backoffMaxMs: 60000, concurrencyLimit: 2 } });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const warnCalls = warnSpy.mock.calls;
      const queueWarn = warnCalls.find(
        (args) => typeof args[0] === 'string' && args[0].includes('queue config'),
      );
      expect(queueWarn).toBeDefined();

      warnSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs a warning when a2a limits change', async () => {
      setupSuccessfulStart();
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warnSpy = vi.spyOn(logger, 'warn');

      vi.mocked(loadConfig).mockReturnValue(
        ok(makeConfig({ a2a: { notifyBatchWindowSeconds: 60 } }) as any),
      );
      await localDaemon.reload('/config.yaml');

      expect(
        warnSpy.mock.calls.find(
          (args) => typeof args[0] === 'string' && args[0].includes('a2a limits'),
        ),
      ).toBeDefined();
      warnSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs a warning when provider options change, and none when they do not', async () => {
      const providers = (idle: number): Record<string, unknown> => ({
        agentRunner: {
          providers: {
            local: {
              enabled: true,
              command: 'node',
              options: { requestIdleTimeoutSeconds: idle },
            },
          },
        },
      });
      setupSuccessfulStart(providers(1800));
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warnSpy = vi.spyOn(logger, 'warn');
      const warned = (): boolean =>
        warnSpy.mock.calls.some(
          (args) => typeof args[0] === 'string' && args[0].includes('provider config changed'),
        );

      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig(providers(1800)) as any));
      await localDaemon.reload('/config.yaml');
      expect(warned()).toBe(false);

      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig(providers(3600)) as any));
      await localDaemon.reload('/config.yaml');
      expect(warned()).toBe(true);
      warnSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs a warning when scheduler config changes', async () => {
      setupSuccessfulStart({ scheduler: { tickIntervalMs: 5000 } });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warnSpy = vi.spyOn(logger, 'warn');

      const newConfig = makeConfig({ scheduler: { tickIntervalMs: 10000 } });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const warnCalls = warnSpy.mock.calls;
      const schedulerWarn = warnCalls.find(
        (args) => typeof args[0] === 'string' && args[0].includes('scheduler config'),
      );
      expect(schedulerWarn).toBeDefined();

      warnSpy.mockRestore();
      await localDaemon.stop();
    });

    it('logs a warning when subscription sub-agent configuration changes', async () => {
      setupSuccessfulStart();
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warnSpy = vi.spyOn(logger, 'warn');

      vi.mocked(loadConfig).mockReturnValue(
        ok(
          makeConfig({
            subagentSandbox: {
              codex: {
                enabled: true,
                endpoint: 'http://codex-runner:9700',
                token: 't'.repeat(32),
                startupTimeoutMs: 30_000,
              },
            },
          }) as any,
        ),
      );

      await localDaemon.reload('/config.yaml');

      expect(
        warnSpy.mock.calls.some(
          (args) => typeof args[0] === 'string' && args[0].includes('subscription sub-agent'),
        ),
      ).toBe(true);

      warnSpy.mockRestore();
      await localDaemon.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Container image changes
  // -------------------------------------------------------------------------

  describe('container image changes', () => {
    it('logs a warning when the sandbox image changes', async () => {
      setupSuccessfulStart({
        sandbox: {
          runtime: 'docker',
          image: 'talon-sandbox:v1',
          maxConcurrent: 3,
          networkDefault: 'off',
          idleTimeoutMs: 1800000,
          hardTimeoutMs: 3600000,
          resourceLimits: { memoryMb: 1024, cpus: 1, pidsLimit: 256 },
        },
      });
      const logger = createDiscardLogger('silent');
      const localDaemon = new TalondDaemon(logger);
      await localDaemon.start('/config.yaml');
      const warnSpy = vi.spyOn(logger, 'warn');

      const newConfig = makeConfig({
        sandbox: {
          runtime: 'docker',
          image: 'talon-sandbox:v2',
          maxConcurrent: 3,
          networkDefault: 'off',
          idleTimeoutMs: 1800000,
          hardTimeoutMs: 3600000,
          resourceLimits: { memoryMb: 1024, cpus: 1, pidsLimit: 256 },
        },
      });
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await localDaemon.reload('/config.yaml');

      const warnCalls = warnSpy.mock.calls;
      const imageWarn = warnCalls.find((args) => {
        if (typeof args[0] === 'object' && args[0] !== null) {
          const obj = args[0] as Record<string, unknown>;
          return 'from' in obj && 'to' in obj;
        }
        if (typeof args[1] === 'string') {
          return args[1].includes('container image');
        }
        return false;
      });
      expect(imageWarn).toBeDefined();

      warnSpy.mockRestore();
      await localDaemon.stop();
    });
  });

  // -------------------------------------------------------------------------
  // State invariants
  // -------------------------------------------------------------------------

  describe('state invariants', () => {
    it('daemon remains in running state after successful reload', async () => {
      setupSuccessfulStart();
      await daemon.start('/config.yaml');

      const newConfig = makeConfig();
      vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

      await daemon.reload('/config.yaml');

      expect(daemon.state).toBe('running');
    });

    it('rejects a reload while another reload is in progress', async () => {
      const ctx = setupSuccessfulStart();
      await daemon.start('/config.yaml');
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig() as any));

      let release!: () => void;
      vi.mocked(ctx.channelRegistry.stopAll).mockReturnValueOnce(
        new Promise<void>((r) => {
          release = r;
        }),
      );

      const first = daemon.reload('/config.yaml');
      const second = await daemon.reload('/config.yaml');

      expect(second.isErr()).toBe(true);
      expect(second._unsafeUnwrapErr().message).toContain('already in progress');

      release();
      expect((await first).isOk()).toBe(true);
      expect((await daemon.reload('/config.yaml')).isOk()).toBe(true);
    });

    it('successive reloads are all successful', async () => {
      setupSuccessfulStart();
      await daemon.start('/config.yaml');

      for (let i = 0; i < 3; i++) {
        const newConfig = makeConfig({ logLevel: i % 2 === 0 ? 'info' : 'debug' });
        vi.mocked(loadConfig).mockReturnValue(ok(newConfig as any));

        const result = await daemon.reload('/config.yaml');
        expect(result.isOk()).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------
  // A2A agent-card registry
  // -------------------------------------------------------------------------

  describe('A2A agent-card registry', () => {
    const persona = (name: string) =>
      ({
        config: {
          name,
          model: 'm',
          skills: [],
          capabilities: { allow: [], requireApproval: [] },
        },
      }) as any;

    it('rebuilds the shared registry in place from the reloaded personas', async () => {
      const ctx = setupSuccessfulStart();
      const registry = new Map<string, any>([['old-persona', { id: 'old-persona' }]]);
      (ctx as any).a2aCardRegistry = registry;
      await daemon.start('/config.yaml');

      vi.mocked(ctx.personaLoader.loadFromConfig).mockResolvedValue(
        ok([persona('alpha'), persona('beta')]) as any,
      );
      vi.mocked(loadConfig).mockReturnValue(ok(makeConfig() as any));

      const result = await daemon.reload('/config.yaml');

      expect(result.isOk()).toBe(true);
      // Same Map instance, repopulated.
      expect((ctx as any).a2aCardRegistry).toBe(registry);
      expect([...registry.keys()].sort()).toEqual(['alpha', 'beta']);
      expect(registry.get('alpha').url).toBe('/a2a/agents/alpha');
    });

    it('runs the A2A reaper at startup and clears its timer on stop', async () => {
      const ctx = setupSuccessfulStart();
      const reapStaleTasks = vi.fn().mockReturnValue(ok([]));
      (ctx as any).a2aTaskMapper = { reapStaleTasks, setAbortHook: vi.fn() };
      await daemon.start('/config.yaml');
      expect(reapStaleTasks).toHaveBeenCalledTimes(1);
      await daemon.stop();
    });

    it('starts the A2A completion notifier with the daemon and stops it on stop', async () => {
      const ctx = setupSuccessfulStart();
      (ctx as any).a2aTaskMapper = {
        reapStaleTasks: vi.fn().mockReturnValue(ok([])),
        setAbortHook: vi.fn(),
      };
      const findOwed = vi.fn().mockReturnValue(ok([]));
      (ctx as any).repos.a2aTask = { findOwedNotifications: findOwed };
      vi.useFakeTimers();
      try {
        await daemon.start('/config.yaml');
        vi.advanceTimersByTime(5_000);
        expect(findOwed).toHaveBeenCalledTimes(1);
        await daemon.stop();
        vi.advanceTimersByTime(30_000);
        expect(findOwed).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
