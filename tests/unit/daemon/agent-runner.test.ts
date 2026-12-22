/**
 * Unit tests for AgentRunner.
 *
 * The Agent SDK is dynamically imported, so we mock it via vi.mock().
 * A mock DaemonContext provides all required repositories and subsystems.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ok, err } from 'neverthrow';
import { ContextAssembler } from '../../../src/daemon/context-assembler.js';
import { buildChatPrompt } from '../../../src/providers/openai-compatible/agent-cli/wrapper-input.js';
import { HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS } from '../../../src/tools/tool-timeouts.js';

// ---------------------------------------------------------------------------
// Module-level mocks
// ---------------------------------------------------------------------------

const mockQuery = vi.fn();
const mockCreateSdkMcpServer = vi.fn((options: { name: string; tools?: unknown[] }) => ({
  type: 'sdk',
  name: options.name,
  instance: {
    connect: vi.fn(),
    tools: options.tools ?? [],
  },
}));
const mockSdkTool = vi.fn(
  (
    name: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: (args: Record<string, string>) => Promise<unknown>,
  ) => ({
    name,
    description,
    inputSchema,
    handler,
  }),
);

/**
 * Foreground runs use the SDK's streaming-input mode (steering), so the
 * prompt is an input stream whose first message is the prompt text. Tests
 * read `prompt` as that text; the stream itself is passed as `promptStream`.
 */
function normalizeQueryArgs(args: unknown[]): unknown[] {
  const first = args[0] as { prompt?: unknown } | undefined;
  if (!first || typeof first.prompt === 'string' || first.prompt === undefined) return args;
  const buffered = (first.prompt as { buffer?: Array<{ message?: { content?: unknown } }> }).buffer;
  const text = buffered?.[0]?.message?.content;
  return [{ ...first, prompt: typeof text === 'string' ? text : first.prompt, promptStream: first.prompt }, ...args.slice(1)];
}

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...normalizeQueryArgs(args)),
  createSdkMcpServer: (...args: unknown[]) => mockCreateSdkMcpServer(...args),
  tool: (...args: unknown[]) => mockSdkTool(...args),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { AgentRunner } from '../../../src/daemon/agent-runner.js';
import { RunRegistry } from '../../../src/daemon/run-registry.js';
import type { DaemonContext } from '../../../src/daemon/daemon-context.js';
import { type QueueItem, QueueItemStatus } from '../../../src/queue/queue-types.js';
import { QueueDeferral } from '../../../src/queue/queue-processor.js';
import { ProviderRegistry } from '../../../src/providers/provider-registry.js';
import { DbError } from '../../../src/core/errors/index.js';
import { ClaudeCodeProvider } from '../../../src/providers/claude-code-provider.js';
import type {
  ObservationHandle,
  StartedObservationHandle,
} from '../../../src/observability/langfuse/observability-types.js';
import {
  createSharedVoiceThreadMetadata,
  createVoiceThreadExternalId,
  type VoiceBackendRequest,
} from '../../../src/voice/voice-types.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeQueueItem(overrides: Record<string, unknown> = {}): QueueItem {
  return {
    id: 'qi-001',
    threadId: 'thread-001',
    type: 'message',
    status: QueueItemStatus.Claimed,
    attempts: 0,
    maxAttempts: 3,
    payload: { personaId: 'persona-001', content: 'Hello agent' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as QueueItem;
}

function makeA2ATaskRepoMock(
  overrides: Record<string, unknown> = {},
  state: string = 'submitted',
): Record<string, any> {
  return {
    findById: vi.fn().mockReturnValue(ok({ id: 'a2a-task', state, target_persona: 'TestBot' })),
    tryAdmit: vi.fn().mockReturnValue(ok('admitted')),
    markWorking: vi.fn().mockReturnValue(ok(true)),
    markCompleted: vi.fn().mockReturnValue(ok(true)),
    markFailed: vi.fn().mockReturnValue(ok(true)),
    ...overrides,
  };
}

const GENERATION_TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

function makeObservationHandle(traceparent: string | null): ObservationHandle {
  return {
    update: vi.fn(),
    getTraceparent: vi.fn().mockReturnValue(traceparent),
  };
}

function makeStartedObservationHandle(traceparent: string | null): StartedObservationHandle {
  return {
    update: vi.fn(),
    getTraceparent: vi.fn().mockReturnValue(traceparent),
    end: vi.fn(),
  };
}

function makeContextManagement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    triggerMetric: 'cache_read_input_tokens',
    thresholdRatio: 0.4,
    recentMessageCount: 10,
    summarizer: 'session-summarizer',
    ...overrides,
  };
}

function makeAgentRunnerProviderConfig(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    enabled: true,
    command: 'claude',
    contextWindowTokens: 200000,
    contextManagement: makeContextManagement(),
    ...overrides,
  };
}

function makeMockContext(): DaemonContext {
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };

  return {
    db: {} as any,
    config: {
      a2a: { maxConcurrentPerTarget: 1 },
      agentRunner: {
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': makeAgentRunnerProviderConfig(),
        },
      },
    } as any,
    configPath: '',
    dataDir: '/tmp/test-data',
    repos: {
      queue: {} as any,
      thread: {
        findById: vi.fn().mockReturnValue(
          ok({
            id: 'thread-001',
            channel_id: 'chan-001',
            external_id: 'ext-001',
          }),
        ),
        findByExternalId: vi.fn().mockReturnValue(ok(null)),
      } as any,
      channel: {
        findById: vi.fn().mockReturnValue(
          ok({
            id: 'chan-001',
            name: 'test-channel',
            type: 'terminal',
          }),
        ),
      } as any,
      persona: {
        findById: vi.fn().mockReturnValue(
          ok({
            id: 'persona-001',
            name: 'TestBot',
          }),
        ),
      } as any,
      schedule: {} as any,
      audit: {} as any,
      message: {
        insert: vi.fn().mockReturnValue(ok({})),
        findCrossThreadOutbound: vi.fn().mockReturnValue(ok({ total: 0, messages: [] })),
      } as any,
      run: {
        insert: vi.fn().mockReturnValue(ok({})),
        findCompletedRunWatermark: vi.fn().mockReturnValue(ok(null)),
        updateStatus: vi.fn().mockReturnValue(ok({})),
        updateSessionId: vi.fn().mockReturnValue(ok({})),
        updateTokens: vi.fn().mockReturnValue(ok({})),
        getLatestSessionId: vi.fn().mockReturnValue(ok(null)),
        getLatestProviderName: vi.fn().mockReturnValue(ok(null)),
      } as any,
      binding: {
        findByChannelAndThread: vi.fn().mockReturnValue(ok(null)),
        findDefaultForChannel: vi.fn().mockReturnValue(ok(null)),
      } as any,
      memory: {} as any,
    },
    channelRegistry: {
      get: vi.fn().mockReturnValue({
        send: vi.fn().mockResolvedValue(ok(undefined)),
        sendTyping: vi.fn().mockResolvedValue(undefined),
      }),
      listAll: vi.fn().mockReturnValue([{ name: 'test-channel' }, { name: 'other-channel' }]),
    } as any,
    queueManager: {} as any,
    scheduler: {} as any,
    personaLoader: {
      getByName: vi.fn().mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        }),
      ),
    } as any,
    sessionTracker: {
      getSessionId: vi.fn().mockReturnValue(undefined),
      setSessionId: vi.fn(),
      clearSession: vi.fn(),
      wasRotated: vi.fn().mockReturnValue(false),
      rotateSession: vi.fn(),
    } as any,
    contextRoller: null,
    contextAssembler: {
      assemble: vi.fn().mockReturnValue({
        text: '',
        summaryFound: false,
        recentMessageCount: 0,
        charCount: 0,
      }),
    } as any,
    threadWorkspace: {
      ensureDirectories: vi.fn().mockReturnValue(ok('/tmp/test-data/workspaces/thread-001')),
    } as any,
    auditLogger: {} as any,
    skillResolver: {
      mergePromptFragments: vi.fn().mockReturnValue(''),
    } as any,
    loadedSkills: [],
    toolInstructions: new Map(),
    messagePipeline: {} as any,
    observability: {
      observe: vi.fn(async (input, fn) => {
        const traceparent = input.type === 'generation' ? GENERATION_TRACEPARENT : null;
        return await fn(makeObservationHandle(traceparent));
      }),
      start: vi.fn(() => makeStartedObservationHandle(null)),
      startWithTraceparent: vi.fn(() => makeStartedObservationHandle(null)),
      observeWithTraceparent: vi.fn(
        async (_traceparent, _input, fn) => await fn(makeObservationHandle(null)),
      ),
      shutdown: vi.fn().mockResolvedValue(undefined),
    } as any,
    hostToolsBridge: {
      path: '/tmp/test-data/host-tools.sock',
      registerRunAuthentication: vi.fn(),
      unregisterRunAuthentication: vi.fn(),
    } as any,
    providerRegistry: new ProviderRegistry(
      {
        'claude-code': makeAgentRunnerProviderConfig(),
      },
      {
        'claude-code': (config) => new ClaudeCodeProvider(config),
      },
    ),
    backgroundAgentManager: null,
    logger: mockLogger as any,
  };
}

/**
 * Creates an async generator that mimics the Agent SDK query() output.
 * Yields an assistant message with text, then a result message with metadata.
 */
async function* makeAgentStream(overrides: Record<string, unknown> = {}) {
  yield {
    type: 'assistant',
    message: {
      content: [{ text: 'Hello from the agent!' }],
    },
  };
  yield {
    type: 'result',
    subtype: 'success',
    result: 'Hello from the agent!',
    session_id: 'session-abc-123',
    total_cost_usd: 0.005,
    usage: { input_tokens: 100, output_tokens: 50 },
    is_error: false,
    ...overrides,
  };
}

async function* makeProviderStream(overrides: Record<string, unknown> = {}) {
  yield {
    type: 'text' as const,
    content: 'Hello from the agent!',
  };
  yield {
    type: 'result' as const,
    result: {
      output: 'Hello from the agent!',
      sessionId: 'session-abc-123',
      usage: { inputTokens: 100, outputTokens: 50 },
      isError: false,
      ...overrides,
    },
  };
}

function makeVoiceBackendRequest(
  id = 'voice-delegation-1',
  providerName = 'claude-code',
  modelName = 'claude-sonnet-4-20250514',
): VoiceBackendRequest {
  return {
    sessionId: 'voice-session-1',
    delegationId: id,
    providerDelegationId: `provider-${id}`,
    threadId: 'thread-001',
    personaId: 'persona-001',
    context: {
      version: 4,
      digest: 'context-digest-4',
      capturedAt: 100,
      text: 'Current voice request: report service health.',
      fragments: [],
      truncated: false,
    },
    policy: {
      generation: 9,
      ownerId: 'owner-1',
      personaId: 'persona-001',
      providerName,
      modelName,
      voiceName: 'marin',
      capabilityNames: ['channel.send:*', 'memory.access', 'schedule.manage'],
      allowedToolNames: [
        'channel_send',
        'channel_list',
        'channel_broadcast',
        'memory_access',
        'schedule_manage',
      ],
      allowedMcpServerNames: [],
      nativeToolNames: [],
      requireApproval: false,
      loginRevision: 3,
      capturedAt: 100,
    },
    requestedAt: 100,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AgentRunner', () => {
  let ctx: DaemonContext;
  let runner: AgentRunner;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    ctx = makeMockContext();
    runner = new AgentRunner(ctx);
    vi.clearAllMocks();

    // Re-apply default mocks cleared by vi.clearAllMocks()
    ctx = makeMockContext();
    runner = new AgentRunner(ctx);
    mockQuery.mockReset();
    mockQuery.mockReturnValue(makeAgentStream());
    mockCreateSdkMcpServer.mockClear();
    mockSdkTool.mockClear();
  });

  // -------------------------------------------------------------------------
  // Validation errors (early returns before agent query)
  // -------------------------------------------------------------------------

  describe('validation errors', () => {
    it('returns error when payload.personaId is missing', async () => {
      const item = makeQueueItem({ payload: { content: 'hello' } });

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('missing payload.personaId');
    });

    it('returns error when persona not found in DB', async () => {
      vi.mocked(ctx.repos.persona.findById).mockReturnValue(ok(null));
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('persona not found');
    });

    it('returns error when loaded persona not found via personaLoader', async () => {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(ok(undefined as any));
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('loaded persona not found');
    });

    it('returns error when run insert fails', async () => {
      vi.mocked(ctx.repos.run.insert).mockReturnValue(err(new Error('DB write failed') as any));
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('failed to create run record');
    });

    it('returns error when workspace setup fails and marks run as failed', async () => {
      vi.mocked(ctx.threadWorkspace.ensureDirectories).mockReturnValue(
        err(new Error('cannot create workspace directory') as any),
      );
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('cannot create workspace directory');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: 'cannot create workspace directory' }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Successful end-to-end query
  // -------------------------------------------------------------------------

  describe('successful run', () => {
    it('runs agent query end-to-end and returns Ok', async () => {
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      expect(mockQuery).toHaveBeenCalledOnce();
    });

    it('disables provider-native tools by default when the persona does not set nativeTools', async () => {
      await runner.run(makeQueueItem());

      const options = mockQuery.mock.calls[0]![0].options as Record<string, unknown>;
      expect(options.tools).toEqual(['WebSearch', 'WebFetch']);
    });

    it('keeps provider-native tools when the persona sets nativeTools: true', async () => {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
            nativeTools: true,
          },
          systemPromptContent: 'You are a trusted assistant.',
          resolvedCapabilities: { allow: ['memory.access'], requireApproval: [] },
        } as any),
      );

      await runner.run(makeQueueItem());

      const options = mockQuery.mock.calls[0]![0].options as Record<string, unknown>;
      expect(options).not.toHaveProperty('tools');
    });

    it('disables provider-native shell/filesystem tools when persona.nativeTools is false', async () => {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
            nativeTools: false,
          },
          systemPromptContent: 'You are a public bot.',
          resolvedCapabilities: { allow: ['memory.access'], requireApproval: [] },
        } as any),
      );

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      const options = mockQuery.mock.calls[0]![0].options as Record<string, unknown>;
      expect(options.tools).toEqual(['WebSearch', 'WebFetch']);
    });

    describe('nativeTools across A2A delegation', () => {
      const a2aItem = (): QueueItem =>
        makeQueueItem({
          type: 'collaboration',
          payload: { personaId: 'persona-001', kind: 'a2a_task', taskId: 'task-b', content: 'Delegated work' },
        });

      function withPersonas(restricted: string[]): void {
        const base = vi.mocked(ctx.personaLoader.getByName).getMockImplementation();
        vi.mocked(ctx.personaLoader.getByName).mockImplementation((name: string) => {
          const loaded = base ? base(name) : ok(undefined);
          if (loaded.isErr() || !loaded.value) return loaded;
          return ok({
            ...loaded.value,
            config: { ...loaded.value.config, nativeTools: !restricted.includes(name) },
          } as any);
        });
      }

      function withChain(rows: Record<string, { source_persona: string; parent_task_id: string | null }>): void {
        (ctx.repos as any).a2aTask = makeA2ATaskRepoMock({
          findById: vi.fn((id: string) =>
            ok(rows[id] ? { id, state: 'submitted', target_persona: 'TestBot', ...rows[id] } : null),
          ),
        });
      }

      it('disables native tools when the delegating persona opted out', async () => {
        vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
          ok({
            config: { model: 'claude-sonnet-4-20250514', skills: [], capabilities: { allow: [] } },
            systemPromptContent: 'Target.',
            resolvedCapabilities: { allow: [], requireApproval: [] },
          } as any),
        );
        withPersonas(['public-bot']);
        withChain({ 'task-b': { source_persona: 'public-bot', parent_task_id: null } });

        expect((await runner.run(a2aItem())).isOk()).toBe(true);

        const options = mockQuery.mock.calls[0]![0].options as Record<string, unknown>;
        expect(options.tools).toEqual(['WebSearch', 'WebFetch']);
      });

      it('disables native tools when an opted-out persona is further up the chain', async () => {
        withPersonas(['public-bot']);
        withChain({
          'task-b': { source_persona: 'middle', parent_task_id: 'task-a' },
          'task-a': { source_persona: 'public-bot', parent_task_id: null },
        });

        await runner.run(a2aItem());

        const options = mockQuery.mock.calls[0]![0].options as Record<string, unknown>;
        expect(options.tools).toEqual(['WebSearch', 'WebFetch']);
      });

      it('keeps native tools when every delegating persona allows them', async () => {
        withPersonas([]);
        withChain({ 'task-b': { source_persona: 'assistant', parent_task_id: null } });

        await runner.run(a2aItem());

        const options = mockQuery.mock.calls[0]![0].options as Record<string, unknown>;
        expect(options).not.toHaveProperty('tools');
      });
    });

    it('stores session ID when result includes one', async () => {
      const item = makeQueueItem();

      await runner.run(item);

      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'session-abc-123',
        'claude-code',
        'claude-sonnet-4-20250514',
      );
      expect(ctx.repos.run.updateSessionId).toHaveBeenCalledWith(
        expect.any(String),
        'session-abc-123',
      );
    });

    it('uses persona reasoningEffort in provider input, run metadata, and session keys', async () => {
      const sdkRun = vi.fn().mockReturnValue(makeProviderStream());
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gpt-5.4',
            provider: 'codex-cli',
            reasoningEffort: 'high',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Codex test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      ctx.config.agentRunner.defaultProvider = 'codex-cli';
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'codex-cli'
            ? {
                type: 'codex-cli',
                provider: {
                  name: 'codex-cli',
                  skillLoaderTransport: 'stdio',
                  createExecutionStrategy: () => ({
                    type: 'sdk' as const,
                    supportsSessionResumption: true as const,
                    run: sdkRun,
                  }),
                  prepareBackgroundInvocation: vi.fn(),
                  parseBackgroundResult: vi.fn(),
                  estimateContextUsage: vi.fn().mockReturnValue({
                    inputTokens: 100,
                    metrics: { input_tokens: 100 },
                  }),
                },
                config: makeAgentRunnerProviderConfig({
                  command: 'codex',
                  contextWindowTokens: 400_000,
                }),
              }
            : undefined,
        ),
        getDefault: vi.fn().mockImplementation(() => ({
          type: 'codex-cli',
          provider: {
            name: 'codex-cli',
            skillLoaderTransport: 'stdio',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: sdkRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 100,
              metrics: { input_tokens: 100 },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'codex',
            contextWindowTokens: 400_000,
          }),
        })),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(sdkRun).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gpt-5.4',
          reasoningEffort: 'high',
        }),
      );
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_name: 'codex-cli',
          model_name: 'gpt-5.4',
          reasoning_effort: 'high',
        }),
      );
      expect(ctx.sessionTracker.getSessionId).toHaveBeenCalledWith(
        'thread-001',
        'codex-cli',
        'gpt-5.4',
        'high',
      );
      expect(ctx.repos.run.getLatestSessionId).toHaveBeenCalledWith(
        'thread-001',
        'codex-cli',
        expect.objectContaining({
          modelName: 'gpt-5.4',
          reasoningEffort: 'high',
        }),
      );
      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'session-abc-123',
        'codex-cli',
        'gpt-5.4',
        'high',
      );
    });

    it('sends typing indicators when connector supports it', async () => {
      const item = makeQueueItem();
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(item);

      expect(connector.sendTyping).toHaveBeenCalledWith('ext-001');
    });

    it('records outbound message after successful query', async () => {
      const item = makeQueueItem();

      await runner.run(item);

      expect(ctx.repos.message.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          thread_id: 'thread-001',
          direction: 'outbound',
          content: JSON.stringify({ body: 'Hello from the agent!' }),
        }),
      );
    });

    it('updates run to completed on success', async () => {
      const item = makeQueueItem();

      await runner.run(item);

      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'completed',
        expect.objectContaining({ ended_at: expect.any(Number) }),
      );
    });

    it('creates root, retriever, and generation observations for a fresh session', async () => {
      await runner.run(makeQueueItem());

      expect(ctx.observability.observe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agent',
          name: 'foreground-run',
          trace: expect.objectContaining({
            sessionId: 'thread-001',
            metadata: expect.objectContaining({
              threadId: 'thread-001',
              provider: 'claude-code',
            }),
          }),
        }),
        expect.any(Function),
      );
      expect(ctx.observability.observe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'retriever',
          name: 'previous-context',
        }),
        expect.any(Function),
      );
      expect(ctx.observability.observe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'generation',
          name: 'provider-attempt',
          model: 'claude-sonnet-4-20250514',
        }),
        expect.any(Function),
      );
    });

    it('includes tags with persona, itemType, and provider in the root trace', async () => {
      await runner.run(makeQueueItem({ type: 'schedule' }));

      expect(ctx.observability.observe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agent',
          name: 'foreground-run',
          trace: expect.objectContaining({
            tags: expect.arrayContaining([
              'persona:TestBot',
              'itemType:schedule',
              'provider:claude-code',
            ]),
          }),
        }),
        expect.any(Function),
      );
    });

    it('includes trace.input at the root observation level', async () => {
      const item = makeQueueItem({ payload: { personaId: 'persona-001', content: 'Hello world' } });

      await runner.run(item);

      expect(ctx.observability.observe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agent',
          name: 'foreground-run',
          trace: expect.objectContaining({
            input: expect.objectContaining({ content: 'Hello world' }),
          }),
        }),
        expect.any(Function),
      );
    });

    it('includes userId from langfuse config owner in the root trace', async () => {
      ctx.config = {
        ...ctx.config,
        langfuse: { owner: 'ivo' } as any,
      } as any;
      runner = new AgentRunner(ctx);

      await runner.run(makeQueueItem());

      expect(ctx.observability.observe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agent',
          name: 'foreground-run',
          trace: expect.objectContaining({
            userId: 'ivo',
          }),
        }),
        expect.any(Function),
      );
    });

    it('keeps queued completion runs on persisted voice threads content-free in telemetry while preserving session continuity', async () => {
      const sentinel = 'VOICE_QUEUED_COMPLETION_SENTINEL';
      const voiceMetadata = createSharedVoiceThreadMetadata('owner-1', 'persona-001');
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('voice-resumed-session');
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: createVoiceThreadExternalId('owner-1', 'persona-001'),
          metadata: JSON.stringify(voiceMetadata),
        } as any),
      );
      vi.mocked(ctx.repos.channel.findById).mockReturnValue(
        ok({ id: 'chan-001', name: 'test-channel', type: 'voice' } as any),
      );
      mockQuery.mockReturnValue(
        (async function* queuedVoiceCompletion() {
          yield {
            type: 'assistant',
            message: { content: [{ text: sentinel }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            result: sentinel,
            session_id: 'voice-queued-provider-session',
            total_cost_usd: 0.001,
            usage: { input_tokens: 12, output_tokens: 8 },
            is_error: false,
          };
        })(),
      );

      const result = await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: sentinel } }),
      );

      expect(result.isOk()).toBe(true);
      expect(mockQuery).toHaveBeenCalledOnce();
      expect(ctx.sessionTracker.getSessionId).toHaveBeenCalledWith(
        'thread-001',
        'claude-code',
        'claude-sonnet-4-20250514',
      );
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: 'voice-resumed-session' }),
      );
      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'voice-queued-provider-session',
        'claude-code',
        'claude-sonnet-4-20250514',
      );
      expect(ctx.repos.run.updateSessionId).toHaveBeenCalledWith(
        expect.any(String),
        'voice-queued-provider-session',
      );
      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenCalledWith(
        expect.objectContaining({
          voiceObservation: expect.objectContaining({ kind: 'voice', redacted: true }),
        }),
      );
      expect(
        ctx.observability.observe.mock.calls.map(([input]) => JSON.stringify(input)).join('\n'),
      ).not.toContain(sentinel);
      expect(ctx.logger.info.mock.calls.flat()).not.toContain(sentinel);
      expect(ctx.channelRegistry.get('test-channel')?.send).toHaveBeenCalledWith(
        voiceMetadata.externalId,
        {
          body: sentinel,
        },
      );
      expect(ctx.repos.message.insert).toHaveBeenCalledWith(
        expect.objectContaining({ content: JSON.stringify({ body: sentinel }) }),
      );
    });

    it('preserves known nonvoice execution and telemetry', async () => {
      const sentinel = 'KNOWN_NONVOICE_SENTINEL';
      mockQuery.mockReturnValue(
        (async function* knownNonvoiceCompletion() {
          yield {
            type: 'assistant',
            message: { content: [{ text: sentinel }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            result: sentinel,
            session_id: 'known-nonvoice-session',
            total_cost_usd: 0.001,
            usage: { input_tokens: 12, output_tokens: 8 },
            is_error: false,
          };
        })(),
      );

      const result = await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: sentinel } }),
      );

      expect(result.isOk()).toBe(true);
      expect(JSON.stringify(ctx.observability.observe.mock.calls)).toContain(sentinel);
      const authInput = ctx.hostToolsBridge.registerRunAuthentication.mock.calls[0]?.[0] as
        | { voiceObservation?: unknown }
        | undefined;
      expect(authInput?.voiceObservation).toBeUndefined();
    });

    it.each([
      'thread repository error',
      'missing thread',
      'channel repository error',
      'missing channel',
    ])('fails closed for %s without changing queued execution', async (lookupCase) => {
      const sentinel = `UNKNOWN_PRIVACY_${lookupCase.replaceAll(' ', '_').toUpperCase()}`;
      const voiceThread = {
        id: 'thread-001',
        channel_id: 'chan-001',
        external_id: 'voice-external-id',
      };
      const voiceChannel = { id: 'chan-001', name: 'test-channel', type: 'voice' };

      vi.mocked(ctx.repos.thread.findById).mockReturnValue(ok(voiceThread as any));
      vi.mocked(ctx.repos.channel.findById).mockReturnValue(ok(voiceChannel as any));
      if (lookupCase === 'thread repository error') {
        vi.mocked(ctx.repos.thread.findById).mockReturnValueOnce(
          err(new Error('thread lookup unavailable') as any),
        );
      } else if (lookupCase === 'missing thread') {
        vi.mocked(ctx.repos.thread.findById).mockReturnValueOnce(ok(null) as any);
      } else if (lookupCase === 'channel repository error') {
        vi.mocked(ctx.repos.channel.findById).mockReturnValueOnce(
          err(new Error('channel lookup unavailable') as any),
        );
      } else {
        vi.mocked(ctx.repos.channel.findById).mockReturnValueOnce(ok(null) as any);
      }
      mockQuery.mockReturnValue(
        (async function* unknownPrivacyCompletion() {
          yield {
            type: 'assistant',
            message: { content: [{ text: sentinel }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            result: sentinel,
            session_id: 'unknown-privacy-session',
            total_cost_usd: 0.001,
            usage: { input_tokens: 12, output_tokens: 8 },
            is_error: false,
          };
        })(),
      );

      const result = await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: sentinel } }),
      );

      expect(result.isOk()).toBe(true);
      expect(mockQuery).toHaveBeenCalledOnce();
      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenCalledWith(
        expect.objectContaining({
          voiceObservation: expect.objectContaining({ kind: 'voice', redacted: true }),
        }),
      );
      expect(ctx.channelRegistry.get('test-channel')?.send).toHaveBeenCalledWith(
        'voice-external-id',
        { body: sentinel },
      );
      expect(ctx.repos.message.insert).toHaveBeenCalledWith(
        expect.objectContaining({ content: JSON.stringify({ body: sentinel }) }),
      );
      expect(JSON.stringify(ctx.observability.observe.mock.calls)).not.toContain(sentinel);
      expect(
        JSON.stringify([
          ...ctx.logger.info.mock.calls,
          ...ctx.logger.warn.mock.calls,
          ...ctx.logger.error.mock.calls,
          ...ctx.logger.debug.mock.calls,
        ]),
      ).not.toContain(sentinel);
    });

    it('keeps context rotation enabled for queued voice-channel messages', async () => {
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'voice-external-id',
        } as any),
      );
      vi.mocked(ctx.repos.channel.findById).mockReturnValue(
        ok({ id: 'chan-001', name: 'test-channel', type: 'voice' } as any),
      );
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue({ rotated: false, hasOpenThreads: false }),
      } as any;
      mockQuery.mockReturnValue(
        makeAgentStream({
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 80_000,
          },
        }),
      );

      const result = await runner.run(
        makeQueueItem({
          payload: { personaId: 'persona-001', content: 'VOICE_ROTATION_SENTINEL' },
        }),
      );

      expect(result.isOk()).toBe(true);
      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        expect.objectContaining({ rawMetric: 80_000 }),
        0.4,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'voice' }),
      );
      expect(JSON.stringify(ctx.observability.observe.mock.calls)).not.toContain(
        'VOICE_ROTATION_SENTINEL',
      );
    });

    it('reports usageDetails with snake_case keys for LangFuse pricing lookup', async () => {
      mockQuery.mockReturnValue(
        makeAgentStream({
          usage: {
            input_tokens: 200,
            output_tokens: 75,
            cache_read_input_tokens: 1_000,
            cache_creation_input_tokens: 500,
          },
        }),
      );

      let generationHandle: ReturnType<typeof makeObservationHandle> | undefined;
      ctx.observability.observe = vi.fn(
        async (
          input: { type: string },
          fn: (h: ReturnType<typeof makeObservationHandle>) => Promise<unknown>,
        ) => {
          const traceparent = input.type === 'generation' ? GENERATION_TRACEPARENT : null;
          const handle = makeObservationHandle(traceparent);
          if (input.type === 'generation') generationHandle = handle;
          return await fn(handle);
        },
      );
      runner = new AgentRunner(ctx);

      await runner.run(makeQueueItem());

      expect(generationHandle?.update).toHaveBeenCalledWith(
        expect.objectContaining({
          usageDetails: expect.objectContaining({
            input_tokens: 200,
            output_tokens: 75,
            cache_read_input_tokens: 1_000,
            cache_creation_input_tokens: 500,
          }),
        }),
      );
    });

    it('replays everything since the last rotation when rotation is enabled', async () => {
      await runner.run(makeQueueItem());

      expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith(
        'thread-001',
        200,
        expect.any(Object),
      );
    });

    it('passes the configured cache-read trigger metric into the roller', async () => {
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      mockQuery.mockReturnValue(
        makeAgentStream({
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 80_000,
            cache_creation_input_tokens: 2_000,
          },
        }),
      );

      await runner.run(makeQueueItem());

      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 0.4,
          inputTokens: 100,
          rawMetric: 80_000,
          rawMetricName: 'cache_read_input_tokens',
        },
        0.4,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('passes the configured cache-total trigger metric into the roller', async () => {
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      mockQuery.mockReturnValue(
        makeAgentStream({
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 9_240,
            cache_creation_input_tokens: 109_113,
          },
        }),
      );
      ctx.providerRegistry = new ProviderRegistry(
        {
          'claude-code': makeAgentRunnerProviderConfig({
            contextWindowTokens: 300_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'cache_total_input_tokens',
              thresholdRatio: 0.39,
            }),
          }) as any,
        },
        {
          'claude-code': (config) => new ClaudeCodeProvider(config),
        },
      ) as any;
      runner = new AgentRunner(ctx);

      await runner.run(makeQueueItem());

      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 118_353 / 300_000,
          inputTokens: 100,
          rawMetric: 118_353,
          rawMetricName: 'cache_total_input_tokens',
        },
        0.39,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('gates codex-cli rotation on cumulative usage when resuming a session (not lastStepUsage)', async () => {
      // Reproduces the production bloat: a resumed codex session has a
      // large cumulative total_token_usage (the session log size on the
      // provider's side) but a small last_token_usage (just this turn,
      // the rest were cache hits). The roller must gate on the cumulative
      // value or it will never fire and the session grows unbounded.
      const sdkRun = vi.fn().mockReturnValue(
        makeProviderStream({
          usage: { inputTokens: 600_000, outputTokens: 90 },
          lastStepUsage: { inputTokens: 50_000, outputTokens: 20 },
        }),
      );
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gpt-5.4',
            provider: 'codex-cli',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Codex test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('resumed-codex-session');
      ctx.config.agentRunner.defaultProvider = 'codex-cli';
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'codex-cli'
            ? {
                type: 'codex-cli',
                provider: {
                  name: 'codex-cli',
                  skillLoaderTransport: 'stdio',
                  createExecutionStrategy: () => ({
                    type: 'sdk' as const,
                    supportsSessionResumption: true as const,
                    run: sdkRun,
                  }),
                  prepareBackgroundInvocation: vi.fn(),
                  parseBackgroundResult: vi.fn(),
                  // Mirror the real CodexCliProvider.estimateContextUsage:
                  // pass inputTokens through as the input_tokens metric.
                  estimateContextUsage: (u: { inputTokens?: number }) => ({
                    inputTokens: u.inputTokens ?? 0,
                    metrics: { input_tokens: u.inputTokens ?? 0 },
                  }),
                },
                config: makeAgentRunnerProviderConfig({
                  command: 'codex',
                  contextWindowTokens: 1_000_000,
                  contextManagement: makeContextManagement({
                    triggerMetric: 'input_tokens',
                    thresholdRatio: 0.5,
                  }),
                }),
              }
            : undefined,
        ),
        getDefault: vi.fn().mockImplementation(() => ({
          type: 'codex-cli',
          provider: {
            name: 'codex-cli',
            skillLoaderTransport: 'stdio',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: sdkRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: (u: { inputTokens?: number }) => ({
              inputTokens: u.inputTokens ?? 0,
              metrics: { input_tokens: u.inputTokens ?? 0 },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'codex',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.5,
            }),
          }),
        })),
      } as any;
      runner = new AgentRunner(ctx);

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      // The canonical host-tools server handed to the provider carries the
      // long MCP client timeout (Mastra would otherwise cut tools at 60 s).
      const providerInput = sdkRun.mock.calls[0]![0] as {
        mcpServers: Record<string, { timeoutMs?: number }>;
      };
      expect(providerInput.mcpServers.__talond_host_tools?.timeoutMs).toBe(1_865_000);
      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 600_000 / 1_000_000,
          inputTokens: 600_000,
          rawMetric: 600_000,
          rawMetricName: 'input_tokens',
        },
        0.5,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('gates codex-cli rotation on lastStepUsage when starting a fresh session (no resume)', async () => {
      // The non-resume path must preserve the original lastStepUsage ?? usage
      // behavior: a fresh codex run's cumulative usage across a multi-tool
      // loop can exceed the per-call context window without the session log
      // being that large, which would spuriously trigger rotation. Only
      // resumed sessions should gate on cumulative.
      const sdkRun = vi.fn().mockReturnValue(
        makeProviderStream({
          usage: { inputTokens: 600_000, outputTokens: 90 },
          lastStepUsage: { inputTokens: 50_000, outputTokens: 20 },
        }),
      );
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gpt-5.4',
            provider: 'codex-cli',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Codex test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      ctx.config.agentRunner.defaultProvider = 'codex-cli';
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'codex-cli'
            ? {
                type: 'codex-cli',
                provider: {
                  name: 'codex-cli',
                  skillLoaderTransport: 'stdio',
                  createExecutionStrategy: () => ({
                    type: 'sdk' as const,
                    supportsSessionResumption: true as const,
                    run: sdkRun,
                  }),
                  prepareBackgroundInvocation: vi.fn(),
                  parseBackgroundResult: vi.fn(),
                  estimateContextUsage: (u: { inputTokens?: number }) => ({
                    inputTokens: u.inputTokens ?? 0,
                    metrics: { input_tokens: u.inputTokens ?? 0 },
                  }),
                },
                config: makeAgentRunnerProviderConfig({
                  command: 'codex',
                  contextWindowTokens: 1_000_000,
                  contextManagement: makeContextManagement({
                    triggerMetric: 'input_tokens',
                    thresholdRatio: 0.5,
                  }),
                }),
              }
            : undefined,
        ),
        getDefault: vi.fn().mockImplementation(() => ({
          type: 'codex-cli',
          provider: {
            name: 'codex-cli',
            skillLoaderTransport: 'stdio',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: sdkRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: (u: { inputTokens?: number }) => ({
              inputTokens: u.inputTokens ?? 0,
              metrics: { input_tokens: u.inputTokens ?? 0 },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'codex',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.5,
            }),
          }),
        })),
      } as any;
      runner = new AgentRunner(ctx);

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      // Fresh session: lastStepUsage wins, NOT cumulative usage.
      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 50_000 / 1_000_000,
          inputTokens: 50_000,
          rawMetric: 50_000,
          rawMetricName: 'input_tokens',
        },
        0.5,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('gates openai-compatible (previous_response_id) rotation on lastStepUsage even when resuming', async () => {
      // openai-compatible with sessionMode=previous_response_id uses OpenAI's
      // Responses API which retrieves prior context SERVER-SIDE via
      // previous_response_id. The wrapper reports:
      //   - usage = cumulative across this run's agent loop (billing total)
      //   - lastStepUsage = final turn's per-step tokens (reflects the full
      //     conversation context because the API re-sends it on each call)
      // So lastStepUsage is the right rotation metric for openai-compatible
      // even when resuming — opposite of codex-cli where cumulative usage
      // is the session log size. This test guards against accidentally
      // widening the codex-cli fix to openai-compatible.
      const sdkRun = vi.fn().mockReturnValue(
        makeProviderStream({
          usage: { inputTokens: 600_000, outputTokens: 90 },
          lastStepUsage: { inputTokens: 50_000, outputTokens: 20 },
        }),
      );
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'qwen3-coder:30b',
            provider: 'openai-compatible',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are an OpenAI-compatible test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      // Resumed session — sessionTracker returns a previous_response_id.
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('resp-abc-123');
      ctx.config.agentRunner.defaultProvider = 'openai-compatible';
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'openai-compatible'
            ? {
                type: 'openai-compatible',
                provider: {
                  name: 'openai-compatible',
                  skillLoaderTransport: 'stdio',
                  createExecutionStrategy: () => ({
                    type: 'sdk' as const,
                    supportsSessionResumption: true as const,
                    requiresContinuationAfterContextRotation: true as const,
                    run: sdkRun,
                  }),
                  prepareBackgroundInvocation: vi.fn(),
                  parseBackgroundResult: vi.fn(),
                  estimateContextUsage: (u: { inputTokens?: number }) => ({
                    inputTokens: u.inputTokens ?? 0,
                    metrics: { input_tokens: u.inputTokens ?? 0 },
                  }),
                },
                config: makeAgentRunnerProviderConfig({
                  command: 'node',
                  contextWindowTokens: 256_000,
                  contextManagement: makeContextManagement({
                    triggerMetric: 'input_tokens',
                    thresholdRatio: 0.75,
                  }),
                }),
              }
            : undefined,
        ),
        getDefault: vi.fn().mockImplementation(() => ({
          type: 'openai-compatible',
          provider: {
            name: 'openai-compatible',
            skillLoaderTransport: 'stdio',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              requiresContinuationAfterContextRotation: true as const,
              run: sdkRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: (u: { inputTokens?: number }) => ({
              inputTokens: u.inputTokens ?? 0,
              metrics: { input_tokens: u.inputTokens ?? 0 },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'node',
            contextWindowTokens: 256_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.75,
            }),
          }),
        })),
      } as any;
      runner = new AgentRunner(ctx);

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      // openai-compatible: lastStepUsage wins even when resuming, because
      // the Responses API's per-step input_tokens already includes the
      // full conversation context (server-side retrieval). Cumulative
      // usage would inflate the metric by summing across tool calls.
      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 50_000 / 256_000,
          inputTokens: 50_000,
          rawMetric: 50_000,
          rawMetricName: 'input_tokens',
        },
        0.75,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('runs Gemini through the existing CLI branch without sending a waiting message', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Gemini result',
        sessionId: undefined,
        usage: {
          inputTokens: 500_000,
          outputTokens: 120,
        },
        isError: false,
      });
      const connector = ctx.channelRegistry.get('test-channel')!;
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gemini-2.5-pro',
            provider: 'gemini-cli',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Gemini test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      ctx.config.agentRunner.defaultProvider = 'gemini-cli';
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'gemini-cli'
            ? {
                type: 'gemini-cli',
                provider: {
                  name: 'gemini-cli',
                  createExecutionStrategy: () => ({
                    type: 'cli' as const,
                    supportsSessionResumption: false as const,
                    run: cliRun,
                  }),
                  prepareBackgroundInvocation: vi.fn(),
                  parseBackgroundResult: vi.fn(),
                  estimateContextUsage: vi.fn().mockReturnValue({
                    inputTokens: 500_000,
                    metrics: {
                      input_tokens: 500_000,
                    },
                  }),
                },
                config: makeAgentRunnerProviderConfig({
                  command: 'gemini',
                  contextWindowTokens: 1_000_000,
                  contextManagement: makeContextManagement({
                    triggerMetric: 'input_tokens',
                    thresholdRatio: 0.8,
                  }),
                }),
              }
            : undefined,
        ),
        getDefault: vi.fn().mockImplementation(() => ({
          type: 'gemini-cli',
          provider: {
            name: 'gemini-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: false as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 500_000,
              metrics: {
                input_tokens: 500_000,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'gemini',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        })),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(cliRun).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gemini-2.5-pro',
        }),
      );
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_name: 'gemini-cli',
          session_id: null,
        }),
      );
      expect(ctx.sessionTracker.setSessionId).not.toHaveBeenCalled();
      expect(ctx.repos.run.updateSessionId).not.toHaveBeenCalled();
      expect(connector.send).toHaveBeenNthCalledWith(1, 'ext-001', {
        body: 'Gemini result',
      });
      expect(ctx.repos.message.insert).toHaveBeenCalledTimes(1);
      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 0.5,
          inputTokens: 500_000,
          rawMetric: 500_000,
          rawMetricName: 'input_tokens',
        },
        0.8,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('skips context rotation when provider context management is disabled', async () => {
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      ctx.providerRegistry = new ProviderRegistry(
        {
          'claude-code': makeAgentRunnerProviderConfig({
            contextManagement: {
              enabled: false,
            },
          }) as any,
        },
        {
          'claude-code': (config) => new ClaudeCodeProvider(config),
        },
      ) as any;
      runner = new AgentRunner(ctx);

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.contextRoller.checkAndRotate).not.toHaveBeenCalled();
    });

    it('runs openai-compatible through the existing CLI branch without session resumption', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'OpenAI-compatible result',
        sessionId: undefined,
        usage: {
          inputTokens: 210_000,
          outputTokens: 90,
        },
        isError: false,
      });
      const connector = ctx.channelRegistry.get('test-channel')!;
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'qwen3-coder:30b',
            provider: 'openai-compatible',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are an OpenAI-compatible test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      ctx.config.agentRunner.defaultProvider = 'openai-compatible';
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'openai-compatible'
            ? {
                type: 'openai-compatible',
                provider: {
                  name: 'openai-compatible',
                  createExecutionStrategy: () => ({
                    type: 'cli' as const,
                    supportsSessionResumption: false as const,
                    run: cliRun,
                  }),
                  prepareBackgroundInvocation: vi.fn(),
                  parseBackgroundResult: vi.fn(),
                  estimateContextUsage: vi.fn().mockReturnValue({
                    inputTokens: 210_000,
                    metrics: {
                      input_tokens: 210_000,
                    },
                  }),
                },
                config: makeAgentRunnerProviderConfig({
                  command: 'node',
                  contextWindowTokens: 256_000,
                  contextManagement: makeContextManagement({
                    triggerMetric: 'input_tokens',
                    thresholdRatio: 0.75,
                  }),
                }),
              }
            : undefined,
        ),
        getDefault: vi.fn().mockImplementation(() => ({
          type: 'openai-compatible',
          provider: {
            name: 'openai-compatible',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: false as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 210_000,
              metrics: {
                input_tokens: 210_000,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'node',
            contextWindowTokens: 256_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.75,
            }),
          }),
        })),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.sessionTracker.getSessionId).not.toHaveBeenCalled();
      expect(cliRun).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'qwen3-coder:30b',
        }),
      );
      const sendCalls = vi.mocked(connector.send).mock.calls;
      const thinkingCalls = sendCalls.filter(
        ([, body]) => (body as { body: string }).body === 'Thinking...',
      );
      expect(thinkingCalls).toHaveLength(0);
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]).toEqual(['ext-001', { body: 'OpenAI-compatible result' }]);
      expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        {
          ratio: 210_000 / 256_000,
          inputTokens: 210_000,
          rawMetric: 210_000,
          rawMetricName: 'input_tokens',
        },
        0.75,
        'session-summarizer',
        undefined,
        expect.objectContaining({ privacy: 'nonvoice' }),
      );
    });

    it('auto-enqueues continuation after rotation for resumable providers that opt in', async () => {
      const sdkRun = vi.fn().mockReturnValue(
        makeProviderStream({
          usage: { inputTokens: 210_000, outputTokens: 90 },
        }),
      );
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'qwen3.5-9b-optiq-4bit',
            provider: 'openai-compatible',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are an OpenAI-compatible test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      ctx.queueManager = {
        enqueue: vi.fn().mockReturnValue(ok({})),
      } as any;
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue({
          rotated: true,
          hasOpenThreads: true,
        }),
      } as any;
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'openai-compatible',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              requiresContinuationAfterContextRotation: true as const,
              run: sdkRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 210_000,
              metrics: {
                input_tokens: 210_000,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'node',
            contextWindowTokens: 256_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.75,
            }),
          }),
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.queueManager.enqueue).toHaveBeenCalledWith(
        'thread-001',
        'message',
        { personaId: 'persona-001', content: 'continue' },
        expect.any(String),
      );
    });

    it('logs and skips rotation when the configured trigger metric is unavailable', async () => {
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;
      const connector = ctx.channelRegistry.get('test-channel')!;
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          type: 'gemini-cli',
          provider: {
            name: 'gemini-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: false as const,
              run: vi.fn().mockResolvedValue({
                output: 'Gemini result',
                sessionId: undefined,
                usage: {
                  inputTokens: 500_000,
                  outputTokens: 120,
                },
                isError: false,
              }),
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 500_000,
              metrics: {
                input_tokens: 500_000,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'gemini',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'cache_read_input_tokens',
            }),
          }),
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(connector.send).toHaveBeenNthCalledWith(1, 'ext-001', {
        body: 'Gemini result',
      });
      expect(ctx.contextRoller.checkAndRotate).not.toHaveBeenCalled();
      expect(ctx.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: 'thread-001',
          metric: 'cache_read_input_tokens',
          provider: 'gemini-cli',
        }),
        expect.stringContaining('configured trigger metric not available'),
      );
    });

    describe('response delivery ordering (issue #164)', () => {
      // These tests verify that connector.send() and message.insert() both happen
      // BEFORE contextRoller.checkAndRotate() runs. This ensures users receive
      // responses immediately instead of waiting for the potentially slow
      // summarizer LLM call during context rotation.

      it('sends response to channel before running context rotation for SDK providers', async () => {
        const callOrder: string[] = [];

        const connector = ctx.channelRegistry.get('test-channel')!;
        vi.mocked(connector.send).mockImplementation(async () => {
          callOrder.push('send');
          return ok(undefined);
        });

        ctx.contextRoller = {
          summarizerNameFor: (name: string | undefined) => name,
          checkAndRotate: vi.fn().mockImplementation(async () => {
            callOrder.push('rotate');
          }),
        } as any;

        // Provide cache tokens so selectedMetricValue > 0 and checkAndRotate is invoked.
        mockQuery.mockReturnValue(
          makeAgentStream({
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_read_input_tokens: 80_000,
              cache_creation_input_tokens: 2_000,
            },
          }),
        );

        const result = await runner.run(makeQueueItem());

        expect(result.isOk()).toBe(true);
        expect(callOrder).toContain('rotate'); // sanity: rotation was triggered
        expect(callOrder.indexOf('send')).toBeLessThan(callOrder.indexOf('rotate'));
      });

      it('persists outbound message before running context rotation for SDK providers', async () => {
        const callOrder: string[] = [];

        vi.mocked(ctx.repos.message.insert).mockImplementation(() => {
          callOrder.push('message.insert');
          return ok({} as any);
        });

        ctx.contextRoller = {
          summarizerNameFor: (name: string | undefined) => name,
          checkAndRotate: vi.fn().mockImplementation(async () => {
            callOrder.push('rotate');
          }),
        } as any;

        mockQuery.mockReturnValue(
          makeAgentStream({
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_read_input_tokens: 80_000,
              cache_creation_input_tokens: 2_000,
            },
          }),
        );

        const result = await runner.run(makeQueueItem());

        expect(result.isOk()).toBe(true);
        expect(callOrder).toContain('rotate'); // sanity: rotation was triggered
        expect(callOrder.indexOf('message.insert')).toBeLessThan(callOrder.indexOf('rotate'));
      });

      it('sends response to channel before context rotation for CLI providers', async () => {
        const callOrder: string[] = [];

        const cliRun = vi.fn().mockResolvedValue({
          output: 'CLI result',
          sessionId: undefined,
          usage: { inputTokens: 500_000, outputTokens: 120 },
          isError: false,
        });

        const connector = ctx.channelRegistry.get('test-channel')!;
        vi.mocked(connector.send).mockImplementation(async () => {
          callOrder.push('send');
          return ok(undefined);
        });

        ctx.contextRoller = {
          summarizerNameFor: (name: string | undefined) => name,
          checkAndRotate: vi.fn().mockImplementation(async () => {
            callOrder.push('rotate');
          }),
        } as any;

        ctx.providerRegistry = {
          getDefault: vi.fn().mockReturnValue({
            provider: {
              name: 'gemini-cli',
              createExecutionStrategy: () => ({
                type: 'cli' as const,
                supportsSessionResumption: false as const,
                run: cliRun,
              }),
              prepareBackgroundInvocation: vi.fn(),
              parseBackgroundResult: vi.fn(),
              estimateContextUsage: vi.fn().mockReturnValue({
                inputTokens: 500_000,
                metrics: { input_tokens: 500_000 },
              }),
            },
            config: makeAgentRunnerProviderConfig({
              command: 'gemini',
              contextWindowTokens: 1_000_000,
              contextManagement: makeContextManagement({
                triggerMetric: 'input_tokens',
                thresholdRatio: 0.8,
              }),
            }),
          }),
        } as any;

        const result = await runner.run(makeQueueItem());

        expect(result.isOk()).toBe(true);
        expect(callOrder).toContain('rotate');
        expect(callOrder.indexOf('send')).toBeLessThan(callOrder.indexOf('rotate'));
      });
    });
  });

  describe('voice backend path', () => {
    it('uses the admitted context and gate without channel delivery or context rotation', async () => {
      const request: VoiceBackendRequest = {
        sessionId: 'voice-session-1',
        delegationId: 'voice-delegation-1',
        providerDelegationId: 'provider-delegation-1',
        threadId: 'thread-001',
        personaId: 'persona-001',
        context: {
          version: 4,
          digest: 'context-digest-4',
          capturedAt: 100,
          text: 'Current voice request: report service health.',
          fragments: [],
          truncated: false,
        },
        policy: {
          generation: 9,
          ownerId: 'owner-1',
          personaId: 'persona-001',
          providerName: 'claude-code',
          modelName: 'claude-sonnet-4-20250514',
          voiceName: 'marin',
          capabilityNames: ['channel.send:*', 'memory.access', 'schedule.manage'],
          allowedToolNames: [
            'channel_send',
            'channel_list',
            'channel_broadcast',
            'memory_access',
            'schedule_manage',
          ],
          allowedMcpServerNames: [],
          nativeToolNames: [],
          requireApproval: false,
          loginRevision: 3,
          capturedAt: 100,
        },
        requestedAt: 100,
      };
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      const gate = vi.fn(() => ok(undefined));
      vi.mocked(ctx.contextAssembler.assemble).mockReturnValue({
        text: 'Previous backend context.',
        summaryFound: true,
        recentMessageCount: 1,
        charCount: 24,
      });
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isOk()).toBe(true);
      expect(mockQuery).toHaveBeenCalledOnce();
      expect(gate).toHaveBeenCalledOnce();
      expect(gate).toHaveBeenCalledWith(
        expect.objectContaining({
          request,
          providerName: 'claude-code',
          providerType: 'claude-code',
          modelName: 'claude-sonnet-4-20250514',
          nativeToolsDisabled: true,
          nativeToolNames: [],
        }),
      );
      expect(sink.executionStarted).toHaveBeenCalledWith(request.delegationId, expect.any(Number));
      expect(sink.final).toHaveBeenCalledWith(request.delegationId, 'Hello from the agent!');
      const queryCall = mockQuery.mock.calls[0]![0] as {
        prompt: string;
        options: { systemPrompt: string; tools?: string[] };
      };
      expect(queryCall.prompt).toBe(request.context.text);
      expect(queryCall.options.systemPrompt).toContain(request.context.text);
      expect(queryCall.options.tools).toEqual(['WebSearch', 'WebFetch']);
      expect(queryCall.options.systemPrompt).toContain('Previous backend context.');
      expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith('thread-001', 10, {
        excludeMessageId: undefined,
        excludeVoiceSessionId: request.sessionId,
      });
      expect(ctx.repos.message.insert).not.toHaveBeenCalled();
      expect(ctx.channelRegistry.get('test-channel')?.send).not.toHaveBeenCalled();
    });

    it('publishes only remaining final text and redacts provider tool content', async () => {
      const request = makeVoiceBackendRequest('voice-delegation-progress');
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      const toolObservation = makeStartedObservationHandle(null);
      ctx.observability.startWithTraceparent = vi.fn(() => toolObservation);

      async function* streamWithVoiceTool() {
        yield {
          type: 'assistant',
          message: { content: [{ text: 'progress' }] },
        };
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'voice-tool-1',
                name: 'Read',
                input: { secret: 'voice input' },
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'voice-tool-1',
                content: 'voice output',
                is_error: false,
              },
            ],
          },
        };
        yield {
          type: 'assistant',
          message: { content: [{ text: 'final' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'progress final',
          session_id: 'voice-session-result',
          total_cost_usd: 0.01,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithVoiceTool());
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isOk()).toBe(true);
      expect(sink.progress).toHaveBeenCalledWith(request.delegationId, 'progress');
      expect(sink.final).toHaveBeenCalledWith(request.delegationId, 'final');
      expect(ctx.observability.startWithTraceparent).toHaveBeenCalledWith(
        GENERATION_TRACEPARENT,
        expect.objectContaining({
          type: 'tool',
          input: '[voice tool input redacted]',
        }),
      );
      expect(toolObservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ output: '[voice tool output redacted]' }),
      );
    });

    it('excludes approval families from provider tools and registers a trusted bridge deny list', async () => {
      const baseRequest = makeVoiceBackendRequest('voice-delegation-approval');
      const request: VoiceBackendRequest = {
        ...baseRequest,
        policy: {
          ...baseRequest.policy,
          capabilityNames: [...baseRequest.policy.capabilityNames, 'db.query'],
        },
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: ['db.query'],
          },
        } as any),
      );
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isOk()).toBe(true);
      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenCalledWith(
        expect.objectContaining({ deniedToolNames: ['db.query'] }),
      );
      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      expect(
        queryCall.options.mcpServers.__talond_host_tools.env.TALOND_ALLOWED_TOOLS.split(',').filter(
          Boolean,
        ),
      ).not.toContain('db_query');
    });

    it('retains the OAuth MCP native restriction for voice providers', async () => {
      const baseRequest = makeVoiceBackendRequest('voice-delegation-oauth');
      const request: VoiceBackendRequest = {
        ...baseRequest,
        policy: {
          ...baseRequest.policy,
          allowedMcpServerNames: ['privateSearch'],
        },
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: ['oauth-search'],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'oauth-search' },
          format: 'yaml',
          promptContents: ['Search the connected source.'],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'privateSearch',
              config: {
                transport: 'http',
                url: 'https://mcp.example.test',
                auth: { kind: 'oauth2', tokenStore: 'oauth-search/privateSearch' },
              },
            },
          ],
          migrationPaths: [],
        },
      ];
      (ctx as any).oauthTokenStore = {
        materializeBearer: vi.fn().mockResolvedValue('oauth-access-token'),
      };
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isOk()).toBe(true);
      expect(gate).toHaveBeenCalledWith(
        expect.objectContaining({ nativeToolsDisabled: true, nativeToolNames: [] }),
      );
      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any>; tools?: string[] };
      };
      expect(queryCall.options.tools).toEqual(['WebSearch', 'WebFetch']);
      expect(queryCall.options.mcpServers.privateSearch).toEqual({
        type: 'http',
        url: 'https://mcp.example.test',
        headers: { Authorization: 'Bearer oauth-access-token' },
      });
    });

    it('does not retain provider error text in voice telemetry or run status', async () => {
      const request = makeVoiceBackendRequest('voice-delegation-error');
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      mockQuery.mockReturnValue(makeAgentStream({ result: 'provider secret', is_error: true }));
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toBe('Voice provider execution failed');
      expect(ctx.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ result: '[voice provider error redacted]' }),
        'agent-runner: run ended with provider error',
      );
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: expect.not.stringContaining('provider secret') }),
      );
    });

    it('sanitizes hostile Error proxies and copies only safe timeout metadata', () => {
      const sanitize = (runner as unknown as { toVoiceError(value: unknown): Error }).toVoiceError.bind(runner);
      const fail = () => { throw new Error('PRIVATE_SENTINEL'); };
      expect(sanitize(new Proxy(new Error('PRIVATE_SENTINEL'), { getOwnPropertyDescriptor: fail })).message).toBe('Voice provider execution failed');
      expect(sanitize(new Proxy(new Error('PRIVATE_SENTINEL'), { getPrototypeOf: fail })).message).toBe('Voice provider execution failed');
      const timeout = Object.assign(new Error('Agent query timed out after 3s'), { cause: 'PRIVATE_SENTINEL', raw: 'PRIVATE_SENTINEL' });
      const safe = sanitize(timeout);
      expect(safe).not.toBe(timeout);
      expect(safe.message).toBe(timeout.message);
      expect(JSON.stringify(safe)).toBe('{"diagnostic":{"category":"timeout","stage":"agent-query"}}');
    });

    it('sanitizes a voice provider error event before queue propagation', async () => {
      const request = makeVoiceBackendRequest(
        'voice-delegation-error-event',
        'openai-compatible',
        'gpt-4o',
      );
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gpt-4o',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      async function* providerErrorStream() {
        yield { type: 'error' as const, message: 'PRIVATE provider payload' };
      }
      ctx.providerRegistry = {
        get: vi.fn().mockReturnValue({
          name: 'openai-compatible',
          type: 'openai-compatible',
          provider: {
            name: 'openai-compatible',
            skillLoaderTransport: 'stdio',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: false as const,
              run: () => providerErrorStream(),
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: { input_tokens: 0 },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'openai-compatible',
            contextWindowTokens: 1000,
          }),
        }),
      } as any;
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toBe('Voice provider execution failed');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: 'Voice provider execution failed' }),
      );
      expect(result._unsafeUnwrapErr().message).not.toContain('PRIVATE provider payload');
    });

    it.each(['event', 'throw', 'sync'])(
      'persists safe voice diagnostics for %s without exposing provider content',
      async (failureMode) => {
        const request = makeVoiceBackendRequest(
          'voice-delegation-error-event',
          'openai-compatible',
          'gpt-4o',
        );
        const sink = {
          executionStarted: vi.fn(() => ok(undefined)),
          progress: vi.fn(() => ok(undefined)),
          final: vi.fn(() => ok(undefined)),
          failure: vi.fn(() => ok(undefined)),
          unknown: vi.fn(() => ok(undefined)),
        };
        vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
          ok({
            config: {
              model: 'gpt-4o',
              skills: [],
              capabilities: { allow: [] },
            },
            systemPromptContent: 'You are a test bot.',
            resolvedCapabilities: {
              allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
              requireApproval: [],
            },
          } as any),
        );
        const failure = Object.assign(new Error('PRIVATE provider payload'), {
          statusCode: 401,
          diagnostic: { category: 'auth', httpStatus: 401, stage: 'wrapper-stream' },
        });
        async function* providerErrorStream() {
          if (failureMode === 'throw') throw failure;
          yield {
            type: 'error' as const,
            message: 'PRIVATE provider payload',
            diagnostic: {
              category: 'auth' as const,
              httpStatus: 401,
              stage: 'wrapper-stream' as const,
              code: 'PRIVATE provider payload',
              url: 'PRIVATE provider payload',
            },
          };
        }
        ctx.providerRegistry = {
          get: vi.fn().mockReturnValue({
            name: 'openai-compatible',
            type: 'openai-compatible',
            provider: {
              name: 'openai-compatible',
              skillLoaderTransport: 'stdio',
              createExecutionStrategy: () => ({
                type: 'sdk' as const,
                supportsSessionResumption: false as const,
                run: () => {
                  if (failureMode === 'sync') throw failure;
                  return providerErrorStream();
                },
              }),
              prepareBackgroundInvocation: vi.fn(),
              parseBackgroundResult: vi.fn(),
              estimateContextUsage: vi.fn().mockReturnValue({
                inputTokens: 0,
                metrics: { input_tokens: 0 },
              }),
            },
            config: makeAgentRunnerProviderConfig({
              command: 'openai-compatible',
              contextWindowTokens: 1000,
            }),
          }),
        } as any;
        const gate = vi.fn(() => ok(undefined));
        runner = new AgentRunner(ctx, {
          voiceOutputSink: sink as any,
          voiceExecutionGate: gate as any,
        });

        const result = await runner.run(
          makeQueueItem({
            type: 'collaboration',
            payload: {
              kind: 'voice_backend',
              delegationId: request.delegationId,
              sessionId: request.sessionId,
              request,
            },
          }),
        );

        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr().message).toBe('Voice provider execution failed');
        expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
          expect.any(String),
          'failed',
          expect.objectContaining({
            error:
              'Voice provider execution failed [{"category":"auth","httpStatus":401,"stage":"wrapper-stream"}]',
          }),
        );
        expect(JSON.stringify(ctx.repos.run.updateStatus.mock.calls)).not.toContain(
          'PRIVATE provider payload',
        );
        expect(JSON.stringify(result._unsafeUnwrapErr())).not.toContain('PRIVATE provider payload');
      },
    );

    it('sanitizes a thrown voice provider exception before queue propagation', async () => {
      const request = makeVoiceBackendRequest('voice-delegation-thrown-error');
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      mockQuery.mockImplementation(() => {
        throw new Error('PRIVATE provider exception');
      });
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toBe('Voice provider execution failed');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: 'Voice provider execution failed' }),
      );
    });

    it('sanitizes a rejected voice provider stream before queue propagation', async () => {
      const request = makeVoiceBackendRequest('voice-delegation-stream-error');
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      async function* rejectedProviderStream() {
        throw new Error('PRIVATE provider stream exception');
      }
      mockQuery.mockReturnValue(rejectedProviderStream());
      const gate = vi.fn(() => ok(undefined));
      runner = new AgentRunner(ctx, {
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const result = await runner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toBe('Voice provider execution failed');
      expect(result._unsafeUnwrapErr().message).not.toContain('PRIVATE provider stream exception');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: 'Voice provider execution failed' }),
      );
    });

    it('cancels a timed out eligibility gate before it can start the provider', async () => {
      const request = makeVoiceBackendRequest('voice-delegation-timeout');
      const sink = {
        executionStarted: vi.fn(() => ok(undefined)),
        progress: vi.fn(() => ok(undefined)),
        final: vi.fn(() => ok(undefined)),
        failure: vi.fn(() => ok(undefined)),
        unknown: vi.fn(() => ok(undefined)),
      };
      let resolveGate: ((value: unknown) => void) | undefined;
      let gateCalledResolve: (() => void) | undefined;
      const gateResult = new Promise<unknown>((resolve) => {
        resolveGate = resolve;
      });
      const gateCalled = new Promise<void>((resolve) => {
        gateCalledResolve = resolve;
      });
      const gate = vi.fn(() => {
        gateCalledResolve?.();
        return gateResult;
      });
      const shortRunner = new AgentRunner(ctx, {
        queryTimeoutMs: 20,
        voiceOutputSink: sink as any,
        voiceExecutionGate: gate as any,
      });

      const resultPromise = shortRunner.run(
        makeQueueItem({
          type: 'collaboration',
          payload: {
            kind: 'voice_backend',
            delegationId: request.delegationId,
            sessionId: request.sessionId,
            request,
          },
        }),
      );
      await gateCalled;
      const result = await resultPromise;
      resolveGate?.(ok(undefined));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('timed out after');
      expect(mockQuery).not.toHaveBeenCalled();
      expect(sink.failure).toHaveBeenCalledWith(request.delegationId, 'VOICE_EXECUTION_FAILED');
    }, 10_000);
  });

  describe('background task notifications', () => {
    it('delivers host-generated background task notifications without invoking Claude', async () => {
      const item = makeQueueItem({
        type: 'collaboration',
        payload: {
          personaId: 'persona-001',
          kind: 'background_task_notification',
          taskId: 'task-123',
          status: 'completed',
          content: '[Background Task Complete] Task task-123: "Refactor auth"',
        },
      });
      const connector = ctx.channelRegistry.get('test-channel')!;

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(connector.send).toHaveBeenCalledWith('ext-001', {
        body: '[Background Task Complete] Task task-123: "Refactor auth"',
      });
      expect(ctx.repos.message.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          thread_id: 'thread-001',
          direction: 'outbound',
          content: JSON.stringify({
            body: '[Background Task Complete] Task task-123: "Refactor auth"',
          }),
          idempotency_key: 'background-task:task-123:completed',
          run_id: null,
        }),
      );
      expect(ctx.repos.run.insert).not.toHaveBeenCalled();
      expect(ctx.repos.run.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('a2a completion notification items (ADR 0003)', () => {
    // Seam: the real AgentRunner.run() with a mocked provider query. The item is
    // exactly what A2ACompletionNotifier enqueues (type 'message', no messageId).
    const NOTIFICATION =
      '[Delegated task finished] 1 task you delegated has finished.\n' +
      'Task t-1 (target: worker): completed\nResult: all good\n' +
      'Use persona_task_status with a task ID to fetch the full result.';
    const notificationItem = () =>
      makeQueueItem({
        type: 'message',
        payload: {
          personaId: 'persona-001',
          kind: 'a2a_task_notification',
          taskIds: ['t-1'],
          content: NOTIFICATION,
        },
      });

    it('runs the SOURCE persona with the notification text as the prompt and attaches no reply target', async () => {
      const connector = ctx.channelRegistry.get('test-channel')!;

      const result = await runner.run(notificationItem());

      expect(result.isOk()).toBe(true);
      // Source persona resolved from payload.personaId.
      expect(ctx.repos.persona.findById).toHaveBeenCalledWith('persona-001');
      expect(mockQuery).toHaveBeenCalledOnce();
      const queryCall = mockQuery.mock.calls[0]![0] as { prompt: string };
      expect(queryCall.prompt).toContain(NOTIFICATION);
      // Ordinary foreground run: the reply is delivered to the thread's chat,
      // with no explicit or implicit reply target (no messageId to reply to).
      const sends = vi.mocked(connector.send).mock.calls;
      expect(sends.length).toBeGreaterThan(0);
      for (const call of sends) {
        expect(JSON.stringify(call[1])).not.toContain('replyTo');
        expect((call[1] as { replyTo?: unknown }).replyTo).toBeUndefined();
      }
      // Not an A2A task run: it is a normal run row for the thread.
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: 'thread-001', persona_id: 'persona-001' }),
      );
    });
  });

  describe('recipient of a schedule thread', () => {
    const notificationItem = () =>
      makeQueueItem({
        type: 'collaboration',
        payload: {
          personaId: 'persona-001',
          kind: 'background_task_notification',
          taskId: 'task-123',
          status: 'completed',
          content: '[Background Task Complete] Task task-123',
        },
      });

    function useThread(externalId: string, metadata: string): void {
      ctx.repos.thread.findById = vi.fn().mockReturnValue(
        ok({ id: 'thread-001', channel_id: 'chan-001', external_id: externalId, metadata }),
      ) as any;
    }

    it('sends the typing indicator to the origin chat of a scheduled run', async () => {
      useThread(
        'schedule:assistant:TalonMain:-1004452318413:42',
        JSON.stringify({ kind: 'schedule', originExternalId: '-1004452318413:42' }),
      );
      mockQuery.mockReturnValue(makeAgentStream({ result: 'done' }));
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(makeQueueItem({ type: 'schedule' }));

      expect(connector.sendTyping).toHaveBeenCalledWith('-1004452318413:42');
    });

    it('sends no typing indicator for a schedule thread without an origin chat', async () => {
      // Reported in production: Telegram answered "chat not found" because
      // the synthetic thread id was used as the chat id.
      useThread('schedule:assistant:TalonMain', '{}');
      mockQuery.mockReturnValue(makeAgentStream({ result: 'done' }));
      const connector = ctx.channelRegistry.get('test-channel')!;

      const result = await runner.run(makeQueueItem({ type: 'schedule' }));

      expect(result.isOk()).toBe(true);
      expect(connector.sendTyping).not.toHaveBeenCalled();
      expect(connector.send).not.toHaveBeenCalled();
    });

    it('delivers a background task notification to the origin chat', async () => {
      useThread(
        'schedule:assistant:TalonMain:74575531',
        JSON.stringify({ kind: 'schedule', originExternalId: '74575531' }),
      );
      const connector = ctx.channelRegistry.get('test-channel')!;

      const result = await runner.run(notificationItem());

      expect(result.isOk()).toBe(true);
      expect(connector.send).toHaveBeenCalledWith('74575531', {
        body: '[Background Task Complete] Task task-123',
      });
    });

    it('fails a background task notification that has no chat, without calling the provider', async () => {
      useThread('schedule:assistant:TalonMain', '{}');
      const connector = ctx.channelRegistry.get('test-channel')!;

      const result = await runner.run(notificationItem());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('no chat to deliver to');
      expect(connector.send).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Scheduled-run delivery contract (issue #205)
  //
  // Scheduled prompts must invoke channel.send explicitly to deliver.
  // The agent's final assistant text on a scheduled run is treated as
  // a self-narration / wrap-up (e.g. "Silent — lunch window, items
  // pending. Log written.") and must NOT be auto-delivered to the
  // originating chat. The actual #205 silent-failure was caused by
  // corrupted thread metadata (originExternalId pointing at a synthetic
  // id) that made channel.send fail with 400 chat-not-found. That is
  // fixed at the migration layer plus operator rebinds onto healthy
  // dedicated threads, not by relaxing the schedule-skip here.
  // -------------------------------------------------------------------------

  describe('scheduled run final-response delivery (issue #205)', () => {
    beforeEach(() => {
      // Dedicated schedule thread: external_id is the synthetic schedule
      // marker, metadata.originExternalId is the real chat recipient.
      // Retained for symmetry with the live-run tests that this thread
      // shape exercises.
      ctx.repos.thread.findById = vi.fn().mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'schedule:work-context-manager:Telegram-workContext:74575531',
          metadata: JSON.stringify({
            kind: 'schedule',
            originExternalId: '74575531',
            personaName: 'work-context-manager',
            channelName: 'Telegram-workContext',
          }),
        }),
      ) as any;
    });

    it('does not implicit-deliver the final assistant message for schedule items — agent must use channel.send', async () => {
      // Production behaviour observed at lunch heartbeat 2026-05-07:
      // agent stays "silent" per its prompt, produces a wrap-up text
      // ("Silent — lunch window..."), does NOT invoke channel.send.
      // Auto-delivering that wrap-up would re-introduce the noise the
      // pre-existing schedule-skip was added to prevent.
      mockQuery.mockReturnValue(
        makeAgentStream({
          result: 'Silent — lunch window, items from 11:05 still pending. Log written.',
          usage: {
            input_tokens: 500_000,
            output_tokens: 50,
            cache_read_input_tokens: 450_000,
          },
        }),
      );
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('stale-schedule-session');
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok('db-schedule-session'));
      vi.mocked(ctx.repos.run.getLatestProviderName).mockReturnValue(ok('stale-schedule-provider'));
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn(),
        checkAndRotateOM: vi.fn(),
      } as any;

      const connector = ctx.channelRegistry.get('test-channel')!;
      const item = makeQueueItem({ type: 'schedule' });

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      // No implicit channel send for schedule items — only sendTyping
      // is permitted, which is a separate method.
      expect(connector.send).not.toHaveBeenCalled();
      expect(ctx.repos.message.insert).not.toHaveBeenCalled();
      expect(ctx.repos.run.getLatestProviderName).not.toHaveBeenCalled();
      expect(ctx.sessionTracker.getSessionId).not.toHaveBeenCalled();
      expect(ctx.repos.run.getLatestSessionId).not.toHaveBeenCalled();
      expect(ctx.sessionTracker.setSessionId).not.toHaveBeenCalled();
      expect(ctx.repos.run.updateSessionId).not.toHaveBeenCalled();
      expect(ctx.contextAssembler.assemble).not.toHaveBeenCalled();
      expect(ctx.contextRoller?.checkAndRotate).not.toHaveBeenCalled();
      expect(ctx.contextRoller?.checkAndRotateOM).not.toHaveBeenCalled();
      expect(ctx.observability.observe).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'retriever', name: 'previous-context' }),
        expect.any(Function),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Session restore from DB (BUG-008)
  // -------------------------------------------------------------------------

  describe('cross-thread outbound notices on resumed sessions', () => {
    const scheduledOutbound = {
      id: 'msg-sched-1',
      thread_id: 'thread-001',
      direction: 'outbound' as const,
      content: JSON.stringify({ body: 'What is on your plate today?' }),
      idempotency_key: 'channel-send:run-sched:tool-1',
      provider_id: null,
      run_id: 'run-sched',
      created_at: new Date(2026, 10, 28, 8, 0).getTime(),
      source_thread_id: 'schedule-thread-001',
      source_thread_external_id: 'schedule:assistant:test-channel:ext-001',
      source_queue_type: 'schedule',
      external_message_id: '4521',
    };

    beforeEach(() => {
      vi.mocked(ctx.repos.run.insert).mockImplementation((row: any) =>
        ok({ ...row, created_at: 5_000 }),
      );
      vi.mocked(ctx.repos.run.findCompletedRunWatermark).mockReturnValue(ok(1_000));
      vi.mocked(ctx.repos.message.findCrossThreadOutbound).mockReturnValue(
        ok({ total: 1, messages: [scheduledOutbound] }),
      );
    });

    it('resumes the session and prepends unseen outbound messages to the live prompt', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('live-session');

      const result = await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: 'Mostly meetings' } }),
      );

      expect(result.isOk()).toBe(true);
      const call = mockQuery.mock.calls[0]![0] as { prompt: string; options: { resume?: string } };
      expect(call.options.resume).toBe('live-session');
      // The time context follows the message at the end of the live prompt.
      expect(call.prompt.startsWith(
        '[You sent this message to this chat at 2026-11-28 08:00, from a scheduled task (id 4521)]\n' +
          'What is on your plate today?\n\n' +
          '[New message in this chat]\n' +
          'Mostly meetings\n\nCurrent time:',
      )).toBe(true);
      expect(ctx.repos.run.findCompletedRunWatermark).toHaveBeenCalledWith(
        'thread-001',
        5_000,
        'live-session',
      );
      expect(ctx.repos.message.findCrossThreadOutbound).toHaveBeenCalledWith('thread-001', {
        fromInclusive: 1_000,
        beforeExclusive: 5_000,
        limit: 20,
      });
      expect(ctx.sessionTracker.rotateSession).not.toHaveBeenCalled();
    });

    it('shows nothing and does not query on a fresh session (Recent Messages already has it)', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok(null));

      await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: 'Mostly meetings' } }),
      );

      const call = mockQuery.mock.calls[0]![0] as { prompt: string; options: { resume?: string } };
      expect(call.options.resume).toBeUndefined();
      expect(call.prompt.split('\n\nCurrent time:')[0]).toBe('Mostly meetings');
      expect(ctx.repos.message.findCrossThreadOutbound).not.toHaveBeenCalled();
    });

    it('drops the notices on the fresh retry after a resumed session fails', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('stale-session');
      mockQuery
        .mockImplementationOnce(() => {
          throw new Error('Session not found');
        })
        .mockReturnValueOnce(makeAgentStream());

      await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: 'Mostly meetings' } }),
      );

      const first = mockQuery.mock.calls[0]![0] as { prompt: string };
      const second = mockQuery.mock.calls[1]![0] as { prompt: string; options: { resume?: string } };
      expect(first.prompt).toContain('What is on your plate today?');
      expect(second.options.resume).toBeUndefined();
      expect(second.prompt.split('\n\nCurrent time:')[0]).toBe('Mostly meetings');
    });

    it('keeps schedule runs isolated: no resume, no notices', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('live-session');

      await runner.run(
        makeQueueItem({
          type: 'schedule',
          payload: { personaId: 'persona-001', content: 'Run the morning check' },
        }),
      );

      const call = mockQuery.mock.calls[0]![0] as { prompt: string; options: { resume?: string } };
      expect(call.options.resume).toBeUndefined();
      expect(call.prompt).not.toContain('You sent this message');
      expect(ctx.repos.message.findCrossThreadOutbound).not.toHaveBeenCalled();
    });

    it('continues on the resumed session without notices when the lookup fails', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('live-session');
      vi.mocked(ctx.repos.message.findCrossThreadOutbound).mockReturnValue(
        err(new DbError('boom')) as any,
      );

      const result = await runner.run(
        makeQueueItem({ payload: { personaId: 'persona-001', content: 'Mostly meetings' } }),
      );

      expect(result.isOk()).toBe(true);
      const call = mockQuery.mock.calls[0]![0] as { prompt: string; options: { resume?: string } };
      expect(call.options.resume).toBe('live-session');
      expect(call.prompt.split('\n\nCurrent time:')[0]).toBe('Mostly meetings');
      expect(ctx.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: 'thread-001' }),
        'agent-runner: failed to load cross-thread outbound notices',
      );
    });
  });

  describe('recent-window observation for stateless providers', () => {
    function useOpenAiCompatible(opts: { resumable: boolean; summarizer: string }) {
      const sdkRun = vi.fn().mockImplementation(() =>
        makeProviderStream({ usage: { inputTokens: 4_000, outputTokens: 20 } }),
      );
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'glm-flash',
            provider: 'openai-compatible',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a stateless test bot.',
          resolvedCapabilities: { allow: [], requireApproval: [] },
        } as any),
      );
      ctx.config.agentRunner.defaultProvider = 'openai-compatible';
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue({ rotated: false, hasOpenThreads: false }),
        checkAndRotateOM: vi.fn().mockResolvedValue({ rotated: false, hasOpenThreads: false }),
        observeRecentWindowOverflow: vi.fn().mockResolvedValue({ observed: true }),
      } as any;
      const entry = {
        name: 'openai-compatible',
        type: 'openai-compatible',
        provider: {
          name: 'openai-compatible',
          skillLoaderTransport: 'stdio',
          createExecutionStrategy: () =>
            opts.resumable
              ? {
                  type: 'sdk' as const,
                  supportsSessionResumption: true as const,
                  requiresContinuationAfterContextRotation: true as const,
                  run: sdkRun,
                }
              : { type: 'sdk' as const, supportsSessionResumption: false as const, run: sdkRun },
          prepareBackgroundInvocation: vi.fn(),
          parseBackgroundResult: vi.fn(),
          estimateContextUsage: (u: { inputTokens?: number }) => ({
            inputTokens: u.inputTokens ?? 0,
            metrics: { input_tokens: u.inputTokens ?? 0 },
          }),
        },
        config: makeAgentRunnerProviderConfig({
          command: 'node',
          contextWindowTokens: 250_000,
          contextManagement: makeContextManagement({
            triggerMetric: 'input_tokens',
            thresholdRatio: 0.7,
            recentMessageCount: 10,
            summarizer: opts.summarizer,
          }),
        }),
      };
      ctx.providerRegistry = {
        get: vi.fn().mockImplementation((name: string) =>
          name === 'openai-compatible' ? entry : undefined,
        ),
        getDefault: vi.fn().mockReturnValue(entry),
      } as any;
      runner = new AgentRunner(ctx);
      return sdkRun;
    }

    it('observes the overflow and shows twice the recent window to a stateless provider', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith('thread-001', 20, expect.anything());
      expect(ctx.contextRoller!.checkAndRotateOM).toHaveBeenCalled();
      expect(ctx.contextRoller!.observeRecentWindowOverflow).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        expect.objectContaining({
          recentMessageCount: 10,
          observerName: 'session-observer',
          diagnostics: expect.objectContaining({ privacy: 'nonvoice' }),
        }),
      );
      // A window observation never enqueues a continuation.
      expect(ctx.repos.message.insert).not.toHaveBeenCalledWith(
        expect.objectContaining({ idempotency_key: expect.stringContaining('context-rotation-continue') }),
      );
    });

    it('tells the roller the context window of a stateless provider, and not of a resumable one', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });
      await runner.run(makeQueueItem());
      expect(vi.mocked(ctx.contextRoller!.checkAndRotateOM).mock.calls[0]![11]).toEqual({
        statelessContextWindowTokens: 250_000,
      });

      useOpenAiCompatible({ resumable: true, summarizer: 'session-observer' });
      await runner.run(makeQueueItem());
      expect(vi.mocked(ctx.contextRoller!.checkAndRotateOM).mock.calls[0]![11]).toEqual({});
    });

    it('runs the summarizers under their provider fallback names when those are bound', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });
      (ctx.contextRoller as any).summarizerNameFor = (name: string, provider: string) =>
        `${name}@${provider}`;

      await runner.run(makeQueueItem());

      const omCall = vi.mocked(ctx.contextRoller!.checkAndRotateOM).mock.calls[0]!;
      expect(omCall[4]).toBe('session-observer@openai-compatible');
      expect(omCall[5]).toBe('session-reflector@openai-compatible');
      expect(ctx.contextRoller!.observeRecentWindowOverflow).toHaveBeenCalledWith(
        'thread-001',
        'persona-001',
        expect.objectContaining({
          observerName: 'session-observer@openai-compatible',
          reflectorName: 'session-reflector@openai-compatible',
        }),
      );
    });

    it('skips rotation quietly when no summarizer is bound for this provider', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });
      (ctx.contextRoller as any).summarizerNameFor = () => undefined;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.contextRoller!.checkAndRotateOM).not.toHaveBeenCalled();
      expect(ctx.contextRoller!.observeRecentWindowOverflow).not.toHaveBeenCalled();
      expect(ctx.logger.error).not.toHaveBeenCalledWith(
        expect.anything(),
        'agent-runner: context rotation failed',
      );
    });

    it('passes the fallback name to the legacy summarizer path', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-summarizer' });
      (ctx.contextRoller as any).summarizerNameFor = (name: string, provider: string) =>
        `${name}@${provider}`;

      await runner.run(makeQueueItem());

      const call = vi.mocked(ctx.contextRoller!.checkAndRotate).mock.calls[0]!;
      expect(call[4]).toBe('session-summarizer@openai-compatible');
    });

    it('skips the window observation when the threshold already rotated this run', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });
      vi.mocked(ctx.contextRoller!.checkAndRotateOM).mockResolvedValue({
        rotated: true,
        hasOpenThreads: false,
      });

      await runner.run(makeQueueItem());

      expect(ctx.contextRoller!.observeRecentWindowOverflow).not.toHaveBeenCalled();
    });

    it('leaves resumable providers on the threshold path only', async () => {
      useOpenAiCompatible({ resumable: true, summarizer: 'session-observer' });

      await runner.run(makeQueueItem());

      expect(ctx.contextRoller!.observeRecentWindowOverflow).not.toHaveBeenCalled();
    });

    it('leaves the legacy summarizer unchanged on stateless providers', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-summarizer' });

      await runner.run(makeQueueItem());

      // No 2 × window: rotation, not the recent window, bounds its history.
      expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith('thread-001', 200, expect.anything());
      expect(ctx.contextRoller!.observeRecentWindowOverflow).not.toHaveBeenCalled();
    });

    it('never runs for schedule runs', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });

      await runner.run(makeQueueItem({ type: 'schedule' }));

      expect(ctx.contextRoller!.observeRecentWindowOverflow).not.toHaveBeenCalled();
    });

    it('logs and completes the run when the window observation throws', async () => {
      useOpenAiCompatible({ resumable: false, summarizer: 'session-observer' });
      vi.mocked(ctx.contextRoller!.observeRecentWindowOverflow).mockRejectedValue(new Error('boom'));

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: 'thread-001' }),
        'agent-runner: recent-window observation failed',
      );
    });
  });

  describe('schedule origin for memory tools', () => {
    function useScheduleThread(opts: { routedPersonaId: string | null; originExists?: boolean }) {
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'schedule:persona-001:test-channel:chat-42',
          metadata: JSON.stringify({ kind: 'schedule', originExternalId: 'chat-42' }),
        } as any),
      );
      (ctx.repos.thread as any).findByExternalId = vi.fn().mockReturnValue(
        ok(
          opts.originExists === false
            ? null
            : { id: 'chat-thread-001', channel_id: 'chan-001', external_id: 'chat-42', metadata: '{}' },
        ),
      );
      (ctx.repos as any).binding = {
        findByChannelAndThread: vi.fn().mockReturnValue(ok(null)),
        findDefaultForChannel: vi.fn().mockReturnValue(
          ok(opts.routedPersonaId ? { persona_id: opts.routedPersonaId } : null),
        ),
      };
      runner = new AgentRunner(ctx);
    }

    it('registers the origin chat for a schedule run routed to the same persona', async () => {
      useScheduleThread({ routedPersonaId: 'persona-001' });

      await runner.run(makeQueueItem({ type: 'schedule' }));

      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: 'thread-001',
          originThreadId: 'chat-thread-001',
          scheduleRun: true,
        }),
      );
      expect(ctx.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ originThreadId: 'chat-thread-001' }),
        'agent-runner: schedule run can reach its origin conversation (memory scope "conversation")',
      );
    });

    it('registers no origin when the chat belongs to another persona or is gone', async () => {
      useScheduleThread({ routedPersonaId: 'persona-other' });
      await runner.run(makeQueueItem({ type: 'schedule' }));
      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ originThreadId: expect.anything() }),
      );

      useScheduleThread({ routedPersonaId: 'persona-001', originExists: false });
      await runner.run(makeQueueItem({ type: 'schedule' }));
      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ originThreadId: expect.anything() }),
      );
    });

    it('registers no origin for a message run, even on a schedule thread', async () => {
      useScheduleThread({ routedPersonaId: 'persona-001' });

      await runner.run(makeQueueItem());

      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenCalledWith(
        expect.not.objectContaining({ originThreadId: expect.anything() }),
      );
      expect(ctx.hostToolsBridge.registerRunAuthentication).toHaveBeenCalledWith(
        expect.not.objectContaining({ scheduleRun: expect.anything() }),
      );
    });
  });

  describe('session restore from DB on restart', () => {
    it('falls back to DB session when in-memory tracker has none', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok('session-from-db'));
      const item = makeQueueItem();

      await runner.run(item);

      // Should have passed the DB session to the agent SDK
      const queryCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      expect(queryCall.options.resume).toBe('session-from-db');
      expect(ctx.repos.run.getLatestSessionId).toHaveBeenCalledWith('thread-001', 'claude-code', {
        excludeCollaboration: true,
        modelName: 'claude-sonnet-4-20250514',
        reasoningEffort: null,
      });
      expect(ctx.observability.observe).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'retriever', name: 'previous-context' }),
        expect.any(Function),
      );
      expect(ctx.logger.info).toHaveBeenCalledWith(
        { threadId: 'thread-001', sessionId: 'session-from-db' },
        'agent-runner: restored session from DB after restart',
      );
    });

    it('redacts the restored provider session ID for voice-channel descendants', async () => {
      const sentinel = 'VOICE_DB_RESTORE_SESSION_SENTINEL';
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'voice-external-id',
        } as any),
      );
      vi.mocked(ctx.repos.channel.findById).mockReturnValue(
        ok({ id: 'chan-001', name: 'test-channel', type: 'voice' } as any),
      );
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok(sentinel));

      const result = await runner.run(
        makeQueueItem({
          payload: { personaId: 'persona-001', content: 'VOICE_DB_RESTORE_PROMPT' },
        }),
      );

      expect(result.isOk()).toBe(true);
      const queryCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      expect(queryCall.options.resume).toBe(sentinel);
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: sentinel }),
      );
      const restoreLogs = ctx.logger.info.mock.calls.filter(
        ([, message]) => message === 'agent-runner: restored session from DB after restart',
      );
      expect(restoreLogs).toEqual([
        [
          { threadId: 'thread-001', voice: true, event: 'session_restored' },
          'agent-runner: restored session from DB after restart',
        ],
      ]);
      expect(JSON.stringify(restoreLogs)).not.toContain(sentinel);
    });

    it('does not restore an explicit-effort DB session when persona omits reasoningEffort', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockImplementation(
        (_threadId: string, _providerName?: string, options?: { reasoningEffort?: unknown }) => {
          const hasNoEffortFilter =
            options !== undefined &&
            Object.prototype.hasOwnProperty.call(options, 'reasoningEffort') &&
            options.reasoningEffort === null;
          return ok(hasNoEffortFilter ? null : 'explicit-effort-session');
        },
      );
      const item = makeQueueItem();

      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      expect(queryCall.options.resume).toBeUndefined();
      expect(ctx.repos.run.getLatestSessionId).toHaveBeenCalledWith('thread-001', 'claude-code', {
        excludeCollaboration: true,
        modelName: 'claude-sonnet-4-20250514',
        reasoningEffort: null,
      });
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: null,
          reasoning_effort: null,
        }),
      );
    });

    it('does not eagerly seed tracker from DB (waits for successful run)', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok('session-from-db'));
      const item = makeQueueItem();

      await runner.run(item);

      // The tracker should be seeded with the *result* session_id (session-abc-123),
      // not the DB-restored one (session-from-db), because the SDK returns a new
      // session_id after a successful resumed run.
      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'session-abc-123',
        'claude-code',
        'claude-sonnet-4-20250514',
      );
    });

    it('does not query DB when in-memory session exists', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('session-in-memory');
      const item = makeQueueItem();

      await runner.run(item);

      expect(ctx.repos.run.getLatestSessionId).not.toHaveBeenCalled();
    });

    it('records DB session_id in run insert', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok('session-from-db'));
      const item = makeQueueItem();

      await runner.run(item);

      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: 'session-from-db' }),
      );
    });

    it('starts fresh when neither in-memory nor DB session exists', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok(null));
      const item = makeQueueItem();

      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      expect(queryCall.options.resume).toBeUndefined();
    });

    it('starts fresh when DB lookup fails (does not crash)', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(
        err(new Error('DB read error') as any),
      );
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      const queryCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      expect(queryCall.options.resume).toBeUndefined();
    });

    it('prefers latest persisted provider affinity and skips SDK session lookup for CLI providers', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Gemini affinity result',
        sessionId: undefined,
        usage: {
          inputTokens: 250_000,
          outputTokens: 90,
        },
        isError: false,
      });
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gemini-2.5-pro',
            provider: 'claude-code',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      vi.mocked(ctx.repos.run.getLatestProviderName).mockReturnValue(ok('gemini-cli'));
      const getProvider = vi.fn().mockImplementation((name: string) => {
        if (name === 'gemini-cli') {
          return {
            provider: {
              name: 'gemini-cli',
              createExecutionStrategy: () => ({
                type: 'cli' as const,
                supportsSessionResumption: false as const,
                run: cliRun,
              }),
              prepareBackgroundInvocation: vi.fn(),
              parseBackgroundResult: vi.fn(),
              estimateContextUsage: vi.fn().mockReturnValue({
                inputTokens: 250_000,
                metrics: {
                  input_tokens: 250_000,
                },
              }),
            },
            config: makeAgentRunnerProviderConfig({
              command: 'gemini',
              contextWindowTokens: 1_000_000,
              contextManagement: makeContextManagement({
                triggerMetric: 'input_tokens',
                thresholdRatio: 0.8,
              }),
            }),
          };
        }
        return {
          provider: {
            name: 'claude-code',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: () => makeAgentStream(),
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: {
                cache_read_input_tokens: 0,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig(),
        };
      });
      ctx.providerRegistry = {
        get: getProvider,
        getDefault: vi.fn().mockImplementation((preferred: string[]) => {
          for (const name of preferred) {
            const entry = getProvider(name);
            if (entry) return entry;
          }
          return undefined;
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(cliRun).toHaveBeenCalledTimes(1);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(ctx.repos.run.getLatestSessionId).not.toHaveBeenCalled();
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_name: 'gemini-cli',
        }),
      );
    });

    it('ignores pre-reset affinity and stale in-memory sessions', async () => {
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'ext-001',
          metadata: '{"providerAffinityResetAt":500}',
        }) as any,
      );
      vi.mocked(ctx.repos.run.getLatestProviderName).mockReturnValue(ok(null));
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok(null));
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('stale-session');

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.repos.run.getLatestProviderName).toHaveBeenCalledWith('thread-001', {
        sinceCreatedAt: 500,
        excludeCollaboration: true,
      });
      expect(ctx.sessionTracker.clearSession).toHaveBeenCalledWith('thread-001', 'claude-code');
      expect(ctx.sessionTracker.getSessionId).not.toHaveBeenCalled();
      const queryCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      expect(queryCall.options.resume).toBeUndefined();
    });

    it('passes only configured provider preferences into registry fallback resolution', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Gemini default result',
        sessionId: undefined,
        usage: {
          inputTokens: 10,
          outputTokens: 5,
        },
        isError: false,
      });
      const getDefault = vi.fn().mockReturnValue({
        provider: {
          name: 'gemini-cli',
          createExecutionStrategy: () => ({
            type: 'cli' as const,
            supportsSessionResumption: false as const,
            run: cliRun,
          }),
          prepareBackgroundInvocation: vi.fn(),
          parseBackgroundResult: vi.fn(),
          estimateContextUsage: vi.fn().mockReturnValue({
            inputTokens: 10,
            metrics: {
              input_tokens: 10,
            },
          }),
        },
        config: makeAgentRunnerProviderConfig({
          command: 'gemini',
          contextWindowTokens: 1_000_000,
          contextManagement: makeContextManagement({
            triggerMetric: 'input_tokens',
            thresholdRatio: 0.8,
          }),
        }),
      });

      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gemini-2.5-pro',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Gemini test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      ctx.config.agentRunner.defaultProvider = 'gemini-cli';
      ctx.providerRegistry = {
        get: vi.fn().mockReturnValue(undefined),
        getDefault,
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(getDefault).toHaveBeenCalledWith(['gemini-cli']);
    });

    it('restores sessions scoped to the selected provider', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Codex fresh result',
        sessionId: 'codex-thread-001',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
        },
        isError: false,
      });

      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gpt-5.4',
            provider: 'codex-cli',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Codex test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      vi.mocked(ctx.sessionTracker.getSessionId).mockImplementation(
        (_threadId: string, providerName?: string) =>
          providerName === 'claude-code' ? 'claude-session-uuid' : undefined,
      );
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok(null));
      ctx.providerRegistry = {
        get: vi.fn().mockReturnValue(undefined),
        getDefault: vi.fn().mockReturnValue({
          type: 'codex-cli',
          provider: {
            name: 'codex-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: true as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 10,
              metrics: {
                input_tokens: 10,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'codex',
            contextWindowTokens: 400_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.sessionTracker.getSessionId).toHaveBeenCalledWith(
        'thread-001',
        'codex-cli',
        'gpt-5.4',
      );
      expect(ctx.repos.run.getLatestSessionId).toHaveBeenCalledWith('thread-001', 'codex-cli', {
        excludeCollaboration: true,
        modelName: 'gpt-5.4',
        reasoningEffort: null,
      });
      expect(cliRun).toHaveBeenCalledWith(
        expect.not.objectContaining({
          sessionId: expect.anything(),
        }),
      );
      const connector = ctx.channelRegistry.get('test-channel')!;
      expect(vi.mocked(connector.send).mock.calls).toEqual([
        ['ext-001', { body: 'Codex fresh result' }],
      ]);
    });

    it('restores sessions for resumable CLI providers and skips previous-context stuffing on resumed turns', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Resumed CLI output',
        sessionId: 'resumable-cli-session-new',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
        },
        isError: false,
      });

      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue(undefined);
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok('resumable-cli-session-old'));
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'resumable-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: true as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 100,
              metrics: {
                input_tokens: 100,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'resumable-cli',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.sessionTracker.getSessionId).toHaveBeenCalledWith(
        'thread-001',
        'resumable-cli',
        'claude-sonnet-4-20250514',
      );
      expect(ctx.repos.run.getLatestSessionId).toHaveBeenCalledWith('thread-001', 'resumable-cli', {
        excludeCollaboration: true,
        modelName: 'claude-sonnet-4-20250514',
        reasoningEffort: null,
      });
      expect(cliRun).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: 'thread-001',
          sessionId: 'resumable-cli-session-old',
        }),
      );
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: 'resumable-cli-session-old',
        }),
      );
      expect(ctx.contextAssembler.assemble).not.toHaveBeenCalled();
      expect(ctx.observability.observe).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'retriever', name: 'previous-context' }),
        expect.any(Function),
      );
    });

    it('persists returned session ids from resumable CLI providers', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'CLI output',
        sessionId: 'resumable-cli-session-123',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
        },
        isError: false,
      });

      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'resumable-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: true as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 10,
              metrics: {
                input_tokens: 10,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'resumable-cli',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'resumable-cli-session-123',
        'resumable-cli',
        'claude-sonnet-4-20250514',
      );
      expect(ctx.repos.run.updateSessionId).toHaveBeenCalledWith(
        expect.any(String),
        'resumable-cli-session-123',
      );
    });

    it('does not persist resumable CLI session ids for A2A tasks', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'A2A worker output',
        sessionId: 'resumable-cli-a2a-session',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
        },
        isError: false,
      });
      (ctx.repos as any).a2aTask = makeA2ATaskRepoMock();
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('source-thread-session');
      vi.mocked(ctx.repos.run.getLatestSessionId).mockReturnValue(ok('db-source-thread-session'));
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'resumable-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: true as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 10,
              metrics: {
                input_tokens: 10,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'resumable-cli',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        }),
      } as any;

      const item = makeQueueItem({
        type: 'collaboration',
        payload: {
          personaId: 'persona-001',
          kind: 'a2a_task',
          taskId: 'a2a-task-1',
          content: 'Run delegated work',
        },
      });

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      expect(cliRun).toHaveBeenCalledWith(
        expect.not.objectContaining({
          sessionId: expect.anything(),
        }),
      );
      expect(ctx.repos.run.getLatestSessionId).not.toHaveBeenCalled();
      expect(ctx.sessionTracker.setSessionId).not.toHaveBeenCalled();
      expect(ctx.repos.run.updateSessionId).not.toHaveBeenCalled();
      expect((ctx.repos as any).a2aTask.markCompleted).toHaveBeenCalledWith(
        'a2a-task-1',
        'A2A worker output',
      );
      // Context isolation: no source-thread summary / recent messages / image replay.
      expect(ctx.contextAssembler.assemble).not.toHaveBeenCalled();
      expect(ctx.observability.observe).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'retriever', name: 'previous-context' }),
        expect.any(Function),
      );
    });

    describe('A2A lifecycle', () => {
      const a2aItem = (overrides: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) =>
        makeQueueItem({
          type: 'collaboration',
          payload: {
            personaId: 'persona-001',
            kind: 'a2a_task',
            taskId: 'a2a-task-x',
            content: 'Do the thing',
            ...payload,
          },
          ...overrides,
        });

      const useFailingSdkProvider = (): void => {
        ctx.providerRegistry = {
          getDefault: vi.fn().mockReturnValue({
            provider: {
              name: 'failing-cli',
              createExecutionStrategy: () => ({
                type: 'cli' as const,
                supportsSessionResumption: false as const,
                run: vi.fn().mockRejectedValue(new Error('boom')),
              }),
              prepareBackgroundInvocation: vi.fn(),
              parseBackgroundResult: vi.fn(),
              estimateContextUsage: vi.fn().mockReturnValue({ inputTokens: 0, metrics: {} }),
            },
            config: makeAgentRunnerProviderConfig(),
          }),
        } as any;
      };

      it.each(['completed', 'failed', 'canceled'])(
        'skips a %s task with ok and does not run',
        async (state) => {
          (ctx.repos as any).a2aTask = makeA2ATaskRepoMock({}, state);
          const result = await runner.run(a2aItem());
          expect(result.isOk()).toBe(true);
          expect(ctx.repos.run.insert).not.toHaveBeenCalled();
          expect((ctx.repos as any).a2aTask.tryAdmit).not.toHaveBeenCalled();
        },
      );

      it('skips a missing task with ok', async () => {
        (ctx.repos as any).a2aTask = makeA2ATaskRepoMock({
          findById: vi.fn().mockReturnValue(ok(null)),
        });
        const result = await runner.run(a2aItem());
        expect(result.isOk()).toBe(true);
        expect(ctx.repos.run.insert).not.toHaveBeenCalled();
      });

      it('defers with QueueDeferral when admission says wait', async () => {
        (ctx.repos as any).a2aTask = makeA2ATaskRepoMock({
          tryAdmit: vi.fn().mockReturnValue(ok('wait')),
        });
        const result = await runner.run(a2aItem());
        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr()).toBeInstanceOf(QueueDeferral);
        expect(ctx.repos.run.insert).not.toHaveBeenCalled();
        expect((ctx.repos as any).a2aTask.tryAdmit).toHaveBeenCalledWith('a2a-task-x', 1);
      });

      it('leaves the task non-terminal on a non-final execution failure', async () => {
        const repo = makeA2ATaskRepoMock({}, 'working');
        (ctx.repos as any).a2aTask = repo;
        useFailingSdkProvider();
        const result = await runner.run(a2aItem({ attempts: 0, maxAttempts: 3 }));
        expect(result.isErr()).toBe(true);
        expect(repo.markFailed).not.toHaveBeenCalled();
      });

      it('marks the task failed on a final execution failure', async () => {
        const repo = makeA2ATaskRepoMock({}, 'working');
        (ctx.repos as any).a2aTask = repo;
        useFailingSdkProvider();
        const result = await runner.run(a2aItem({ attempts: 2, maxAttempts: 3 }));
        expect(result.isErr()).toBe(true);
        expect(repo.markFailed).toHaveBeenCalledWith('a2a-task-x', 'EXECUTION_ERROR', expect.any(String));
      });

      it('returns ok (no retry) when the task was canceled during the run', async () => {
        const findById = vi
          .fn()
          .mockReturnValueOnce(ok({ id: 'a2a-task-x', state: 'working', target_persona: 'TestBot' }))
          .mockReturnValue(ok({ id: 'a2a-task-x', state: 'canceled', target_persona: 'TestBot' }));
        const repo = makeA2ATaskRepoMock({ findById }, 'working');
        (ctx.repos as any).a2aTask = repo;
        useFailingSdkProvider();
        const result = await runner.run(a2aItem({ attempts: 2, maxAttempts: 3 }));
        expect(result.isOk()).toBe(true);
        expect(repo.markFailed).not.toHaveBeenCalled();
      });

      it('fails a task immediately (config error) when the persona is missing', async () => {
        const repo = makeA2ATaskRepoMock({}, 'submitted');
        (ctx.repos as any).a2aTask = repo;
        vi.mocked(ctx.repos.persona.findById).mockReturnValue(ok(null) as any);
        const result = await runner.run(a2aItem({ attempts: 0, maxAttempts: 3 }));
        expect(result.isErr()).toBe(true);
        expect(repo.markFailed).toHaveBeenCalledWith('a2a-task-x', 'PERSONA_NOT_FOUND', expect.any(String));
        // A retry then sees a terminal task and is a no-op.
        (ctx.repos as any).a2aTask = makeA2ATaskRepoMock({}, 'failed');
        expect((await runner.run(a2aItem({ attempts: 1, maxAttempts: 3 }))).isOk()).toBe(true);
      });

      it('aborts an in-flight run via abortA2ATask', async () => {
        const repo = makeA2ATaskRepoMock({}, 'working');
        (ctx.repos as any).a2aTask = repo;
        let started!: () => void;
        const startedP = new Promise<void>((r) => (started = r));
        ctx.providerRegistry = {
          getDefault: vi.fn().mockReturnValue({
            provider: {
              name: 'hang-cli',
              createExecutionStrategy: () => ({
                type: 'cli' as const,
                supportsSessionResumption: false as const,
                run: vi.fn().mockImplementation(() => {
                  started();
                  return new Promise(() => {});
                }),
              }),
              prepareBackgroundInvocation: vi.fn(),
              parseBackgroundResult: vi.fn(),
              estimateContextUsage: vi.fn().mockReturnValue({ inputTokens: 0, metrics: {} }),
            },
            config: makeAgentRunnerProviderConfig(),
          }),
        } as any;
        const running = runner.run(a2aItem({ attempts: 2, maxAttempts: 3 }));
        await startedP;
        // Cancellation flips the task state, then aborts the run.
        repo.findById.mockReturnValue(ok({ id: 'a2a-task-x', state: 'canceled', target_persona: 'TestBot' }));
        expect(runner.abortA2ATask('a2a-task-x')).toBe(true);
        const result = await running;
        expect(result.isOk()).toBe(true);
        expect(repo.markFailed).not.toHaveBeenCalled();
        expect(runner.abortA2ATask('a2a-task-x')).toBe(false);
      });
    });

    it('ignores source-thread provider affinity for A2A tasks and uses the delegated persona provider', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Wrong provider output',
        sessionId: undefined,
        usage: {
          inputTokens: 10,
          outputTokens: 5,
        },
        isError: false,
      });
      (ctx.repos as any).a2aTask = makeA2ATaskRepoMock();
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-6',
            provider: 'claude-code',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a delegated Claude worker.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        } as any),
      );
      vi.mocked(ctx.repos.run.getLatestProviderName).mockReturnValue(ok('codex-cli'));
      const getProvider = vi.fn().mockImplementation((name: string) => {
        if (name === 'codex-cli') {
          return {
            provider: {
              name: 'codex-cli',
              createExecutionStrategy: () => ({
                type: 'cli' as const,
                supportsSessionResumption: true as const,
                run: cliRun,
              }),
              prepareBackgroundInvocation: vi.fn(),
              parseBackgroundResult: vi.fn(),
              estimateContextUsage: vi.fn().mockReturnValue({
                inputTokens: 10,
                metrics: {
                  input_tokens: 10,
                },
              }),
            },
            config: makeAgentRunnerProviderConfig({
              command: 'codex',
              contextWindowTokens: 400_000,
              contextManagement: makeContextManagement({
                triggerMetric: 'input_tokens',
                thresholdRatio: 0.8,
              }),
            }),
          };
        }
        return {
          provider: {
            name: 'claude-code',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: () => makeProviderStream(),
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: {
                cache_read_input_tokens: 0,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig(),
        };
      });
      ctx.providerRegistry = {
        get: getProvider,
        getDefault: vi.fn().mockImplementation((preferred: string[]) => {
          for (const name of preferred) {
            const entry = getProvider(name);
            if (entry) return entry;
          }
          return undefined;
        }),
      } as any;

      const item = makeQueueItem({
        type: 'collaboration',
        payload: {
          personaId: 'persona-001',
          kind: 'a2a_task',
          taskId: 'a2a-task-2',
          content: 'Fetch Jira and Confluence context',
        },
      });

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      expect(cliRun).not.toHaveBeenCalled();
      expect(ctx.repos.run.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_name: 'claude-code',
        }),
      );
      expect((ctx.repos as any).a2aTask.markCompleted).toHaveBeenCalledWith(
        'a2a-task-2',
        'Hello from the agent!',
      );
    });

    it('ignores collaboration runs when selecting provider affinity for normal messages', async () => {
      vi.mocked(ctx.repos.run.getLatestProviderName).mockImplementation(
        (_threadId: string, options?: { excludeCollaboration?: boolean }) =>
          ok(options?.excludeCollaboration ? null : 'codex-cli'),
      );
      const getDefault = vi.fn().mockReturnValue({
        provider: {
          name: 'claude-code',
          createExecutionStrategy: () => ({
            type: 'sdk' as const,
            supportsSessionResumption: true as const,
            run: () => makeProviderStream(),
          }),
          prepareBackgroundInvocation: vi.fn(),
          parseBackgroundResult: vi.fn(),
          estimateContextUsage: vi.fn().mockReturnValue({
            inputTokens: 0,
            metrics: {
              cache_read_input_tokens: 0,
            },
          }),
        },
        config: makeAgentRunnerProviderConfig(),
      });
      ctx.providerRegistry = {
        get: vi.fn().mockReturnValue(undefined),
        getDefault,
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.repos.run.getLatestProviderName).toHaveBeenCalledWith('thread-001', {
        excludeCollaboration: true,
      });
      expect(getDefault).toHaveBeenCalledWith(['claude-code']);
    });
  });

  // -------------------------------------------------------------------------
  // Agent error handling
  // -------------------------------------------------------------------------

  describe('agent error handling', () => {
    it('marks the run failed when root observation setup throws before invoking the callback', async () => {
      const observabilityError = new Error('observability failed before callback');
      vi.mocked(ctx.observability.observe).mockImplementationOnce(async () => {
        throw observabilityError;
      });

      const result = await runner.run(makeQueueItem());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr()).toBe(observabilityError);
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: 'observability failed before callback' }),
      );
    });

    it('retries once without resume when a resumed session fails before any events', async () => {
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('stale-session');
      mockQuery
        .mockImplementationOnce(() => {
          throw new Error('Session not found');
        })
        .mockReturnValueOnce(makeAgentStream());
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      expect(mockQuery).toHaveBeenCalledTimes(2);
      const firstCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      const secondCall = mockQuery.mock.calls[1]![0] as { options: { resume?: string } };
      expect(firstCall.options.resume).toBe('stale-session');
      expect(secondCall.options.resume).toBeUndefined();
      expect(ctx.sessionTracker.rotateSession).toHaveBeenCalledWith('thread-001');
      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'session-abc-123',
        'claude-code',
        'claude-sonnet-4-20250514',
      );
      expect(
        vi
          .mocked(ctx.observability.observe)
          .mock.calls.filter(([input]) => input.type === 'generation'),
      ).toHaveLength(2);
    });

    it('retries stale sessions for queued voice-channel messages while redacting observations', async () => {
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'voice-external-id',
        } as any),
      );
      vi.mocked(ctx.repos.channel.findById).mockReturnValue(
        ok({ id: 'chan-001', name: 'test-channel', type: 'voice' } as any),
      );
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('stale-voice-session');
      mockQuery
        .mockImplementationOnce(() => {
          throw new Error('Session not found: VOICE_STALE_PROVIDER_ERROR_SENTINEL');
        })
        .mockReturnValueOnce(makeAgentStream());

      const result = await runner.run(
        makeQueueItem({
          payload: { personaId: 'persona-001', content: 'VOICE_STALE_PROMPT_SENTINEL' },
        }),
      );

      expect(result.isOk()).toBe(true);
      expect(mockQuery).toHaveBeenCalledTimes(2);
      const firstCall = mockQuery.mock.calls[0]![0] as { options: { resume?: string } };
      const secondCall = mockQuery.mock.calls[1]![0] as { options: { resume?: string } };
      expect(firstCall.options.resume).toBe('stale-voice-session');
      expect(secondCall.options.resume).toBeUndefined();
      expect(ctx.sessionTracker.rotateSession).toHaveBeenCalledWith('thread-001');
      expect(ctx.sessionTracker.setSessionId).toHaveBeenCalledWith(
        'thread-001',
        'session-abc-123',
        'claude-code',
        'claude-sonnet-4-20250514',
      );
      expect(JSON.stringify(ctx.observability.observe.mock.calls)).not.toContain(
        'VOICE_STALE_PROMPT_SENTINEL',
      );
      const serializedWarnings = JSON.stringify(ctx.logger.warn.mock.calls);
      expect(serializedWarnings).not.toContain('VOICE_STALE_PROVIDER_ERROR_SENTINEL');
      expect(serializedWarnings).not.toContain('stale-voice-session');
      expect(ctx.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: expect.any(String),
          threadId: 'thread-001',
          voice: true,
          errorCategory: 'unknown',
        }),
        'agent-sdk: resumed session failed before any events, retrying fresh session',
      );
    });

    it('updates run to failed on agent error and clears typing interval', async () => {
      mockQuery.mockImplementation(() => {
        throw new Error('Agent SDK crash');
      });
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().name).toBe('AgentQueryAttemptError');
      expect(result._unsafeUnwrapErr().message).toContain('Agent SDK crash');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: 'Agent SDK crash' }),
      );
    });

    it('preserves ordinary provider errors for queued voice-channel messages while sanitizing observations', async () => {
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(
        ok({
          id: 'thread-001',
          channel_id: 'chan-001',
          external_id: 'voice-external-id',
        } as any),
      );
      vi.mocked(ctx.repos.channel.findById).mockReturnValue(
        ok({ id: 'chan-001', name: 'test-channel', type: 'voice' } as any),
      );
      const providerError = 'QUEUED_VOICE_PROVIDER_ERROR';
      mockQuery.mockImplementation(() => {
        throw new Error(providerError);
      });

      const result = await runner.run(
        makeQueueItem({
          payload: { personaId: 'persona-001', content: 'VOICE_ERROR_PROMPT_SENTINEL' },
        }),
      );

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain(providerError);
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: expect.stringContaining(providerError) }),
      );
      expect(JSON.stringify(ctx.observability.observe.mock.calls)).not.toContain(
        'VOICE_ERROR_PROMPT_SENTINEL',
      );
      expect(JSON.stringify(ctx.logger.error.mock.calls)).not.toContain(
        'VOICE_ERROR_PROMPT_SENTINEL',
      );
    });

    it('does not use sdk stale-session retry path for resumable CLI failures', async () => {
      const cliRun = vi.fn().mockRejectedValue(new Error('Session not found'));
      vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('resumable-cli-session-old');
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'resumable-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: true as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 10,
              metrics: {
                input_tokens: 10,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'resumable-cli',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        }),
      } as any;

      const result = await runner.run(makeQueueItem());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('Session not found');
      expect(cliRun).toHaveBeenCalledTimes(1);
      expect(ctx.sessionTracker.rotateSession).not.toHaveBeenCalled();
    });

    it('returns error when channel send fails', async () => {
      const connector = ctx.channelRegistry.get('test-channel')!;
      vi.mocked(connector.send).mockResolvedValue(
        err(new Error('Telegram API 429: rate limited') as any),
      );
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('channel send failed');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: expect.stringContaining('channel send failed') }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Timeout behavior
  // -------------------------------------------------------------------------

  describe('query timeout', () => {
    it('rejects with timeout error when agent query hangs', async () => {
      // Use a very short timeout (200ms) to test the timeout mechanism.
      const shortRunner = new AgentRunner(ctx, { queryTimeoutMs: 200 });

      async function* hangingStream() {
        yield {
          type: 'assistant',
          message: { content: [{ text: 'partial' }] },
        };
        // Never yields a result — simulates indefinite hang
        await new Promise(() => {});
      }

      mockQuery.mockReturnValue(hangingStream());
      const item = makeQueueItem();

      const result = await shortRunner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('timed out after');
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({ error: expect.stringContaining('timed out') }),
      );
    }, 10_000);

    it('aborts the active iterator instance when an sdk query times out', async () => {
      const shortRunner = new AgentRunner(ctx, { queryTimeoutMs: 50 });
      const activeReturn = vi.fn().mockResolvedValue({ done: true, value: undefined });
      const strayReturn = vi.fn().mockResolvedValue({ done: true, value: undefined });
      let iteratorCount = 0;

      const hangingIterable: AsyncIterable<{ type: 'text'; content: string }> = {
        [Symbol.asyncIterator]() {
          iteratorCount += 1;
          const returnSpy = iteratorCount === 1 ? activeReturn : strayReturn;

          return {
            next: () => new Promise<IteratorResult<{ type: 'text'; content: string }>>(() => {}),
            return: returnSpy,
            [Symbol.asyncIterator]() {
              return this;
            },
          };
        },
      };

      ctx.config.agentRunner.defaultProvider = 'test-sdk';
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'test-sdk',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: () => hangingIterable,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: {
                input_tokens: 0,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'test-sdk',
            contextWindowTokens: 1000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
            }),
          }),
        }),
      } as any;

      const result = await shortRunner.run(makeQueueItem());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('timed out after');
      expect(activeReturn).toHaveBeenCalledTimes(1);
      expect(strayReturn).not.toHaveBeenCalled();
    }, 10_000);

    it('does not reject when query completes within the timeout', async () => {
      mockQuery.mockReturnValue(makeAgentStream());
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
    });

    it('uses the 10 minute default timeout for queries', async () => {
      const runSpy = vi.fn(() => makeProviderStream());
      ctx.config.agentRunner.defaultProvider = 'timeout-sdk';
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'timeout-sdk',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: runSpy,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: {
                input_tokens: 0,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'timeout-sdk',
            contextWindowTokens: 1000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
            }),
          }),
        }),
      } as any;

      await runner.run(makeQueueItem());

      const queryCall = runSpy.mock.calls[0]![0] as { timeoutMs: number };

      expect(queryCall.timeoutMs).toBe(10 * 60 * 1000);
    });

    it('uses the persona queryTimeoutMinutes override when provided', async () => {
      const runSpy = vi.fn(() => makeProviderStream());
      ctx.config.agentRunner.defaultProvider = 'timeout-sdk';
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'timeout-sdk',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: runSpy,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: {
                input_tokens: 0,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'timeout-sdk',
            contextWindowTokens: 1000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
            }),
          }),
        }),
      } as any;
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
            queryTimeoutMinutes: 45,
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        }),
      );

      await runner.run(makeQueueItem());

      const queryCall = runSpy.mock.calls[0]![0] as { timeoutMs: number };

      expect(queryCall.timeoutMs).toBe(45 * 60 * 1000);
    });

    function registryWith(providerExtra: Record<string, unknown>) {
      return {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'timeout-sdk',
            ...providerExtra,
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: vi.fn(() => makeProviderStream()),
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: { input_tokens: 0 },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'timeout-sdk',
            contextWindowTokens: 1000,
            contextManagement: makeContextManagement({ triggerMetric: 'input_tokens' }),
          }),
        }),
      } as any;
    }

    it('registers the run deadline from the query timeout with the bridge', async () => {
      ctx.config.agentRunner.defaultProvider = 'timeout-sdk';
      ctx.providerRegistry = registryWith({});
      const before = Date.now();
      await runner.run(makeQueueItem());
      const after = Date.now();
      const auth = ctx.hostToolsBridge.registerRunAuthentication.mock.calls[0]?.[0] as {
        runDeadline?: number;
        toolWaitSupported?: boolean;
      };
      expect(auth.runDeadline).toBeGreaterThanOrEqual(before + 10 * 60 * 1000);
      expect(auth.runDeadline).toBeLessThanOrEqual(after + 10 * 60 * 1000);
      expect(auth.toolWaitSupported).toBeUndefined();
    });

    it('marks tool waits as supported when the provider honours the MCP server timeout', async () => {
      ctx.config.agentRunner.defaultProvider = 'timeout-sdk';
      ctx.providerRegistry = registryWith({ honorsMcpServerTimeout: true });
      await runner.run(makeQueueItem());
      const auth = ctx.hostToolsBridge.registerRunAuthentication.mock.calls[0]?.[0] as {
        toolWaitSupported?: boolean;
      };
      expect(auth.toolWaitSupported).toBe(true);
    });

    it('calls return() on the active iterator when timeout fires on a slow-resolving stream', async () => {
      // Use a very short timeout so the test is fast.
      const shortRunner = new AgentRunner(ctx, { queryTimeoutMs: 50 });

      const returnSpy = vi.fn().mockResolvedValue({ done: true, value: undefined });

      // Iterator that emits one event immediately then stalls on the second next() call.
      let callCount = 0;
      const slowIterable: AsyncIterable<{ type: 'text'; content: string }> = {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<{ type: 'text'; content: string }>> {
              callCount += 1;
              if (callCount === 1) {
                // Emit one event so the iterator is "active"
                return Promise.resolve({
                  done: false,
                  value: { type: 'text', content: 'partial' },
                });
              }
              // Stall indefinitely — simulates a slow provider
              return new Promise(() => {});
            },
            return: returnSpy,
          };
        },
      };

      ctx.config.agentRunner.defaultProvider = 'slow-sdk';
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'slow-sdk',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: true as const,
              run: () => slowIterable,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 0,
              metrics: {
                input_tokens: 0,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'slow-sdk',
            contextWindowTokens: 1000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
            }),
          }),
        }),
      } as any;

      const result = await shortRunner.run(makeQueueItem());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('timed out after');
      // The P1 fix: return() must be called exactly once on the active iterator
      expect(returnSpy).toHaveBeenCalledTimes(1);
    }, 10_000);
  });

  // -------------------------------------------------------------------------
  // Provider-related error paths
  // -------------------------------------------------------------------------

  describe('provider error paths', () => {
    it('returns error gracefully when no default provider is configured', async () => {
      ctx.providerRegistry = {
        get: vi.fn().mockReturnValue(undefined),
        getDefault: vi.fn().mockReturnValue(undefined),
      } as any;
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain(
        'No enabled agent runner provider is configured',
      );
      expect(ctx.repos.run.insert).not.toHaveBeenCalled();
      expect(ctx.repos.run.updateStatus).not.toHaveBeenCalled();
    });

    it('wraps mid-stream error as AgentQueryAttemptError with sawEvents=true and does not retry', async () => {
      // Stream that emits one text event then throws — sawEvents will be true.
      // Because sawEvents=true, shouldRetryFreshSession returns false and the error
      // propagates all the way out (run() returns err).
      async function* streamThatThrowsMidway() {
        yield {
          type: 'assistant',
          message: { content: [{ text: 'partial output' }] },
        };
        // Throw after emitting at least one event
        throw new Error('upstream connection reset mid-stream');
      }

      mockQuery.mockReturnValue(streamThatThrowsMidway());
      const item = makeQueueItem();

      const result = await runner.run(item);

      // Should fail — mid-stream errors with sawEvents=true are not retried
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('upstream connection reset mid-stream');
      // Must NOT have retried (query called exactly once)
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
        expect.any(String),
        'failed',
        expect.objectContaining({
          error: expect.stringContaining('upstream connection reset mid-stream'),
        }),
      );
    });

    it('completes without error when provider returns all-zero usage tokens', async () => {
      // Attach a context roller to verify it is correctly skipped when rawMetric is 0.
      ctx.contextRoller = {
        summarizerNameFor: (name: string | undefined) => name,
        checkAndRotate: vi.fn().mockResolvedValue(undefined),
      } as any;

      async function* zeroUsageStream() {
        yield {
          type: 'assistant',
          message: { content: [{ text: 'response' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'response',
          session_id: 'session-zero',
          total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(zeroUsageStream());
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      // Token persistence should still be called with zeros
      expect(ctx.repos.run.updateTokens).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ input_tokens: 0, output_tokens: 0, cost_usd: 0 }),
      );
      // Context roller must NOT be invoked when rawMetric is 0
      expect(ctx.contextRoller!.checkAndRotate).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Channel context injection into system prompt
  // -------------------------------------------------------------------------

  describe('channel context in system prompt', () => {
    it('includes available channels and current channel in system prompt', async () => {
      const item = makeQueueItem();

      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
      const systemPrompt = queryCall.options.systemPrompt;

      expect(systemPrompt).toContain('Available channels for channel_send tool:');
      expect(systemPrompt).toContain('test-channel (current thread)');
      expect(systemPrompt).toContain('other-channel');
      expect(systemPrompt).toContain('When sending messages, use channelId: "test-channel".');
    });

    it('lists channels without current marker when thread has no channel', async () => {
      vi.mocked(ctx.repos.thread.findById).mockReturnValue(ok(null));
      const item = makeQueueItem();

      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
      const systemPrompt = queryCall.options.systemPrompt;

      expect(systemPrompt).toContain('Available channels for channel_send tool:');
      expect(systemPrompt).toContain('  - test-channel');
      expect(systemPrompt).not.toContain('(current thread)');
      expect(systemPrompt).not.toContain('When sending messages');
    });

    it('still includes persona system prompt alongside channel context', async () => {
      const item = makeQueueItem();

      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
      const systemPrompt = queryCall.options.systemPrompt;

      expect(systemPrompt).toContain('You are a test bot.');
      expect(systemPrompt).toContain('Available channels');
    });

    describe('pinned scripts', () => {
      function setupScripts(allow: string[]): ReturnType<typeof vi.fn> {
        (runner as any).ctx.toolInstructions = new Map([['script.run', '## Script Run\n\nRun scripts.']]);
        const pinnedPromptBlock = vi.fn(() => '### Pinned scripts\n- `agenda` (no input): Agenda.');
        (runner as any).ctx.scriptService = { pinnedPromptBlock };
        const loader = (runner as any).ctx.personaLoader;
        loader.getByName.mockImplementation(() =>
          ok({
            config: { name: 'main', model: 'claude-sonnet-4-20250514', skills: [], capabilities: { allow: [] } },
            systemPromptContent: 'You are a test bot.',
            resolvedCapabilities: { allow, requireApproval: [] },
          }),
        );
        return pinnedPromptBlock;
      }

      it('appends the pinned scripts to the script_run instructions', async () => {
        const block = setupScripts(['script.run:*']);
        await runner.run(makeQueueItem());
        const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
        expect(block).toHaveBeenCalled();
        expect(queryCall.options.systemPrompt).toContain(
          '## Script Run\n\nRun scripts.\n\n### Pinned scripts\n- `agenda` (no input): Agenda.',
        );
      });

      it('adds no block when the persona cannot run scripts', async () => {
        const block = setupScripts([]);
        await runner.run(makeQueueItem());
        const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
        expect(block).not.toHaveBeenCalled();
        expect(queryCall.options.systemPrompt).not.toContain('Pinned scripts');
      });
    });

    describe('persona roster', () => {
      function setupRoster(allow: string[]): void {
        (runner as any).ctx.toolInstructions = new Map([
          ['persona.send', '## Persona Delegation\n\nDelegate things.'],
        ]);
        const personas: Record<string, any> = {
          main: {
            config: { name: 'main', model: 'claude-sonnet-4-20250514', skills: [], capabilities: { allow: [] } },
            systemPromptContent: 'You are a test bot.',
            resolvedCapabilities: { allow, requireApproval: [] },
          },
          reviewer: {
            config: { name: 'reviewer', skills: [], capabilities: { allow: [] } },
            description: 'Reviews code for security issues',
            resolvedCapabilities: { allow: [], requireApproval: [] },
          },
        };
        const loader = (runner as any).ctx.personaLoader;
        loader.getByName.mockImplementation((name: string) => ok(personas[name] ?? personas.main));
        loader.listNames = vi.fn().mockReturnValue(['reviewer', 'main']);
      }

      it('appends the roster (excluding self) when persona_send is allowed', async () => {
        setupRoster(['persona.send:*']);
        await runner.run(makeQueueItem());
        const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
        const systemPrompt = queryCall.options.systemPrompt;
        expect(systemPrompt).toContain('## Persona Delegation');
        expect(systemPrompt).toContain('Available personas:\n- reviewer: Reviews code for security issues');
        expect(systemPrompt).not.toContain('- main:');
      });

      it('lists only scoped delegation targets in the roster', async () => {
        setupRoster(['persona.send:nobody']);
        await runner.run(makeQueueItem());
        const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
        const systemPrompt = queryCall.options.systemPrompt;
        expect(systemPrompt).toContain('## Persona Delegation');
        expect(systemPrompt).toContain('Available personas: none');
        expect(systemPrompt).not.toContain('- reviewer:');

        mockQuery.mockClear();
        setupRoster(['persona.send:reviewer']);
        await runner.run(makeQueueItem());
        const scoped = (mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } }).options.systemPrompt;
        expect(scoped).toContain('Available personas:\n- reviewer: Reviews code for security issues');
      });

      it('omits the roster when persona_send is not allowed', async () => {
        setupRoster(['memory.access']);
        await runner.run(makeQueueItem());
        const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
        expect(queryCall.options.systemPrompt).not.toContain('Available personas:');
        expect(queryCall.options.systemPrompt).not.toContain('Persona Delegation');
      });
    });

    it('keeps the system prompt identical between turns and grows only the end of the prompt', async () => {
      const turn1History = '## Prior-conversation state (read-only)\n\n### Recent Messages\n\n[previous turn, user]: q0\n[previous turn, agent]: a0';
      const turn2History = `${turn1History}\n[previous turn, user]: q1\n[previous turn, agent]: a1`;
      const assemble = vi.mocked(ctx.contextAssembler.assemble);
      const assembled = (text: string) => ({
        text,
        summaryFound: false,
        recentMessageCount: 2,
        charCount: text.length,
      });

      assemble.mockReturnValueOnce(assembled(turn1History));
      await runner.run(makeQueueItem());
      assemble.mockReturnValueOnce(assembled(turn2History));
      await runner.run(makeQueueItem());

      const [first, second] = mockQuery.mock.calls.map(
        (call) => call[0] as { prompt: string; options: { systemPrompt: string } },
      );

      // Nothing that changes per turn lives in the system prompt.
      expect(second!.options.systemPrompt).toBe(first!.options.systemPrompt);
      expect(first!.options.systemPrompt).not.toContain('[previous turn');
      expect(first!.options.systemPrompt).not.toContain('Current time:');

      // The history block opens the live prompt, and turn N+1 extends turn N
      // as a pure append: the whole of turn N's history is a prefix of turn N+1's.
      expect(first!.prompt.startsWith(turn1History)).toBe(true);
      expect(second!.prompt.startsWith(turn1History)).toBe(true);
      expect(second!.prompt.startsWith(turn2History)).toBe(true);

      // The new user message and the time context come last.
      expect(second!.prompt).toMatch(/## New user message\n\nHello agent\n\nCurrent time: between /);
    });

    describe('prefix-cache layout of the openai-compatible request', () => {
      // Renders what a chat template would see: the system prompt, then one block per
      // user message built by the real agent-cli mapping (buildChatPrompt, with
      // options.splitHistoryMessages on), including
      // the workspace instructions that the wrapper moves into the last message.
      interface Rendered {
        text: string;
        starts: number[];
      }
      interface PairRow {
        layout: string;
        scenario: string;
        prevLen: number;
        newLen: number;
        firstDiff: number;
        messageIndex: number;
        systemEnd: number;
        recentStart: number | undefined;
      }
      type CapturedInput = { systemPrompt: string; prompt: string; promptParts?: string[] };
      interface HistoryState {
        observations: string[];
        recent: string[];
      }

      function render(input: CapturedInput, cwd: string): Rendered {
        const workspace = [`Local command execution. Working directory: "${cwd}".`];
        const built =
          input.promptParts !== undefined
            ? buildChatPrompt(
                { prompt: input.prompt, promptParts: input.promptParts, splitHistoryMessages: true },
                workspace,
              )
            : input.prompt;
        const users = typeof built === 'string' ? [built] : built.map((m) => m.content);
        // Without parts the wrapper leaves the workspace lines in the system message.
        const system =
          input.promptParts !== undefined
            ? input.systemPrompt
            : `${input.systemPrompt}\n\n${workspace[0]}`;
        let text = '';
        const starts: number[] = [];
        for (const [role, content] of [
          ['system', system],
          ...users.map((u): [string, string] => ['user', u]),
        ] as Array<[string, string]>) {
          starts.push(text.length);
          text += `<|im_start|>${role}\n${content}<|im_end|>\n`;
        }
        return { text, starts };
      }

      function compare(scenario: string, layout: string, prev: Rendered, next: Rendered): PairRow {
        let firstDiff = 0;
        const max = Math.min(prev.text.length, next.text.length);
        while (firstDiff < max && prev.text[firstDiff] === next.text[firstDiff]) firstDiff++;
        let messageIndex = 0;
        next.starts.forEach((start, index) => {
          if (firstDiff >= start) messageIndex = index;
        });
        return {
          layout,
          scenario,
          prevLen: prev.text.length,
          newLen: next.text.length,
          firstDiff,
          messageIndex,
          systemEnd: next.starts[1] ?? next.text.length,
          recentStart: next.starts.length >= 4 ? next.starts[2] : undefined,
        };
      }

      function setup(providerType: string, state: HistoryState): CapturedInput[] {
        const captured: CapturedInput[] = [];
        const cliRun = vi.fn().mockImplementation((input: CapturedInput) => {
          captured.push(input);
          return Promise.resolve({
            output: 'ok',
            sessionId: undefined,
            usage: { inputTokens: 10, outputTokens: 1 },
            isError: false,
          });
        });
        ctx.contextRoller = {
          summarizerNameFor: (name: string | undefined) => name,
          checkAndRotate: vi.fn().mockResolvedValue(undefined),
        } as any;
        vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
          ok({
            config: {
              model: 'qwen',
              provider: 'openai-compatible',
              skills: [],
              capabilities: { allow: [] },
            },
            systemPromptContent: 'You are a cache test bot.',
            resolvedCapabilities: { allow: ['channel.send:*'], requireApproval: [] },
          } as any),
        );
        ctx.config.agentRunner.defaultProvider = 'openai-compatible';
        // The real assembler, fed from the mutable history state.
        const messageRows = () =>
          ok(
            state.recent.map((body, i) => ({
              id: `m${i}`,
              direction: i % 2 === 0 ? 'inbound' : 'outbound',
              content: JSON.stringify({ body }),
              created_at: 5000 + i,
            })),
          );
        ctx.contextAssembler = new ContextAssembler({
          memoryRepo: {
            findByThread: vi.fn().mockImplementation((_thread: string, type: string) =>
              ok(
                type === 'observation'
                  ? state.observations
                      .map((content, i) => ({
                        id: `o${i}`,
                        type,
                        content,
                        metadata: '{}',
                        created_at: 1000 + i,
                      }))
                      .reverse()
                  : [],
              ),
            ),
          } as any,
          messageRepo: {
            findLatestByThread: vi.fn().mockImplementation(messageRows),
            findLatestByThreadSince: vi.fn().mockImplementation(messageRows),
          } as any,
        });
        const entry = () => ({
          type: providerType,
          provider: {
            name: 'openai-compatible',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: false as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({ inputTokens: 10, metrics: {} }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'node',
            contextWindowTokens: 256_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.75,
            }),
          }),
        });
        ctx.providerRegistry = {
          get: vi.fn().mockImplementation(() => entry()),
          getDefault: vi.fn().mockImplementation(() => entry()),
        } as any;
        return captured;
      }

      function chat(content: string) {
        return makeQueueItem({ payload: { personaId: 'persona-001', content } });
      }

      function useChannel(name: string): void {
        vi.mocked(ctx.repos.channel.findById).mockReturnValue(
          ok({ id: 'chan-001', name, type: 'terminal' }) as any,
        );
      }

      const CHAT_CWD = '/data/threads/chat-thread';
      const SCHEDULE_CWD = '/data/threads/schedule-thread';

      async function scenarios(layout: string, providerType: string): Promise<PairRow[]> {
        const state: HistoryState = {
          observations: [Array.from({ length: 40 }, (_, i) => `obs line ${i}`).join('\n')],
          recent: ['q0', 'a0'],
        };
        const captured = setup(providerType, state);
        const out: PairRow[] = [];

        // (a) the same turn twice: only the time context may differ
        await runner.run(chat('Hello agent'));
        await runner.run(chat('Hello agent'));
        const [turn1, turn1Again] = captured.map((c) => render(c, CHAT_CWD)) as [Rendered, Rendered];
        const sameTurn = compare('a same turn again', layout, turn1, turn1Again);
        out.push({ ...sameTurn, recentStart: turn1.text.indexOf('Current time:') });

        // (b) a new user turn: Recent Messages grew, the log did not change
        state.recent.push('Hello agent', 'ok');
        await runner.run(chat('Second question'));
        const turn2 = render(captured.at(-1)!, CHAT_CWD);
        out.push(compare('b new user turn', layout, turn1, turn2));

        // (c) a context roll appended an observation and cleared the recent window
        state.observations.push(Array.from({ length: 300 }, (_, i) => `rolled ${i}`).join('\n'));
        state.recent = ['after roll'];
        await runner.run(chat('Third question'));
        const turn3 = render(captured.at(-1)!, CHAT_CWD);
        out.push(compare('c context roll', layout, turn2, turn3));

        // (d) a scheduled prompt on its own thread and channel, then a chat prompt
        useChannel('schedule-channel');
        await runner.run(makeQueueItem({ type: 'schedule' }));
        const scheduled = render(captured.at(-1)!, SCHEDULE_CWD);
        useChannel('test-channel');
        await runner.run(chat('Fourth question'));
        out.push(compare('d schedule -> chat', layout, scheduled, render(captured.at(-1)!, CHAT_CWD)));

        // (e) first chat, before any observation exists (preamble shares part 0)
        state.observations = [];
        state.recent = ['only message'];
        await runner.run(chat('Fifth question'));
        const noObs = render(captured.at(-1)!, CHAT_CWD);
        state.recent.push('another');
        await runner.run(chat('Sixth question'));
        out.push(compare('e no observation', layout, noObs, render(captured.at(-1)!, CHAT_CWD)));
        return out;
      }

      it('splits the live prompt, keeps the system message fixed and reports where requests diverge', async () => {
        const before = await scenarios('before', 'codex-cli');
        const after = await scenarios('after', 'openai-compatible');
        const [a, b, c, d, e] = after as [PairRow, PairRow, PairRow, PairRow, PairRow];

        // (a) nothing but the time context differs
        expect(a.firstDiff).toBeGreaterThanOrEqual(a.recentStart!);
        // (b) never inside the system message or the Observation Log
        expect(b.messageIndex).toBeGreaterThanOrEqual(2);
        // (c) inside the Observation Log message, and nowhere earlier
        expect(c.messageIndex).toBe(1);
        // (d) both system messages (different thread directories) are shared in full
        expect(d.firstDiff).toBeGreaterThanOrEqual(d.systemEnd);
        // (e) without observations the first user message holds preamble and Recent Messages
        expect(e.messageIndex).toBeGreaterThanOrEqual(1);
        // The old layout is what the test is meant to catch.
        expect(before[3]!.messageIndex).toBe(0);
        expect(before[1]!.messageIndex).toBe(1);

        // Only numbers are reported; no prompt text.
        const table = [...before, ...after].map(
          (r) =>
            `${r.layout.padEnd(6)} ${r.scenario.padEnd(20)} prevLen=${String(r.prevLen).padStart(6)} newLen=${String(r.newLen).padStart(6)} firstDiff=${String(r.firstDiff).padStart(6)} msgIndex=${r.messageIndex} systemEnd=${r.systemEnd}`,
        );
        console.info(`\n${table.join('\n')}\n`);
      });

      it('hands the same text over as one string and as parts, with framed channel context outside the system prompt', async () => {
        const captured = setup('openai-compatible', { observations: ['LOG'], recent: ['RECENT'] });
        await runner.run(chat('Hello agent'));
        const input = captured[0]!;
        expect(input.promptParts).toHaveLength(3);
        expect(input.systemPrompt).not.toContain('Available channels');
        expect(input.promptParts![0]).toContain('### Observation Log');
        expect(input.promptParts![1]).toMatch(/^### Recent Messages/);
        expect(input.promptParts![2]).toMatch(
          /^## New user message\n\nHello agent\n\nRuntime context \(from Talon, not from the user\):\nAvailable channels/,
        );
        expect(input.promptParts!.join('\n')).toBe(
          input.prompt.replace('\n\n## New user message', '\n## New user message'),
        );

        // A schedule has no history: one part, still marked as split, same system prompt.
        await runner.run(makeQueueItem({ type: 'schedule' }));
        expect(captured[1]!.promptParts).toHaveLength(1);
        expect(captured[1]!.systemPrompt).toBe(input.systemPrompt);
        expect(captured[1]!.prompt).toContain('This is a scheduled run.');
      });

      it('keeps the channel context in the system prompt and sends no parts for other providers', async () => {
        const captured = setup('codex-cli', { observations: ['LOG'], recent: ['RECENT'] });
        await runner.run(chat('Hello agent'));
        expect(captured[0]!.promptParts).toBeUndefined();
        expect(captured[0]!.systemPrompt).toContain('Available channels for channel_send tool:');
        expect(captured[0]!.prompt).not.toContain('Available channels');
        expect(captured[0]!.prompt).not.toContain('Runtime context');
      });
    });

    it('keeps the time context out of the system prompt so the prefix cache stays valid', async () => {
      await runner.run(makeQueueItem());

      const queryCall = mockQuery.mock.calls[0]![0] as {
        prompt: string;
        options: { systemPrompt: string };
      };

      expect(queryCall.options.systemPrompt).not.toContain('Current time:');
      expect(queryCall.prompt).toContain('Current time: between');
    });

    it('includes personalityContent between system prompt and channel context', async () => {
      // Override personaLoader to return a persona with personalityContent.
      (runner as any).ctx.personaLoader.getByName.mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          personalityContent: 'Be witty and concise.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'memory.access', 'schedule.manage'],
            requireApproval: [],
          },
        }),
      );

      const item = makeQueueItem();
      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as { options: { systemPrompt: string } };
      const systemPrompt = queryCall.options.systemPrompt;

      expect(systemPrompt).toContain('Be witty and concise.');
      // Verify ordering: system prompt → personality → channel context
      const sysIdx = systemPrompt.indexOf('You are a test bot.');
      const persIdx = systemPrompt.indexOf('Be witty and concise.');
      const chanIdx = systemPrompt.indexOf('Available channels');
      expect(sysIdx).toBeLessThan(persIdx);
      expect(persIdx).toBeLessThan(chanIdx);
    });
  });

  // -------------------------------------------------------------------------
  // Host-tools exposure when background agents are disabled
  // -------------------------------------------------------------------------

  describe('MCP allowedTools on providers that ignore it', () => {
    const WARNING =
      'provider does not enforce MCP allowedTools; these servers expose all their tools';

    function usePostgramSkill(allowedTools?: string[]): void {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: ['postgram'],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: { allow: [], requireApproval: [] },
        } as any),
      );
      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'postgram' },
          format: 'yaml',
          promptContents: ['Use Postgram.'],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'postgram',
              config: {
                transport: 'http',
                url: 'http://mcp-server:3100/mcp',
                ...(allowedTools ? { allowedTools } : {}),
              },
            },
          ],
          migrationPaths: [],
        },
      ];
    }

    it('warns when a foreground run hands allowedTools to claude-code', async () => {
      usePostgramSkill(['search', 'recall']);

      await runner.run(makeQueueItem());

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(ctx.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'claude-code', mcpServers: ['postgram'] }),
        WARNING,
      );
    });

    it('does not warn when the skill declares no allowedTools', async () => {
      usePostgramSkill();

      await runner.run(makeQueueItem());

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(ctx.logger.warn).not.toHaveBeenCalledWith(expect.anything(), WARNING);
    });
  });

  describe('background-agent tool exposure', () => {
    it('restricts native tools for OAuth MCP while preserving Talon and MCP tools', async () => {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: ['oauth-search'],
            capabilities: { allow: ['channel.send:*'] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*'],
            requireApproval: [],
          },
        } as any),
      );
      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'oauth-search' },
          format: 'yaml',
          promptContents: ['Search the connected source.'],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'privateSearch',
              config: {
                transport: 'http',
                url: 'https://mcp.example.test',
                auth: { kind: 'oauth2', tokenStore: 'oauth-search/privateSearch' },
              },
            },
          ],
          migrationPaths: [],
        },
      ];
      (ctx as any).oauthTokenStore = {
        materializeBearer: vi.fn().mockResolvedValue('oauth-access-token'),
      };

      await runner.run(makeQueueItem());

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any>; tools: string[] };
      };
      expect(queryCall.options.tools).toEqual(['WebSearch', 'WebFetch']);
      expect(queryCall.options.mcpServers.privateSearch).toEqual({
        type: 'http',
        url: 'https://mcp.example.test',
        headers: { Authorization: 'Bearer oauth-access-token' },
      });
      expect(queryCall.options.mcpServers.__talond_host_tools).toBeDefined();
      expect(queryCall.options.mcpServers.__talond_host_tools.env).not.toHaveProperty('HOME');
    });

    it('does not list background_agent in TALOND_ALLOWED_TOOLS when the manager is unavailable', async () => {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: [],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*', 'subagent.background'],
            requireApproval: [],
          },
        } as any),
      );

      const item = makeQueueItem();
      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      const allowedTools =
        queryCall.options.mcpServers.__talond_host_tools.env.TALOND_ALLOWED_TOOLS.split(',').filter(
          Boolean,
        );

      expect(allowedTools).toContain('channel_send');
      expect(allowedTools).not.toContain('background_agent');
    });

    it('injects the active generation traceparent into the host-tools MCP env', async () => {
      await runner.run(makeQueueItem());

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      expect(queryCall.options.mcpServers.__talond_host_tools.env.TALOND_TRACEPARENT).toBe(
        GENERATION_TRACEPARENT,
      );
      expect(queryCall.options.mcpServers.__talond_host_tools.command).toBe(process.execPath);
      expect(queryCall.options.mcpServers.__talond_host_tools.env).not.toHaveProperty('HOME');
    });

    it('injects the workspace root into the host-tools MCP env', async () => {
      await runner.run(makeQueueItem());

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      expect(queryCall.options.mcpServers.__talond_host_tools.env.TALOND_ALLOWED_HOST_ROOTS).toBe(
        '["/tmp/test-data/workspaces/thread-001"]',
      );
    });

    it('injects an in-process skill_load MCP server for SDK providers', async () => {
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'claude-sonnet-4-20250514',
            skills: ['brainstorming', 'empty'],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*'],
            requireApproval: [],
          },
        } as any),
      );

      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'brainstorming' },
          format: 'yaml',
          promptContents: ['Line 1', 'Line 2'],
          resolvedToolManifests: [],
          resolvedMcpServers: [],
          migrationPaths: [],
        },
        {
          manifest: { name: 'empty' },
          format: 'yaml',
          promptContents: [''],
          resolvedToolManifests: [],
          resolvedMcpServers: [],
          migrationPaths: [],
        },
      ];

      await runner.run(makeQueueItem());

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      expect(mockSdkTool).toHaveBeenCalledWith(
        'skill_load',
        expect.stringContaining('Load the full instructions for a Talon persona skill'),
        expect.any(Object),
        expect.any(Function),
      );
      expect(mockCreateSdkMcpServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: '__talond_skill_loader',
          tools: expect.any(Array),
        }),
      );
      expect(queryCall.options.mcpServers.__talond_skill_loader).toBe(
        mockCreateSdkMcpServer.mock.results[0]?.value,
      );

      const toolDefinition = mockSdkTool.mock.results[0]?.value as {
        handler: (args: { name: string }) => Promise<{
          content: Array<{ type: 'text'; text: string }>;
          isError?: boolean;
        }>;
      };
      expect(toolDefinition).toBeDefined();
      await expect(toolDefinition.handler({ name: 'brainstorming' })).resolves.toEqual({
        content: [{ type: 'text', text: 'Line 1\nLine 2' }],
      });
      await expect(toolDefinition.handler({ name: 'missing' })).resolves.toEqual({
        content: [
          {
            type: 'text',
            text: 'Error: Talon persona skill "missing" not found. Available Talon persona skills: brainstorming, empty',
          },
        ],
        isError: true,
      });
    });

    it('injects the skill_load stdio MCP server for CLI providers when skills are available', async () => {
      const cliRun = vi.fn().mockResolvedValue({
        output: 'Gemini result',
        sessionId: undefined,
        usage: {
          inputTokens: 500_000,
          outputTokens: 120,
        },
        isError: false,
      });

      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
        ok({
          config: {
            model: 'gemini-2.5-pro',
            provider: 'gemini-cli',
            skills: ['brainstorming'],
            capabilities: { allow: [] },
          },
          systemPromptContent: 'You are a Gemini test bot.',
          resolvedCapabilities: {
            allow: ['channel.send:*'],
            requireApproval: [],
          },
        } as any),
      );
      ctx.config.agentRunner.defaultProvider = 'gemini-cli';
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'gemini-cli',
            skillLoaderTransport: 'stdio' as const,
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: false as const,
              run: cliRun,
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({
              inputTokens: 500_000,
              metrics: {
                input_tokens: 500_000,
              },
            }),
          },
          config: makeAgentRunnerProviderConfig({
            command: 'gemini',
            contextWindowTokens: 1_000_000,
            contextManagement: makeContextManagement({
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.8,
            }),
          }),
        }),
      } as any;
      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'brainstorming' },
          format: 'yaml',
          promptContents: ['Line 1', 'Line 2'],
          resolvedToolManifests: [],
          resolvedMcpServers: [],
          migrationPaths: [],
        },
      ];

      await runner.run(makeQueueItem());

      const queryInput = cliRun.mock.calls[0]?.[0] as {
        mcpServers: Record<string, any>;
      };

      // Long host tool calls (wait: true) must outlive the 60 s MCP client default.
      expect(queryInput.mcpServers.__talond_host_tools?.timeoutMs).toBe(HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS);

      expect(queryInput.mcpServers.__talond_skill_loader).toEqual({
        transport: 'stdio',
        command: process.execPath,
        args: [expect.stringContaining('dist/tools/skill-loader-mcp-server.js')],
        env: expect.objectContaining({
          TALOND_BRIDGE_SECRET: expect.any(String),
          TALOND_SOCKET: '/tmp/test-data/host-tools.sock',
          TALOND_RUN_ID: expect.any(String),
          TALOND_THREAD_ID: 'thread-001',
          TALOND_PERSONA_ID: 'persona-001',
          TALOND_TRACEPARENT: GENERATION_TRACEPARENT,
        }),
      });
    });

    it('injects a per-run bridge secret into the host-tools MCP env', async () => {
      await runner.run(makeQueueItem());

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      expect(queryCall.options.mcpServers.__talond_host_tools.env.TALOND_BRIDGE_SECRET).toEqual(
        expect.any(String),
      );
    });
  });

  // -------------------------------------------------------------------------
  // MCP headers are materialized by SkillLoader before reaching AgentRunner.
  // -------------------------------------------------------------------------

  describe('MCP headers at runtime', () => {
    it('passes materialized MCP headers through unchanged', async () => {
      const personaWithSkill = {
        config: {
          model: 'claude-sonnet-4-20250514',
          skills: ['github'],
          capabilities: { allow: [] },
        },
        systemPromptContent: 'You are a test bot.',
        resolvedCapabilities: {
          allow: ['channel.send:*'],
          requireApproval: [],
        },
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(ok(personaWithSkill as any));

      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'github' },
          format: 'yaml',
          promptContents: [],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'github',
              config: {
                name: 'github',
                transport: 'http' as const,
                url: 'https://api.githubcopilot.com/mcp',
                headers: {
                  Authorization: 'Bearer secret-token-123',
                  'X-Exact': 'secret-token-123',
                  'X-Static': 'plain-value',
                },
              },
            },
          ],
          migrationPaths: [],
        },
      ];

      const item = makeQueueItem();
      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      const github = queryCall.options.mcpServers['github'];
      expect(github.headers).toEqual({
        Authorization: 'Bearer secret-token-123',
        'X-Exact': 'secret-token-123',
        'X-Static': 'plain-value',
      });
      expect(github.url).toBe('https://api.githubcopilot.com/mcp');
    });

    it('rejects provider-expandable placeholders before starting the provider', async () => {
      vi.stubEnv('MISSING_VAR', 'replacement-secret');

      const personaWithSkill = {
        config: {
          model: 'claude-sonnet-4-20250514',
          skills: ['github'],
          capabilities: { allow: [] },
        },
        systemPromptContent: 'You are a test bot.',
        resolvedCapabilities: {
          allow: ['channel.send:*'],
          requireApproval: [],
        },
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(ok(personaWithSkill as any));

      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'github' },
          format: 'yaml',
          promptContents: [],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'github',
              config: {
                name: 'github',
                transport: 'http' as const,
                url: 'https://example.com/mcp',
                headers: { Authorization: 'Bearer ${MISSING_VAR}' },
              },
            },
          ],
          migrationPaths: [],
        },
      ];

      const result = await runner.run(makeQueueItem());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toMatch(
        /header "Authorization" contains provider-expandable environment-variable syntax/i,
      );
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('ignores headers for stdio transport MCP servers', async () => {
      const personaWithSkill = {
        config: {
          model: 'claude-sonnet-4-20250514',
          skills: ['local'],
          capabilities: { allow: [] },
        },
        systemPromptContent: 'You are a test bot.',
        resolvedCapabilities: {
          allow: ['channel.send:*'],
          requireApproval: [],
        },
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(ok(personaWithSkill as any));

      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'local' },
          format: 'yaml',
          promptContents: [],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'local-mcp',
              config: {
                name: 'local-mcp',
                transport: 'stdio' as const,
                command: 'node',
                args: ['server.js'],
                headers: { Authorization: 'should-be-ignored' },
              },
            },
          ],
          migrationPaths: [],
        },
      ];

      const item = makeQueueItem();
      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      const local = queryCall.options.mcpServers['local-mcp'];
      expect(local.headers).toBeUndefined();
    });

    it('omits headers from HTTP MCP server entry when none are configured', async () => {
      const personaWithSkill = {
        config: {
          model: 'claude-sonnet-4-20250514',
          skills: ['remote'],
          capabilities: { allow: [] },
        },
        systemPromptContent: 'You are a test bot.',
        resolvedCapabilities: {
          allow: ['channel.send:*'],
          requireApproval: [],
        },
      };
      vi.mocked(ctx.personaLoader.getByName).mockReturnValue(ok(personaWithSkill as any));

      (ctx as any).loadedSkills = [
        {
          manifest: { name: 'remote' },
          format: 'yaml',
          promptContents: [],
          resolvedToolManifests: [],
          resolvedMcpServers: [
            {
              name: 'remote-mcp',
              config: {
                name: 'remote-mcp',
                transport: 'http' as const,
                url: 'https://example.com/mcp',
              },
            },
          ],
          migrationPaths: [],
        },
      ];

      const item = makeQueueItem();
      await runner.run(item);

      const queryCall = mockQuery.mock.calls[0]![0] as {
        options: { mcpServers: Record<string, any> };
      };
      const remote = queryCall.options.mcpServers['remote-mcp'];
      expect(remote.headers).toBeUndefined();
      expect(remote.url).toBe('https://example.com/mcp');
    });
  });

  // -------------------------------------------------------------------------
  // Debug logging for non-text streaming events
  // -------------------------------------------------------------------------

  describe('debug logging for streaming events', () => {
    it('pairs provider tool_use and tool_result blocks into a single observation with input and output', async () => {
      const toolObservation = makeStartedObservationHandle(null);
      ctx.observability.startWithTraceparent = vi.fn(() => toolObservation);

      async function* streamWithPairedToolResult() {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_001',
                name: 'Read',
                input: { file_path: 'README.md' },
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_001',
                content: 'README contents',
                is_error: false,
              },
            ],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done reading.',
          session_id: 'session-xyz',
          total_cost_usd: 0.01,
          usage: { input_tokens: 200, output_tokens: 100 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithPairedToolResult());

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.observability.startWithTraceparent).toHaveBeenCalledWith(
        GENERATION_TRACEPARENT,
        expect.objectContaining({
          type: 'tool',
          name: 'Read',
          input: { file_path: 'README.md' },
          metadata: expect.objectContaining({
            runId: expect.any(String),
            threadId: 'thread-001',
            provider: 'claude-code',
            messageType: 'tool_use',
            toolUseId: 'toolu_001',
          }),
        }),
      );
      expect(toolObservation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          output: 'README contents',
        }),
      );
      expect(toolObservation.end).toHaveBeenCalledOnce();
      expect(ctx.observability.observeWithTraceparent).not.toHaveBeenCalled();
    });

    it('skips duplicate provider tool observations for internal host-tools MCP calls', async () => {
      ctx.observability.startWithTraceparent = vi.fn(() => makeStartedObservationHandle(null));

      async function* streamWithHostToolsMcpCall() {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'mcp_tool_use',
                id: 'mcpu_001',
                name: 'memory_access',
                server_name: '__talond_host_tools',
                input: { operation: 'read', key: 'profile' },
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [
              {
                type: 'mcp_tool_result',
                tool_use_id: 'mcpu_001',
                content: 'profile data',
                is_error: false,
              },
            ],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done reading memory.',
          session_id: 'session-xyz',
          total_cost_usd: 0.01,
          usage: { input_tokens: 200, output_tokens: 100 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithHostToolsMcpCall());

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.observability.startWithTraceparent).not.toHaveBeenCalled();
      expect(ctx.observability.observeWithTraceparent).not.toHaveBeenCalled();
    });

    it('skips duplicate provider tool observations for internal skill_load MCP calls', async () => {
      ctx.observability.startWithTraceparent = vi.fn(() => makeStartedObservationHandle(null));

      async function* streamWithSkillLoaderMcpCall() {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'mcp_tool_use',
                id: 'mcpu_001',
                name: 'skill_load',
                server_name: '__talond_skill_loader',
                input: { name: 'brainstorming' },
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [
              {
                type: 'mcp_tool_result',
                tool_use_id: 'mcpu_001',
                content: 'skill contents',
                is_error: false,
              },
            ],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Loaded skill.',
          session_id: 'session-xyz',
          total_cost_usd: 0.01,
          usage: { input_tokens: 200, output_tokens: 100 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithSkillLoaderMcpCall());

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.observability.startWithTraceparent).not.toHaveBeenCalled();
      expect(ctx.observability.observeWithTraceparent).not.toHaveBeenCalled();
    });

    it('records tool_use streaming events as tool observations using startWithTraceparent', async () => {
      const toolObservation = makeStartedObservationHandle(null);
      ctx.observability.startWithTraceparent = vi.fn((tp, input) => {
        // Generation observation returns GENERATION_TRACEPARENT; tool observations get null.
        if (input.type === 'generation')
          return makeStartedObservationHandle(GENERATION_TRACEPARENT);
        return toolObservation;
      });

      async function* streamWithToolUse() {
        yield { type: 'tool_use', tool: 'Read', subtype: undefined };
        yield { type: 'tool_result', tool: 'Read', subtype: 'success', content: 'file contents' };
        yield {
          type: 'assistant',
          message: { content: [{ text: 'Done reading.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done reading.',
          session_id: 'session-xyz',
          total_cost_usd: 0.01,
          usage: { input_tokens: 200, output_tokens: 100 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithToolUse());

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      // Tool observation must be started (not immediately completed)
      expect(ctx.observability.startWithTraceparent).toHaveBeenCalledWith(
        GENERATION_TRACEPARENT,
        expect.objectContaining({
          type: 'tool',
          name: 'Read',
          input: {},
          metadata: expect.objectContaining({
            runId: expect.any(String),
            threadId: 'thread-001',
            provider: 'claude-code',
            messageType: 'tool_use',
          }),
        }),
      );
      // Result must be written and span ended only after tool_result arrives (not immediately)
      expect(toolObservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ output: 'file contents' }),
      );
      expect(toolObservation.end).toHaveBeenCalledOnce();
      // observeWithTraceparent must NOT be used for the no-toolUseId path (it causes zero-latency spans)
      expect(ctx.observability.observeWithTraceparent).not.toHaveBeenCalled();
    });

    it('ends no-toolUseId tool observation with ERROR when tool_result is an error', async () => {
      const toolObservation = makeStartedObservationHandle(null);
      ctx.observability.startWithTraceparent = vi.fn((tp, input) => {
        if (input.type === 'generation')
          return makeStartedObservationHandle(GENERATION_TRACEPARENT);
        return toolObservation;
      });

      async function* streamWithErrorResult() {
        yield { type: 'tool_use', tool: 'Bash', subtype: undefined };
        yield {
          type: 'tool_result',
          tool: 'Bash',
          subtype: 'error',
          is_error: true,
          content: 'command failed',
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Handled error.',
          session_id: 'session-xyz',
          total_cost_usd: 0.005,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithErrorResult());
      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(toolObservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'ERROR', output: 'command failed' }),
      );
      expect(toolObservation.end).toHaveBeenCalledOnce();
    });

    it('does not create duplicate provider observations for internal host-tools mcp_tool_use assistant blocks', async () => {
      async function* streamWithMcpToolUse() {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'mcp_tool_use',
                id: 'mcpu_001',
                name: 'memory_access',
                server_name: '__talond_host_tools',
                input: { operation: 'read', key: 'profile' },
              },
            ],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done reading memory.',
          session_id: 'session-xyz',
          total_cost_usd: 0.01,
          usage: { input_tokens: 200, output_tokens: 100 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithMcpToolUse());

      const result = await runner.run(makeQueueItem());

      expect(result.isOk()).toBe(true);
      expect(ctx.observability.observeWithTraceparent).not.toHaveBeenCalled();
      expect(ctx.observability.startWithTraceparent).not.toHaveBeenCalled();
    });

    it('logs tool_use events with type, tool name, and subtype', async () => {
      async function* streamWithToolUse() {
        yield { type: 'tool_use', tool: 'Read', subtype: undefined };
        yield { type: 'tool_result', tool: 'Read', subtype: 'success' };
        yield {
          type: 'assistant',
          message: { content: [{ text: 'Done reading.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done reading.',
          session_id: 'session-xyz',
          total_cost_usd: 0.01,
          usage: { input_tokens: 200, output_tokens: 100 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(streamWithToolUse());
      const item = makeQueueItem();

      const result = await runner.run(item);

      expect(result.isOk()).toBe(true);
      expect(ctx.logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ messageType: 'tool_use', tool: 'Read' }),
        'agent-sdk: streaming event',
      );
      expect(ctx.logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ messageType: 'tool_result', tool: 'Read', subtype: 'success' }),
        'agent-sdk: streaming event',
      );
    });

    it('does not debug-log assistant or result message types as streaming events', async () => {
      mockQuery.mockReturnValue(makeAgentStream());
      const item = makeQueueItem();

      await runner.run(item);

      const streamingEventCalls = vi
        .mocked(ctx.logger.debug)
        .mock.calls.filter((call) => call[1] === 'agent-sdk: streaming event');
      expect(streamingEventCalls).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Text block flushing — one message per text block (issue #102)
  // -------------------------------------------------------------------------

  describe('text block flushing', () => {
    it('sends a single message when the stream contains only one text block', async () => {
      // Default makeAgentStream already has one text block — verify baseline
      mockQuery.mockReturnValue(makeAgentStream());
      const connector = ctx.channelRegistry.get('test-channel')!;
      const item = makeQueueItem();

      await runner.run(item);

      const sendCalls = vi
        .mocked(connector.send)
        .mock.calls.filter(([, body]) => (body as { body: string }).body !== 'Thinking...');
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]![1]).toEqual({ body: 'Hello from the agent!' });
    });

    it('sends two separate messages when text precedes and follows a tool_use', async () => {
      async function* textToolTextStream() {
        // Turn 1: assistant emits text then invokes a tool
        yield {
          type: 'assistant',
          message: {
            content: [
              { text: 'Before tool.' },
              { type: 'tool_use', id: 'tu-001', name: 'memory_access', input: {} },
            ],
          },
        };
        // Turn 1: tool result
        yield {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu-001', content: 'ok' }],
          },
        };
        // Turn 2: assistant emits text after the tool
        yield {
          type: 'assistant',
          message: { content: [{ text: 'After tool.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: '',
          session_id: 'session-abc-123',
          total_cost_usd: 0.001,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(textToolTextStream());
      const connector = ctx.channelRegistry.get('test-channel')!;
      const item = makeQueueItem();

      await runner.run(item);

      const sendCalls = vi
        .mocked(connector.send)
        .mock.calls.filter(([, body]) => (body as { body: string }).body !== 'Thinking...');
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[0]![1]).toEqual({ body: 'Before tool.' });
      expect(sendCalls[1]![1]).toEqual({ body: 'After tool.' });

      // Verify DB persistence stores the full transcript with block separators
      expect(ctx.repos.message.insert).toHaveBeenCalledTimes(1);
      const insertCall = vi.mocked(ctx.repos.message.insert).mock.calls[0]![0] as {
        content: string;
      };
      const persisted = JSON.parse(insertCall.content);
      expect(persisted.body).toBe('Before tool.\n\nAfter tool.');
    });

    it('sends three separate messages for text → tool → text → tool → text', async () => {
      async function* threeBlockStream() {
        yield {
          type: 'assistant',
          message: {
            content: [
              { text: 'Block 1.' },
              { type: 'tool_use', id: 'tu-001', name: 'memory_access', input: {} },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu-001', content: 'result1' }],
          },
        };
        yield {
          type: 'assistant',
          message: {
            content: [
              { text: 'Block 2.' },
              { type: 'tool_use', id: 'tu-002', name: 'memory_access', input: {} },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu-002', content: 'result2' }],
          },
        };
        yield {
          type: 'assistant',
          message: { content: [{ text: 'Block 3.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: '',
          session_id: 'session-abc-123',
          total_cost_usd: 0.001,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(threeBlockStream());
      const connector = ctx.channelRegistry.get('test-channel')!;
      const item = makeQueueItem();

      await runner.run(item);

      const sendCalls = vi
        .mocked(connector.send)
        .mock.calls.filter(([, body]) => (body as { body: string }).body !== 'Thinking...');
      expect(sendCalls).toHaveLength(3);
      expect(sendCalls[0]![1]).toEqual({ body: 'Block 1.' });
      expect(sendCalls[1]![1]).toEqual({ body: 'Block 2.' });
      expect(sendCalls[2]![1]).toEqual({ body: 'Block 3.' });

      // Verify DB persistence stores the full transcript with block separators
      expect(ctx.repos.message.insert).toHaveBeenCalledTimes(1);
      const insertCall = vi.mocked(ctx.repos.message.insert).mock.calls[0]![0] as {
        content: string;
      };
      const persisted = JSON.parse(insertCall.content);
      expect(persisted.body).toBe('Block 1.\n\nBlock 2.\n\nBlock 3.');
    });

    it('concatenates consecutive text events with no tool between them into a single message', async () => {
      // Multiple text blocks in the same assistant turn (no tool in between)
      // should be combined into one message.
      async function* consecutiveTextStream() {
        yield {
          type: 'assistant',
          message: {
            content: [{ text: 'Part A. ' }, { text: 'Part B.' }],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: '',
          session_id: 'session-abc-123',
          total_cost_usd: 0.001,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(consecutiveTextStream());
      const connector = ctx.channelRegistry.get('test-channel')!;
      const item = makeQueueItem();

      await runner.run(item);

      const sendCalls = vi
        .mocked(connector.send)
        .mock.calls.filter(([, body]) => (body as { body: string }).body !== 'Thinking...');
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]![1]).toEqual({ body: 'Part A. Part B.' });
    });
  });

  // -------------------------------------------------------------------------
  // Tool call messages — showToolCalls per channel (issue #108)
  // -------------------------------------------------------------------------

  describe('showToolCalls', () => {
    /** Reusable stream: text → native tool_use → text */
    async function* textToolTextStream() {
      yield {
        type: 'assistant',
        message: {
          content: [
            { text: 'Before tool.' },
            { type: 'tool_use', id: 'tu-001', name: 'memory_access', input: {} },
          ],
        },
      };
      yield {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu-001', content: 'ok' }],
        },
      };
      yield {
        type: 'assistant',
        message: { content: [{ text: 'After tool.' }] },
      };
      yield {
        type: 'result',
        subtype: 'success',
        result: '',
        session_id: 'session-abc-123',
        total_cost_usd: 0.001,
        usage: { input_tokens: 100, output_tokens: 50 },
        is_error: false,
      };
    }

    it('sends tool call description between preceding text and post-tool text when showToolCalls is true', async () => {
      ctx.config = {
        ...ctx.config,
        channels: [{ name: 'test-channel', showToolCalls: true }],
      } as any;
      runner = new AgentRunner(ctx);
      mockQuery.mockReturnValue(textToolTextStream());
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(makeQueueItem());

      const sendBodies = vi
        .mocked(connector.send)
        .mock.calls.map(([, body]) => (body as { body: string }).body);
      // preceding text → tool description → post-tool text
      expect(sendBodies).toContain('💾 Using Memory Access');
      const toolCallIndex = sendBodies.indexOf('💾 Using Memory Access');
      const beforeToolIndex = sendBodies.indexOf('Before tool.');
      const afterToolIndex = sendBodies.indexOf('After tool.');
      // preceding text flushed first, then tool description, then post-tool text
      expect(beforeToolIndex).toBeLessThan(toolCallIndex);
      expect(toolCallIndex).toBeLessThan(afterToolIndex);
    });

    it('does not send tool call description when showToolCalls is false', async () => {
      ctx.config = {
        ...ctx.config,
        channels: [{ name: 'test-channel', showToolCalls: false }],
      } as any;
      runner = new AgentRunner(ctx);
      mockQuery.mockReturnValue(textToolTextStream());
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(makeQueueItem());

      const sendBodies = vi
        .mocked(connector.send)
        .mock.calls.map(([, body]) => (body as { body: string }).body);
      expect(sendBodies).not.toContain('💾 Using Memory Access');
    });

    it('does not send tool call description when showToolCalls is absent (default off)', async () => {
      // ctx.config has no channels entry — default behaviour
      mockQuery.mockReturnValue(textToolTextStream());
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(makeQueueItem());

      const sendBodies = vi
        .mocked(connector.send)
        .mock.calls.map(([, body]) => (body as { body: string }).body);
      expect(sendBodies).not.toContain('💾 Using Memory Access');
    });

    it('formats MCP tool names correctly with showToolCalls true', async () => {
      ctx.config = {
        ...ctx.config,
        channels: [{ name: 'test-channel', showToolCalls: true }],
      } as any;
      runner = new AgentRunner(ctx);

      async function* mcpToolStream() {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'mcp_tool_use',
                id: 'tu-002',
                name: 'brave_web_search',
                server_name: 'brave-search',
                input: { query: 'test' },
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [{ type: 'mcp_tool_result', tool_use_id: 'tu-002', content: 'results' }],
          },
        };
        yield {
          type: 'assistant',
          message: { content: [{ text: 'Found it.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: '',
          session_id: 'session-abc-123',
          total_cost_usd: 0.001,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(mcpToolStream());
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(makeQueueItem());

      const sendBodies = vi
        .mocked(connector.send)
        .mock.calls.map(([, body]) => (body as { body: string }).body);
      expect(sendBodies).toContain('🌐 Using Brave Search: web search');
    });

    it('skips tool description for internal __talond_ servers even with showToolCalls true', async () => {
      ctx.config = {
        ...ctx.config,
        channels: [{ name: 'test-channel', showToolCalls: true }],
      } as any;
      runner = new AgentRunner(ctx);

      async function* internalToolStream() {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'mcp_tool_use',
                id: 'tu-003',
                name: 'memory_access',
                server_name: '__talond_host_tools',
                input: {},
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [{ type: 'mcp_tool_result', tool_use_id: 'tu-003', content: 'ok' }],
          },
        };
        yield {
          type: 'assistant',
          message: { content: [{ text: 'Done.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: '',
          session_id: 'session-abc-123',
          total_cost_usd: 0.001,
          usage: { input_tokens: 100, output_tokens: 50 },
          is_error: false,
        };
      }

      mockQuery.mockReturnValue(internalToolStream());
      const connector = ctx.channelRegistry.get('test-channel')!;

      await runner.run(makeQueueItem());

      const sendBodies = vi
        .mocked(connector.send)
        .mock.calls.map(([, body]) => (body as { body: string }).body);
      // Internal tools should NOT produce a tool call description
      const toolDescriptions = sendBodies.filter((b) => b.startsWith('💾') || b.startsWith('🔧'));
      expect(toolDescriptions).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Image-aware foreground context (ADR-0002)
//
// Live current-message descriptors ride the provider prompt once, per
// attempt; full inventory + Finding projections are built ONLY for fresh
// sessions (via the assembler) and rotation (via the roller). Lookup hint
// exposure comes from the actual capability-filtered tool set.
// ---------------------------------------------------------------------------

import { LIVE_IMAGE_SECTION_HEADER, type ImageContextSource } from '../../../src/daemon/context-assembler.js';
import type { ImageDescriptor } from '../../../src/images/image-types.js';
import type { Finding } from '../../../src/images/finding-types.js';

function makeDescriptor(
  overrides: Partial<ImageDescriptor> & { imageId: string },
): ImageDescriptor {
  return {
    threadId: 'thread-001',
    messageId: 'msg-001',
    ordinal: 0,
    receivedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_003_600_000,
    state: 'available',
    mimeType: 'image/png',
    ...overrides,
  };
}

function makeFindingRecord(overrides: Partial<Finding> & { findingId: string }): Finding {
  return {
    threadId: 'thread-001',
    runId: 'run-001',
    imageIds: ['img-a'],
    question: 'What is in this image?',
    answer: 'A sunset over the harbour.',
    createdAt: 1_700_000_000_000,
    modelName: 'vision-model-1',
    ...overrides,
  };
}

function makeImageSource(
  overrides: Partial<ImageContextSource> = {},
): ImageContextSource & {
  resolveMessageDescriptors: ReturnType<typeof vi.fn>;
  listThreadDescriptors: ReturnType<typeof vi.fn>;
  listThreadFindings: ReturnType<typeof vi.fn>;
} {
  return {
    resolveMessageDescriptors: vi.fn().mockResolvedValue([] as ImageDescriptor[]),
    listThreadDescriptors: vi.fn().mockResolvedValue([] as ImageDescriptor[]),
    listThreadFindings: vi.fn().mockResolvedValue([] as Finding[]),
    ...overrides,
  } as any;
}

describe('AgentRunner image-aware context (ADR-0002)', () => {
  let ctx: DaemonContext;
  let imageSource: ReturnType<typeof makeImageSource>;
  let runner: AgentRunner;

  beforeEach(() => {
    ctx = makeMockContext();
    imageSource = makeImageSource();
    runner = new AgentRunner(ctx, { imageContextSource: imageSource });
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockReturnValue(makeAgentStream());
  });

  it('appends live Image descriptors to the provider prompt without altering stored queue text', async () => {
    imageSource.resolveMessageDescriptors.mockResolvedValue([
      makeDescriptor({ imageId: 'img-second', ordinal: 1 }),
      makeDescriptor({ imageId: 'img-first', ordinal: 0, filename: 'first.png' }),
    ]);
    const item = makeQueueItem({ messageId: 'msg-001' });

    const result = await runner.run(item);

    expect(result.isOk()).toBe(true);
    expect(imageSource.resolveMessageDescriptors).toHaveBeenCalledWith({
      threadId: 'thread-001',
      messageId: 'msg-001',
    });
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toContain('Hello agent');
    expect(prompt).toContain(LIVE_IMAGE_SECTION_HEADER);
    // Source order is preserved via ordinal even when the port returns shuffled rows.
    expect(prompt.indexOf('img img-first ')).toBeLessThan(prompt.indexOf('img img-second '));
    expect(prompt).toContain('file="first.png"');
    // The live prompt carries only this message's descriptors, not an inventory.
    expect(prompt).not.toContain('Image inventory:');
    // Stored queue text stays exactly as persisted.
    expect(item.payload.content).toBe('Hello agent');
  });

  it('builds the fresh-session inventory and Findings projection through the assembler', async () => {
    const inventory = [
      makeDescriptor({ imageId: 'img-current', ordinal: 0 }),
      makeDescriptor({ imageId: 'img-older', ordinal: 0, messageId: 'msg-older' }),
    ];
    const findings = [makeFindingRecord({ findingId: 'find-1' })];
    imageSource.resolveMessageDescriptors.mockResolvedValue([inventory[0]]);
    imageSource.listThreadDescriptors.mockResolvedValue(inventory);
    imageSource.listThreadFindings.mockResolvedValue(findings);

    await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    // Findings queries carry no message-cutoff parameter: they are
    // independent of the message rotation boundary by construction.
    expect(imageSource.listThreadFindings).toHaveBeenCalledWith('thread-001');
    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith(
      'thread-001',
      expect.any(Number),
      expect.objectContaining({
        excludeMessageId: 'msg-001',
        images: expect.objectContaining({
          live: expect.objectContaining({ imageIds: ['img-current'], selectedCount: 1 }),
          inventoryDescriptors: inventory,
          findings,
          imageLookupExposed: false,
        }),
      }),
    );
  });

  it('does not query image lists on resumed text-only turns', async () => {
    vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('resume-session');
    const item = makeQueueItem();

    await runner.run(item);

    expect(imageSource.resolveMessageDescriptors).not.toHaveBeenCalled();
    expect(imageSource.listThreadDescriptors).not.toHaveBeenCalled();
    expect(imageSource.listThreadFindings).not.toHaveBeenCalled();
    expect(ctx.contextAssembler.assemble).not.toHaveBeenCalled();
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toMatch(/^Hello agent\n\nCurrent time: between \d{2}:\d{2} and /);
  });

  it('injects live descriptors but no inventory on a resumed first-image turn', async () => {
    vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('resume-session');
    imageSource.resolveMessageDescriptors.mockResolvedValue([
      makeDescriptor({ imageId: 'img-new' }),
    ]);
    imageSource.listThreadDescriptors.mockResolvedValue([
      makeDescriptor({ imageId: 'img-new' }),
      makeDescriptor({ imageId: 'img-ancient', messageId: 'msg-ancient' }),
    ]);

    await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toContain('img img-new ');
    expect(prompt).not.toContain('img img-ancient ');
    expect(prompt).not.toContain('Image inventory:');
    // Resumed turns never rebuild fresh history.
    expect(imageSource.listThreadDescriptors).not.toHaveBeenCalled();
    expect(imageSource.listThreadFindings).not.toHaveBeenCalled();
    expect(ctx.contextAssembler.assemble).not.toHaveBeenCalled();
  });

  it('rebuilds live descriptors on every provider attempt of a retry', async () => {
    vi.mocked(ctx.sessionTracker.getSessionId).mockReturnValue('stale-session');
    imageSource.resolveMessageDescriptors.mockResolvedValue([
      makeDescriptor({ imageId: 'img-retry' }),
    ]);
    mockQuery
      .mockImplementationOnce(() => {
        throw new Error('Session not found');
      })
      .mockReturnValueOnce(makeAgentStream());

    const result = await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(result.isOk()).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const first = mockQuery.mock.calls[0]![0] as { prompt: string };
    const second = mockQuery.mock.calls[1]![0] as { prompt: string };
    expect(first.prompt).toContain('img img-retry ');
    expect(second.prompt).toContain('img img-retry ');
    expect(imageSource.resolveMessageDescriptors).toHaveBeenCalledTimes(2);
    expect(imageSource.resolveMessageDescriptors).toHaveBeenNthCalledWith(2, {
      threadId: 'thread-001',
      messageId: 'msg-001',
    });
  });

  it('keeps scheduled runs free of image context', async () => {
    imageSource.resolveMessageDescriptors.mockResolvedValue([
      makeDescriptor({ imageId: 'img-nope' }),
    ]);

    await runner.run(makeQueueItem({ type: 'schedule', messageId: 'msg-001' }));

    expect(imageSource.resolveMessageDescriptors).not.toHaveBeenCalled();
    expect(imageSource.listThreadDescriptors).not.toHaveBeenCalled();
    expect(imageSource.listThreadFindings).not.toHaveBeenCalled();
    expect(ctx.contextAssembler.assemble).not.toHaveBeenCalled();
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toMatch(/^Hello agent\n\nCurrent time: between \d{2}:\d{2} and /);
  });

  it('replays inventory and Findings on a fresh session for a message without a messageId', async () => {
    // Review r1 P2-3: background-agent completion notices enqueue
    // foreground message items with no messageId. Fresh-session replay must
    // not depend on live association: the inventory + Findings projection
    // is still rebuilt with an EMPTY live block.
    const inventory = [makeDescriptor({ imageId: 'img-older', messageId: 'msg-older' })];
    const findings = [makeFindingRecord({ findingId: 'find-late' })];
    imageSource.listThreadDescriptors.mockResolvedValue(inventory);
    imageSource.listThreadFindings.mockResolvedValue(findings);

    await runner.run(makeQueueItem());

    expect(imageSource.resolveMessageDescriptors).not.toHaveBeenCalled();
    expect(imageSource.listThreadDescriptors).toHaveBeenCalledWith('thread-001');
    expect(imageSource.listThreadFindings).toHaveBeenCalledWith('thread-001');
    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith(
      'thread-001',
      expect.any(Number),
      expect.objectContaining({
        images: expect.objectContaining({
          live: expect.objectContaining({ text: '', imageIds: [], selectedCount: 0 }),
          inventoryDescriptors: inventory,
          findings,
          imageLookupExposed: false,
        }),
      }),
    );
    // No live block is injected into the prompt for an image-less message.
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toMatch(/^Hello agent\n\nCurrent time: between \d{2}:\d{2} and /);
  });

  it('derives image_lookup exposure from the actual filtered tool set', async () => {
    vi.mocked(ctx.personaLoader.getByName).mockReturnValue(
      ok({
        config: { model: 'claude-sonnet-4-20250514', skills: [], capabilities: { allow: ['image.read'] } },
        systemPromptContent: 'You are a test bot.',
        resolvedCapabilities: {
          allow: ['image.read:thread', 'channel.send:*', 'memory.access', 'schedule.manage'],
          requireApproval: [],
        },
      } as any),
    );

    await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith(
      'thread-001',
      expect.any(Number),
      expect.objectContaining({
        images: expect.objectContaining({ imageLookupExposed: true }),
      }),
    );
  });

  it('degrades to a descriptor-less prompt when live resolution rejects', async () => {
    imageSource.resolveMessageDescriptors.mockRejectedValue(new Error('images db down'));

    const result = await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(result.isOk()).toBe(true);
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toMatch(/^Hello agent\n\nCurrent time: between \d{2}:\d{2} and /);
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-001', messageId: 'msg-001' }),
      expect.stringContaining('live image descriptor resolution failed'),
    );
  });

  it('assembles without image projections when inventory queries reject', async () => {
    imageSource.resolveMessageDescriptors.mockResolvedValue([
      makeDescriptor({ imageId: 'img-live' }),
    ]);
    imageSource.listThreadDescriptors.mockRejectedValue(new Error('inventory read failed'));

    const result = await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(result.isOk()).toBe(true);
    // The live block still rides the prompt; only history projection degrades.
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toContain('img img-live ');
    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith(
      'thread-001',
      expect.any(Number),
      { excludeMessageId: 'msg-001' },
    );
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-001' }),
      expect.stringContaining('image context fetch failed'),
    );
  });

  it('passes the image rotation context to the legacy roller when wired', async () => {
    ctx.contextRoller = {
      summarizerNameFor: (name: string | undefined) => name,
      checkAndRotate: vi.fn().mockResolvedValue(undefined),
    } as any;
    mockQuery.mockReturnValue(
      makeAgentStream({
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 80_000,
          cache_creation_input_tokens: 2_000,
        },
      }),
    );

    await runner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(ctx.contextRoller.checkAndRotate).toHaveBeenCalledWith(
      'thread-001',
      'persona-001',
      expect.objectContaining({ rawMetric: 80_000, rawMetricName: 'cache_read_input_tokens' }),
      0.4,
      'session-summarizer',
      expect.objectContaining({ source: imageSource, imageLookupExposed: false }),
      expect.objectContaining({ privacy: 'nonvoice' }),
    );
  });

  it('runs without any image source wired exactly as before', async () => {
    const plainRunner = new AgentRunner(ctx);

    const result = await plainRunner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(result.isOk()).toBe(true);
    const { prompt } = mockQuery.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toMatch(/^Hello agent\n\nCurrent time: between \d{2}:\d{2} and /);
    // Rotation is enabled in the default test provider: it bounds the history,
    // so the replay cap is the safety net (200), not recentMessageCount (10).
    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith('thread-001', 200, {
      excludeMessageId: 'msg-001',
    });
  });

  it('replays observations up to the reflection threshold with observational memory', async () => {
    ctx.providerRegistry = new ProviderRegistry(
      {
        'claude-code': makeAgentRunnerProviderConfig({
          contextManagement: makeContextManagement({
            summarizer: 'session-observer',
            reflectionThresholdChars: 45_000,
          }),
        }) as any,
      },
      { 'claude-code': (config) => new ClaudeCodeProvider(config) },
    ) as any;

    await new AgentRunner(ctx).run(makeQueueItem({ messageId: 'msg-001' }));

    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith('thread-001', 200, {
      excludeMessageId: 'msg-001',
      observationReplayBudgetChars: 45_000,
    });
  });

  it('warns once when the fixed system prompt uses more than half of the rotation point', async () => {
    ctx.providerRegistry = new ProviderRegistry(
      {
        // Rotation point: 1,000 × 0.4 = 400 tokens; the test persona prompt
        // plus channel context is far above 200 tokens.
        'claude-code': makeAgentRunnerProviderConfig({ contextWindowTokens: 1_000 }) as any,
      },
      { 'claude-code': (config) => new ClaudeCodeProvider(config) },
    ) as any;
    (ctx.personaLoader.getByName as any).mockReturnValue(
      ok({
        config: { name: 'main', model: 'claude-sonnet-4-20250514', skills: [], capabilities: { allow: [] } },
        systemPromptContent: 'p'.repeat(2_000),
        resolvedCapabilities: { allow: [], requireApproval: [] },
      }),
    );
    const runner = new AgentRunner(ctx);

    await runner.run(makeQueueItem({ messageId: 'msg-001' }));
    await runner.run(makeQueueItem({ messageId: 'msg-002' }));

    const warnings = (ctx.logger.warn as any).mock.calls.filter(
      (call: unknown[]) => typeof call[1] === 'string' && call[1].includes('fixed system prompt'),
    );
    expect(warnings).toHaveLength(1);
  });

  it('keeps the recentMessageCount window when rotation is disabled', async () => {
    ctx.providerRegistry = new ProviderRegistry(
      {
        'claude-code': makeAgentRunnerProviderConfig({
          contextManagement: makeContextManagement({ enabled: false, recentMessageCount: 7 }),
        }) as any,
      },
      { 'claude-code': (config) => new ClaudeCodeProvider(config) },
    ) as any;
    const plainRunner = new AgentRunner(ctx);

    await plainRunner.run(makeQueueItem({ messageId: 'msg-001' }));

    expect(ctx.contextAssembler.assemble).toHaveBeenCalledWith('thread-001', 7, {
      excludeMessageId: 'msg-001',
    });
  });
});

// ---------------------------------------------------------------------------
// Stopping a run (`/stop`, `talonctl run cancel`) — issue #348
// ---------------------------------------------------------------------------

describe('AgentRunner stop requests', () => {
  let ctx: DaemonContext;
  let runRegistry: RunRegistry;
  let runner: AgentRunner;

  function useHangingCliProvider(): { started: Promise<AgentRunInputLike>; run: ReturnType<typeof vi.fn> } {
    let started!: (input: AgentRunInputLike) => void;
    const startedP = new Promise<AgentRunInputLike>((r) => (started = r));
    const run = vi.fn().mockImplementation((input: AgentRunInputLike) => {
      started(input);
      return new Promise(() => {});
    });
    ctx.providerRegistry = {
      getDefault: vi.fn().mockReturnValue({
        provider: {
          name: 'hang-cli',
          createExecutionStrategy: () => ({
            type: 'cli' as const,
            supportsSessionResumption: false as const,
            run,
          }),
          prepareBackgroundInvocation: vi.fn(),
          parseBackgroundResult: vi.fn(),
          estimateContextUsage: vi.fn().mockReturnValue({ inputTokens: 0, metrics: {} }),
        },
        config: makeAgentRunnerProviderConfig(),
      }),
    } as any;
    return { started: startedP, run };
  }

  type AgentRunInputLike = {
    abortSignal?: AbortSignal;
    steering?: {
      attach: (deliver: (m: { id: string; content: string }) => void) => void;
      consumed: (id: string) => void;
      close: () => void;
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ctx = makeMockContext();
    (ctx.hostToolsBridge as any).abortRun = vi.fn();
    (ctx as any).executionEnvManager = {
      destroyCreatedByRun: vi.fn().mockResolvedValue(1),
      forgetRun: vi.fn(),
    };
    (ctx.repos as any).queue = Object.assign((ctx.repos as any).queue ?? {}, {
      completeSteered: vi.fn().mockReturnValue(ok(true)),
      completeMessagesSentDuring: vi.fn().mockReturnValue(ok([])),
    });
    runRegistry = new RunRegistry();
    runner = new AgentRunner(ctx, { runRegistry });
  });

  it('registers a foreground run and unregisters it when the run ends', async () => {
    const { started } = useHangingCliProvider();
    const running = runner.run(makeQueueItem());
    await started;
    const runs = runRegistry.list();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ threadId: 'thread-001', queueItemId: 'qi-001', kind: 'foreground' });

    runRegistry.abortRun(runs[0]!.runId, { kind: 'stopped', source: 'chat', requestedBy: 'u1' });
    await running;
    expect(runRegistry.list()).toHaveLength(0);
  });

  it('a stopped run is recorded as cancelled and returns ok so its queue item is not retried', async () => {
    const { started } = useHangingCliProvider();
    const running = runner.run(makeQueueItem());
    const input = await started;
    const [run] = runRegistry.list();

    expect(runRegistry.abortRun(run!.runId, { kind: 'stopped', source: 'chat', requestedBy: 'u1' })).toBe(true);
    const result = await running;

    expect(result.isOk()).toBe(true);
    expect(input.abortSignal?.aborted).toBe(true);
    expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
      run!.runId,
      'cancelled',
      expect.objectContaining({ error: 'stopped via chat by u1' }),
    );
    expect(ctx.repos.run.updateStatus).not.toHaveBeenCalledWith(run!.runId, 'failed', expect.anything());
    expect((ctx.hostToolsBridge as any).abortRun).toHaveBeenCalledWith(run!.runId);
    expect((ctx as any).executionEnvManager.destroyCreatedByRun).toHaveBeenCalledWith(run!.runId);
    expect(ctx.hostToolsBridge.unregisterRunAuthentication).toHaveBeenCalledWith(run!.runId);
  });

  it('a stop requested before the provider starts never starts the provider', async () => {
    const { run } = useHangingCliProvider();
    // Abort as soon as the run registers (still assembling context).
    const originalRegister = runRegistry.register.bind(runRegistry);
    runRegistry.register = (info) => {
      const registration = originalRegister(info);
      runRegistry.abortRun(info.runId, { kind: 'stopped', source: 'cli', requestedBy: 'talonctl' });
      return registration;
    };

    const result = await runner.run(makeQueueItem());
    expect(result.isOk()).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(
      expect.any(String),
      'cancelled',
      expect.objectContaining({ error: 'stopped via cli by talonctl' }),
    );
  });

  describe('steering', () => {
    function makeSteerable(supportsSteering: boolean) {
      const { started, run } = useHangingCliProvider();
      const entry = (ctx.providerRegistry as any).getDefault();
      const original = entry.provider.createExecutionStrategy;
      entry.provider.createExecutionStrategy = () => ({ ...original(), supportsSteering });
      (ctx.providerRegistry as any).getDefault = vi.fn().mockReturnValue(entry);
      (ctx.repos as any).queue = {
        completeSteered: vi.fn().mockReturnValue(ok(true)),
        completeMessagesSentDuring: vi.fn().mockReturnValue(ok([])),
      };
      return { started, run };
    }

    const offer = {
      threadId: 'thread-001',
      personaId: 'persona-001',
      queueItemId: 'qi-002',
      messageId: 'msg-002',
      content: 'make that 2',
    };

    it('a stop drops every message handed to the run, consumed or not', async () => {
      const { started } = makeSteerable(true);
      const running = runner.run(makeQueueItem());
      const input = await started;
      expect(input.steering).toBeDefined();
      const delivered: Array<{ id: string; content: string }> = [];
      input.steering!.attach((m) => delivered.push(m));

      expect(runRegistry.offerSteering(offer)).toBe(true);
      expect(delivered[0]?.id).toBe('msg-002');
      expect(delivered[0]?.content).toContain('make that 2');
      // Consumption only records; queue items are settled when the run ends.
      input.steering!.consumed('msg-002');
      expect((ctx.repos as any).queue.completeSteered).not.toHaveBeenCalled();

      const [run] = runRegistry.list();
      runRegistry.abortRun(run!.runId, { kind: 'stopped', source: 'cli', requestedBy: 't', requestedAt: 5_000_000_000_000 });
      await running;
      expect((ctx.repos as any).queue.completeSteered).toHaveBeenCalledWith('qi-002');
      // /stop is a hard stop: every user message sent while the run worked is dropped too.
      expect((ctx.repos as any).queue.completeMessagesSentDuring).toHaveBeenCalledWith(
        'thread-001',
        run!.startedAt,
        5_000_000_000_000,
      );
      // A stopped run takes no more messages.
      expect(runRegistry.offerSteering({ ...offer, messageId: 'msg-003' })).toBe(false);
    });

    function useResolvableSteeringProvider() {
      let release!: (result: { output: string; isError: boolean }) => void;
      let failWith!: (error: Error) => void;
      let started!: (input: AgentRunInputLike) => void;
      const startedP = new Promise<AgentRunInputLike>((r) => (started = r));
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'steer-cli',
            createExecutionStrategy: () => ({
              type: 'cli' as const,
              supportsSessionResumption: false as const,
              supportsSteering: true,
              run: (input: AgentRunInputLike) => {
                started(input);
                return new Promise((resolve, reject) => {
                  release = ({ output, isError }) =>
                    resolve({ output, sessionId: undefined, usage: { inputTokens: 1, outputTokens: 1 }, isError });
                  failWith = reject;
                });
              },
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({ inputTokens: 0, metrics: {} }),
          },
          config: makeAgentRunnerProviderConfig(),
        }),
      } as any;
      (ctx.repos as any).queue = {
        completeSteered: vi.fn().mockReturnValue(ok(true)),
        completeMessagesSentDuring: vi.fn().mockReturnValue(ok([])),
      };
      return {
        started: startedP,
        release: (output: string) => release({ output, isError: false }),
        fail: (message: string) => failWith(new Error(message)),
      };
    }

    it('a run that succeeds completes only the messages its model consumed', async () => {
      const provider = useResolvableSteeringProvider();
      const running = runner.run(makeQueueItem());
      const input = await provider.started;
      input.steering!.attach(() => {});
      runRegistry.offerSteering(offer);
      runRegistry.offerSteering({ ...offer, queueItemId: 'qi-003', messageId: 'msg-003' });
      input.steering!.consumed('msg-002');
      provider.release('Changed to 2.');
      expect((await running).isOk()).toBe(true);
      expect((ctx.repos as any).queue.completeSteered).toHaveBeenCalledTimes(1);
      expect((ctx.repos as any).queue.completeSteered).toHaveBeenCalledWith('qi-002');
    });

    it('a run that fails completes nothing, so its steered messages run after the retry', async () => {
      const provider = useResolvableSteeringProvider();
      const running = runner.run(makeQueueItem());
      const input = await provider.started;
      input.steering!.attach(() => {});
      runRegistry.offerSteering(offer);
      input.steering!.consumed('msg-002');
      provider.fail('provider crashed');
      expect((await running).isErr()).toBe(true);
      expect((ctx.repos as any).queue.completeSteered).not.toHaveBeenCalled();
    });

    /** An SDK-style steering strategy driven by a test script. */
    function useScriptedSdkProvider(
      script: (input: AgentRunInputLike) => AsyncGenerator<Record<string, unknown>, void, unknown>,
    ) {
      ctx.providerRegistry = {
        getDefault: vi.fn().mockReturnValue({
          provider: {
            name: 'scripted-sdk',
            createExecutionStrategy: () => ({
              type: 'sdk' as const,
              supportsSessionResumption: false as const,
              supportsSteering: true,
              run: (input: AgentRunInputLike) => script(input),
            }),
            prepareBackgroundInvocation: vi.fn(),
            parseBackgroundResult: vi.fn(),
            estimateContextUsage: vi.fn().mockReturnValue({ inputTokens: 0, metrics: {} }),
          },
          config: makeAgentRunnerProviderConfig(),
        }),
      } as any;
    }

    it('a failure after a delivered turn does not run its steered message again', async () => {
      useScriptedSdkProvider(async function* (input) {
        input.steering!.attach(() => {});
        expect(runRegistry.offerSteering(offer)).toBe(true);
        input.steering!.consumed('msg-002');
        yield { type: 'text', content: 'Changed it to 2.' };
        yield { type: 'turn_end' };
        throw new Error('turn 3 failed');
      });
      const result = await runner.run(makeQueueItem());
      expect(result.isErr()).toBe(true);
      // B was answered in a delivered turn: completed, not replayed.
      expect((ctx.repos as any).queue.completeSteered).toHaveBeenCalledWith('qi-002');
    });

    it('a failure before the steered message was answered leaves it queued', async () => {
      useScriptedSdkProvider(async function* (input) {
        input.steering!.attach(() => {});
        runRegistry.offerSteering(offer);
        input.steering!.consumed('msg-002');
        throw new Error('failed mid-turn');
        yield { type: 'turn_end' };
      });
      expect((await runner.run(makeQueueItem())).isErr()).toBe(true);
      expect((ctx.repos as any).queue.completeSteered).not.toHaveBeenCalled();
    });

    it('a stop after a delivered turn still stores the delivered text', async () => {
      let stop!: () => void;
      useScriptedSdkProvider(async function* (input) {
        input.steering!.attach(() => {});
        yield { type: 'text', content: 'Added 5 milk.' };
        yield { type: 'turn_end' };
        // A follow-up turn is running when the user stops.
        stop();
        await new Promise(() => {});
      });
      stop = () => {
        const [run] = runRegistry.list();
        runRegistry.abortRun(run!.runId, { kind: 'stopped', source: 'chat', requestedBy: 'u1' });
      };
      expect((await runner.run(makeQueueItem())).isOk()).toBe(true);
      expect(ctx.repos.message.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'outbound',
          content: JSON.stringify({ body: 'Added 5 milk.' }),
        }),
      );
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(expect.any(String), 'cancelled', expect.anything());
    });

    it('after the last turn the run is no longer stoppable, even while the provider winds down', async () => {
      let windDown!: () => void;
      let lastTurnSeen!: () => void;
      const lastTurn = new Promise<void>((r) => (lastTurnSeen = r));
      useScriptedSdkProvider(async function* (input) {
        input.steering!.attach(() => {});
        yield { type: 'text', content: 'Added 5 milk.' };
        // Nothing pending: the provider closes its input before turn_end.
        input.steering!.close();
        yield { type: 'turn_end' };
        lastTurnSeen();
        await new Promise<void>((r) => (windDown = r));
        yield { type: 'result', result: { output: 'Added 5 milk.', usage: { inputTokens: 1, outputTokens: 1 }, isError: false } };
      });
      const running = runner.run(makeQueueItem());
      await lastTurn;
      expect(runRegistry.list()).toHaveLength(0);
      windDown();
      expect((await running).isOk()).toBe(true);
      expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(expect.any(String), 'completed', expect.anything());
    });

    it('once the provider is done the run can no longer be stopped (no false "Stopped.")', async () => {
      const provider = useResolvableSteeringProvider();
      const connector = ctx.channelRegistry.get('test-channel')!;
      let releaseSend!: () => void;
      let sending!: () => void;
      const sendingP = new Promise<void>((r) => (sending = r));
      vi.mocked(connector.send).mockImplementation(async (_target, output) => {
        // Hold only the delivery of the answer; other sends pass through.
        if ((output as { body?: string }).body === 'Added 2 milk.') {
          sending();
          await new Promise<void>((r) => (releaseSend = r));
        }
        return ok(undefined);
      });
      const running = runner.run(makeQueueItem());
      await provider.started;
      provider.release('Added 2 milk.');
      await sendingP;
      // Delivery is in progress: the run is no longer stoppable or steerable.
      expect(runRegistry.list()).toHaveLength(0);
      expect(runRegistry.offerSteering(offer)).toBe(false);
      releaseSend();
      expect((await running).isOk()).toBe(true);
    });

    it('gives no steering channel to a provider that cannot steer, or when steering is off', async () => {
      let { started } = makeSteerable(false);
      let running = runner.run(makeQueueItem());
      let input = await started;
      expect(input.steering).toBeUndefined();
      expect(runRegistry.offerSteering(offer)).toBe(false);
      runRegistry.abortRun(runRegistry.list()[0]!.runId, { kind: 'stopped', source: 'cli', requestedBy: 't' });
      await running;

      (ctx.config.agentRunner as any).steering = false;
      ({ started } = makeSteerable(true));
      running = runner.run(makeQueueItem());
      input = await started;
      expect(input.steering).toBeUndefined();
      runRegistry.abortRun(runRegistry.list()[0]!.runId, { kind: 'stopped', source: 'cli', requestedBy: 't' });
      await running;
    });

    it('never steers into A2A or schedule runs', async () => {
      const { started } = makeSteerable(true);
      const running = runner.run(makeQueueItem({ type: 'schedule' }));
      const input = await started;
      expect(input.steering).toBeUndefined();
      runRegistry.abortRun(runRegistry.list()[0]!.runId, { kind: 'stopped', source: 'cli', requestedBy: 't' });
      await running;
    });
  });

  it('passes an abort signal that fires on timeout too', async () => {
    runner = new AgentRunner(ctx, { runRegistry, queryTimeoutMs: 20 });
    const { started } = useHangingCliProvider();
    const running = runner.run(makeQueueItem());
    const input = await started;
    const result = await running;
    expect(result.isErr()).toBe(true);
    expect(input.abortSignal?.aborted).toBe(true);
    expect(ctx.repos.run.updateStatus).toHaveBeenCalledWith(expect.any(String), 'failed', expect.anything());
  });
});

describe('AgentRunner multi-turn delivery (steering)', () => {
  it('delivers each turn separately, so a NO_REPLY turn stays silent and turns are not glued', async () => {
    vi.clearAllMocks();
    const ctx = makeMockContext();
    const runner = new AgentRunner(ctx, { runRegistry: new RunRegistry() });
    mockQuery.mockReset();
    mockQuery.mockReturnValue(
      (async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'NO_REPLY' }] } };
        yield { type: 'result', result: 'NO_REPLY', session_id: 's1', usage: { input_tokens: 1, output_tokens: 1 }, is_error: false };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Changed it to 2.' }] } };
        yield { type: 'result', result: 'Changed it to 2.', session_id: 's1', usage: { input_tokens: 1, output_tokens: 1 }, is_error: false };
      })(),
    );

    const result = await runner.run(makeQueueItem());
    expect(result.isOk()).toBe(true);
    const bodies = vi
      .mocked(ctx.channelRegistry.get('test-channel')!.send)
      .mock.calls.map((call) => (call[1] as { body: string }).body);
    expect(bodies).toContain('Changed it to 2.');
    expect(bodies.some((body) => body.includes('NO_REPLY'))).toBe(false);
    expect(bodies.some((body) => body.includes('NO_REPLYChanged'))).toBe(false);
  });
});
