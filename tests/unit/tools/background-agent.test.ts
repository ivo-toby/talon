import { describe, expect, it, vi } from 'vitest';
import { err, ok } from 'neverthrow';
import { BackgroundAgentHandler } from '../../../src/tools/host-tools/background-agent.js';
import type {
  BackgroundTask,
  BackgroundTaskResult,
} from '../../../src/subagents/background/background-agent-types.js';
import { createVoiceObservationContext } from '../../../src/observability/langfuse/voice-observation.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as any;
}

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: 'task-1',
    personaId: 'persona-1',
    providerName: 'claude-code',
    threadId: 'thread-1',
    channelId: 'channel-1',
    prompt: 'Refactor the auth module',
    workingDirectory: '/workspace/repo',
    status: 'running',
    output: null,
    error: null,
    pid: 4242,
    createdAt: 1_000,
    startedAt: 1_000,
    completedAt: null,
    timeoutMinutes: 30,
    parentTraceparent: null,
    sandboxEnabled: false,
    primaryExecutionEnvId: null,
    profileName: null,
    ...overrides,
  };
}

function makeResult(overrides: Partial<BackgroundTaskResult> = {}): BackgroundTaskResult {
  return {
    taskId: 'task-1',
    providerName: 'claude-code',
    status: 'completed',
    output: 'Done!',
    error: null,
    durationSeconds: 12,
    ...overrides,
  };
}

const SEARCH_SKILL_SERVERS = [
  {
    name: 'some-skill-server',
    config: {
      transport: 'stdio',
      command: 'node',
      args: ['some-skill-server.js'],
    },
  },
  {
    name: 'perplexity',
    config: {
      transport: 'stdio',
      command: 'npx',
      args: ['perplexity-mcp'],
      // SkillLoader expands env references before the runtime context
      // is built, so the resolver hands over already-resolved values.
      env: {
        API_KEY: 'secret',
      },
    },
  },
];

function createHandler(overrides: Record<string, unknown> = {}) {
  const backgroundAgentManager = {
    spawn: vi.fn().mockResolvedValue(ok('task-1')),
    listTasksForThread: vi.fn().mockReturnValue(ok([makeTask()])),
    getTask: vi.fn().mockReturnValue(ok(makeTask())),
    cancel: vi.fn().mockResolvedValue(ok(true)),
    getResult: vi.fn().mockReturnValue(ok(makeResult())),
    waitForTask: vi.fn().mockResolvedValue(null),
  };

  // Default: hasProvider returns true for any name — preserves existing tests'
  // assumptions that persona.provider is always forwarded.
  const backgroundProviderRegistry = overrides.backgroundProviderRegistry ?? {
    hasProvider: vi.fn().mockReturnValue(true),
  };

  const deps = {
    backgroundAgentManager: backgroundAgentManager as any,
    backgroundProviderRegistry: backgroundProviderRegistry as any,
    personaRepository: {
      findById: vi.fn().mockReturnValue(ok({ id: 'persona-1', name: 'TestBot' })),
      findByName: vi.fn().mockImplementation((name: string) => ok({ id: `persona-${name}`, name })),
    } as any,
    personaLoader: {
      getByName: vi.fn().mockReturnValue(
        ok({
          config: { skills: ['search-skill'] },
          systemPromptContent: 'Base system prompt.',
          personalityContent: 'Friendly personality.',
          resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
        }),
      ),
      listNames: vi.fn().mockReturnValue(['TestBot']),
      listProfiles: vi.fn().mockReturnValue([
        { name: 'TestBot', description: 'A test bot' },
        { name: 'researcher', description: 'Deep web research' },
      ]),
    } as any,
    threadRepository: {
      findById: vi.fn().mockReturnValue(
        ok({
          id: 'thread-1',
          channel_id: 'channel-1',
          external_id: 'telegram-thread-1',
        }),
      ),
    } as any,
    channelRepository: {
      findById: vi.fn().mockReturnValue(
        ok({
          id: 'channel-1',
          name: 'telegram-main',
        }),
      ),
      findEnabled: vi.fn().mockReturnValue(ok([{ id: 'channel-1', name: 'telegram-main' }])),
    } as any,
    skillResolver: {
      mergePromptFragments: vi.fn().mockReturnValue('Skill instructions.'),
      // Returns only the servers of the skills it is given, like the real resolver.
      collectMcpServers: vi
        .fn()
        .mockImplementation((skills: { resolvedMcpServers: unknown[] }[]) =>
          skills.flatMap((skill) => skill.resolvedMcpServers),
        ),
    } as any,
    contextAssembler: {
      assemble: vi.fn().mockReturnValue({
        text: 'Previous thread summary.',
        summaryFound: true,
        recentMessageCount: 0,
        charCount: 24,
      }),
    } as any,
    loadedSkills: [
      {
        manifest: { name: 'search-skill' },
        resolvedMcpServers: SEARCH_SKILL_SERVERS,
      },
    ] as any,
    toolInstructions: new Map(),
    builtinProfiles: new Map(),
    getScriptService: () => null,
    logger: makeLogger(),
    ...overrides,
  };

  const handler = new BackgroundAgentHandler(deps as any);

  return { handler, backgroundAgentManager, deps };
}

describe('BackgroundAgentHandler', () => {
  it('has the correct manifest', () => {
    expect(BackgroundAgentHandler.manifest.name).toBe('subagent.background');
    expect(BackgroundAgentHandler.manifest.capabilities).toContain('subagent.background');
    expect(BackgroundAgentHandler.manifest.executionLocation).toBe('host');
  });

  it('spawns a background task using current persona and thread context', async () => {
    const { handler, backgroundAgentManager, deps } = createHandler();

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Refactor the auth module',
        workingDirectory: '/workspace/repo',
        timeoutMinutes: 45,
      },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(result.result).toEqual({ taskId: 'task-1' });
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'Refactor the auth module',
        personaId: 'persona-1',
        threadId: 'thread-1',
        channelId: 'channel-1',
        channelName: 'telegram-main',
        workingDirectory: '/workspace/repo',
        timeoutMinutes: 45,
        threadContext: 'Previous thread summary.',
        mcpServers: {
          'some-skill-server': {
            transport: 'stdio',
            command: 'node',
            args: ['some-skill-server.js'],
          },
          perplexity: {
            transport: 'stdio',
            command: 'npx',
            args: ['perplexity-mcp'],
            env: { API_KEY: 'secret' },
          },
        },
        personaPrompt: expect.stringContaining('Base system prompt.'),
        workerPersonaId: 'persona-1',
        sandbox: false,
      }),
    );
    expect(deps.contextAssembler.assemble).toHaveBeenCalledWith('thread-1', 10);
    expect(backgroundAgentManager.spawn.mock.calls[0][0].personaPrompt).toContain(
      'Friendly personality.',
    );
    // Lazy mode: skill index (name only) is in prompt, not full eager content
    expect(backgroundAgentManager.spawn.mock.calls[0][0].personaPrompt).toContain('search-skill');
    expect(backgroundAgentManager.spawn.mock.calls[0][0].personaPrompt).not.toContain(
      'Skill instructions.',
    );
  });

  it('forwards only the authenticated voice observation context to the manager', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const voiceObservation = createVoiceObservationContext({
      callId: 'voice-call-1',
      delegationId: 'voice-delegation-1',
      runId: 'voice-run-1',
      threadId: 'thread-1',
      personaId: 'persona-1',
    });

    await handler.execute(
      { action: 'spawn', prompt: 'VOICE_SENTINEL background work' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-voice-1',
        voiceObservation,
      },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ voiceObservation }),
    );
  });

  it('derives voice worker access and denials from the selected profile', async () => {
    const { handler, backgroundAgentManager, deps } = createHandler();
    deps.personaLoader.getByName = vi.fn().mockReturnValue(
      ok({
        config: { skills: [] },
        systemPromptContent: 'Voice worker profile.',
        personalityContent: null,
        resolvedCapabilities: {
          allow: ['memory.access', 'channel.send:*'],
          requireApproval: ['memory.access'],
        },
      }),
    );
    const voiceObservation = createVoiceObservationContext({
      callId: 'voice-call-profile',
      runId: 'voice-run-profile',
      threadId: 'thread-1',
      personaId: 'persona-1',
    });

    const result = await handler.execute(
      { action: 'spawn', prompt: 'Run the selected voice profile.' },
      {
        runId: 'run-profile',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-profile',
        voiceObservation,
      },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedMcpTools: expect.arrayContaining(['channel_send', 'channel_list', 'channel_broadcast']),
        deniedMcpTools: ['memory_access'],
      }),
    );
    expect(backgroundAgentManager.spawn.mock.calls[0]?.[0].allowedMcpTools).not.toContain(
      'memory_access',
    );
  });

  it('uses lazy skill loading — system prompt contains skill index not full skill content', async () => {
    const { handler, backgroundAgentManager } = createHandler();

    await handler.execute(
      { action: 'spawn', prompt: 'Refactor the auth module' },
      { runId: 'run-1', threadId: 'thread-1', personaId: 'persona-1', requestId: 'req-1' },
    );

    const personaPrompt = backgroundAgentManager.spawn.mock.calls[0][0].personaPrompt as string;
    // Lazy mode: skill index (name listed) is present
    expect(personaPrompt).toContain('search-skill');
    // Lazy mode: full eager skill content is NOT embedded
    expect(personaPrompt).not.toContain('Skill instructions.');
  });

  it('passes hasSkills: true to spawn when persona has skills', async () => {
    const { handler, backgroundAgentManager } = createHandler();

    await handler.execute(
      { action: 'spawn', prompt: 'Do something' },
      { runId: 'run-1', threadId: 'thread-1', personaId: 'persona-1', requestId: 'req-1' },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ hasSkills: true }),
    );
  });

  it('passes hasSkills: false to spawn when persona has no skills', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { skills: [] },
            systemPromptContent: 'Base system prompt.',
            personalityContent: '',
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
        listNames: vi.fn().mockReturnValue(['TestBot']),
        listProfiles: vi.fn().mockReturnValue([]),
      },
      loadedSkills: [],
    });

    await handler.execute(
      { action: 'spawn', prompt: 'Do something' },
      { runId: 'run-1', threadId: 'thread-1', personaId: 'persona-1', requestId: 'req-1' },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ hasSkills: false }),
    );
  });

  it('continues without thread context when context assembly throws', async () => {
    const { backgroundAgentManager, deps } = createHandler();
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
      contextAssembler: {
        assemble: vi.fn().mockImplementation(() => {
          throw new Error('db exploded');
        }),
      } as any,
    } as any);

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Refactor the auth module',
      },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn.mock.calls[0][0].threadContext).toBeUndefined();
  });

  it('passes an explicit provider override through to the background agent manager', async () => {
    const { handler, backgroundAgentManager } = createHandler();

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Refactor the auth module',
        provider: 'gemini-cli',
      },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'gemini-cli',
      }),
    );
  });

  it('falls back to the persona provider when no explicit provider is supplied', async () => {
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: ['search-skill'],
              provider: 'gemini-cli',
            },
            systemPromptContent: 'Base system prompt.',
            personalityContent: 'Friendly personality.',
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Refactor the auth module',
      },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'gemini-cli',
      }),
    );
  });

  it('returns current-thread history when status is called without taskId', async () => {
    const { handler, backgroundAgentManager } = createHandler();

    const result = await handler.execute(
      { action: 'status' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(result.result).toEqual({ tasks: [makeTask()] });
    expect(backgroundAgentManager.listTasksForThread).toHaveBeenCalledWith('thread-1');
  });

  it('rejects status for a task owned by another thread', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    backgroundAgentManager.getTask.mockReturnValueOnce(ok(makeTask({ threadId: 'thread-2' })));

    const result = await handler.execute(
      { action: 'status', taskId: 'task-1' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('does not belong to the current thread');
  });

  it('returns not found when the task does not exist', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    backgroundAgentManager.getTask.mockReturnValueOnce(ok(null));

    const result = await handler.execute(
      { action: 'status', taskId: 'missing-task' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('not found');
  });

  it('rejects cancel for a task owned by another thread', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    backgroundAgentManager.getTask.mockReturnValueOnce(ok(makeTask({ threadId: 'thread-2' })));

    const result = await handler.execute(
      { action: 'cancel', taskId: 'task-1' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('does not belong to the current thread');
    expect(backgroundAgentManager.cancel).not.toHaveBeenCalled();
  });

  it('rejects result for a task owned by another thread', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    backgroundAgentManager.getTask.mockReturnValueOnce(ok(makeTask({ threadId: 'thread-2' })));

    const result = await handler.execute(
      { action: 'result', taskId: 'task-1' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('does not belong to the current thread');
    expect(backgroundAgentManager.getResult).not.toHaveBeenCalled();
  });

  it.each(['status', 'cancel', 'result'] as const)(
    'redacts ownership repository errors for voice %s calls',
    async (action) => {
      const { handler, backgroundAgentManager, deps } = createHandler();
      const sentinel = `VOICE_OWNERSHIP_${action.toUpperCase()}_REPOSITORY_SENTINEL`;
      backgroundAgentManager.getTask.mockReturnValueOnce(err(new Error(sentinel) as any));
      const voiceObservation = createVoiceObservationContext({
        callId: 'voice-call-1',
        runId: 'run-voice-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
      });

      const result = await handler.execute(
        { action, taskId: 'task-1' },
        {
          runId: 'run-voice-1',
          threadId: 'thread-1',
          personaId: 'persona-1',
          requestId: `req-${action}`,
          voiceObservation,
        },
      );

      expect(result.status).toBe('error');
      expect(result.error).toBe(sentinel);
      expect(JSON.stringify(deps.logger.warn.mock.calls)).not.toContain(sentinel);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          voice: true,
          runId: 'run-voice-1',
          threadId: 'thread-1',
          errorCategory: 'unknown',
        }),
        'background-agent: failed to load task for ownership check',
      );
    },
  );

  describe('nativeTools opt-out', () => {
    const ctx = { runId: 'run-1', threadId: 'thread-1', personaId: 'persona-1', requestId: 'req-1' };

    function persona(nativeTools?: boolean) {
      return {
        config: { skills: [], ...(nativeTools === undefined ? {} : { nativeTools }) },
        systemPromptContent: 'Prompt.',
        personalityContent: '',
        resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
      };
    }

    function loaderFor(map: Record<string, ReturnType<typeof persona> | undefined>) {
      return {
        getByName: vi.fn((name: string) => ok(map[name])),
        listNames: vi.fn().mockReturnValue(Object.keys(map)),
      };
    }

    it('disables native tools by default when the persona does not set nativeTools', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona() }),
      });
      await handler.execute({ action: 'spawn', prompt: 'go' }, ctx);
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });

    it('does not disable native tools for a persona with nativeTools: true', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona(true) }),
      });
      await handler.execute({ action: 'spawn', prompt: 'go' }, ctx);
      expect(backgroundAgentManager.spawn.mock.calls[0][0]).not.toHaveProperty('disableNativeTools');
    });

    it('disables native tools when the spawning persona opted out', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona(false) }),
      });
      await handler.execute({ action: 'spawn', prompt: 'go' }, ctx);
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });

    it('caller opt-out survives delegation to a profile that allows native tools', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona(false), coder: persona(true) }),
      });
      const result = await handler.execute({ action: 'spawn', prompt: 'go', profile: 'coder' }, ctx);
      expect(result.status).toBe('success');
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });

    it('profile opt-out applies even when the caller allows native tools', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona(true), public: persona(false) }),
      });
      await handler.execute({ action: 'spawn', prompt: 'go', profile: 'public' }, ctx);
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });

    it('inherits the opt-out of a persona that delegated the A2A task this run executes', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona(true), 'public-bot': persona(false) }),
        a2aTaskRepository: {
          findById: vi.fn().mockReturnValue(ok({ source_persona: 'public-bot', parent_task_id: null })),
        },
      });
      await handler.execute({ action: 'spawn', prompt: 'go' }, { ...ctx, a2aTaskId: 'a2a-1' });
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });

    it('fails closed for an A2A run when no task repository is wired', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ TestBot: persona(true) }),
      });
      await handler.execute({ action: 'spawn', prompt: 'go' }, { ...ctx, a2aTaskId: 'a2a-1' });
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });

    it('fails closed when the caller persona config cannot be loaded', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        personaLoader: loaderFor({ coder: persona(true) }),
      });
      await handler.execute({ action: 'spawn', prompt: 'go', profile: 'coder' }, ctx);
      expect(backgroundAgentManager.spawn.mock.calls[0][0].disableNativeTools).toBe(true);
    });
  });

  describe('profile parameter', () => {
    it('spawns with profile persona when a valid profile name is given', async () => {
      const profilePersona = {
        config: {
          name: 'code-reviewer',
          skills: [],
          provider: 'gemini-cli',
          model: 'gemini-2.5-pro',
        },
        systemPromptContent: 'You are a code reviewer.',
        personalityContent: 'Terse and critical.',
        resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
      };

      const personaLoader = {
        getByName: vi.fn().mockImplementation((name: string) => {
          if (name === 'code-reviewer') return ok(profilePersona);
          if (name === 'TestBot') {
            return ok({
              config: { skills: ['search-skill'], provider: undefined },
              systemPromptContent: 'Base system prompt.',
              personalityContent: 'Friendly personality.',
              resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
            });
          }
          return ok(undefined);
        }),
        listNames: vi.fn().mockReturnValue(['TestBot', 'code-reviewer']),
      };

      const { handler, backgroundAgentManager } = createHandler({ personaLoader });

      const result = await handler.execute(
        {
          action: 'spawn',
          prompt: 'Review this PR',
          profile: 'code-reviewer',
        },
        {
          runId: 'run-1',
          threadId: 'thread-1',
          personaId: 'persona-1',
          requestId: 'req-1',
        },
      );

      expect(result.status).toBe('success');
      expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          personaPrompt: expect.stringContaining('You are a code reviewer.'),
          provider: 'gemini-cli',
          model: 'gemini-2.5-pro',
          profileName: 'code-reviewer',
          personaId: 'persona-1', // task tracking still uses original persona
          workerPersonaId: 'persona-code-reviewer',
        }),
      );
      // Should NOT contain the spawning thread's persona prompt
      expect(backgroundAgentManager.spawn.mock.calls[0][0].personaPrompt).not.toContain(
        'Base system prompt.',
      );
    });

    it('returns error with available profiles when profile name is unknown', async () => {
      const personaLoader = {
        getByName: vi.fn().mockReturnValue(ok(undefined)),
        listNames: vi.fn().mockReturnValue(['TestBot', 'code-reviewer']),
      };

      const { handler, backgroundAgentManager } = createHandler({ personaLoader });

      const result = await handler.execute(
        {
          action: 'spawn',
          prompt: 'Review this PR',
          profile: 'nonexistent',
        },
        {
          runId: 'run-1',
          threadId: 'thread-1',
          personaId: 'persona-1',
          requestId: 'req-1',
        },
      );

      expect(result.status).toBe('error');
      expect(result.error).toContain('nonexistent');
      expect(result.error).toContain('TestBot');
      expect(result.error).toContain('code-reviewer');
      expect(backgroundAgentManager.spawn).not.toHaveBeenCalled();
    });

    it('does not pass model when provider is explicitly overridden', async () => {
      const profilePersona = {
        config: {
          name: 'code-reviewer',
          skills: [],
          provider: 'gemini-cli',
          model: 'gemini-2.5-pro',
        },
        systemPromptContent: 'You are a code reviewer.',
        personalityContent: null,
        resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
      };

      const personaLoader = {
        getByName: vi.fn().mockImplementation((name: string) => {
          if (name === 'code-reviewer') return ok(profilePersona);
          if (name === 'TestBot') {
            return ok({
              config: { skills: ['search-skill'], provider: undefined },
              systemPromptContent: 'Base system prompt.',
              personalityContent: 'Friendly personality.',
              resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
            });
          }
          return ok(undefined);
        }),
        listNames: vi.fn().mockReturnValue(['TestBot', 'code-reviewer']),
      };

      const { handler, backgroundAgentManager } = createHandler({ personaLoader });

      const result = await handler.execute(
        {
          action: 'spawn',
          prompt: 'Review this PR',
          profile: 'code-reviewer',
          provider: 'claude-code',
        },
        {
          runId: 'run-1',
          threadId: 'thread-1',
          personaId: 'persona-1',
          requestId: 'req-1',
        },
      );

      expect(result.status).toBe('success');
      expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'claude-code',
        }),
      );
      // Model should NOT be passed when provider is explicitly overridden
      expect(backgroundAgentManager.spawn.mock.calls[0][0].model).toBeUndefined();
    });

    it('does not pass model when persona has model but no explicit provider', async () => {
      // Scenario: persona has model: "gpt-5.4" (for codex-cli via agentRunner.defaultProvider)
      // but no explicit provider field. The backgroundAgent.defaultProvider (e.g. claude-code)
      // would receive the codex model, causing a cross-provider mismatch.
      const { handler, backgroundAgentManager, deps } = createHandler();

      // Override personaLoader to return a persona with model but NO provider
      deps.personaLoader.getByName = vi.fn().mockReturnValue(
        ok({
          config: { name: 'assistant', skills: [], model: 'gpt-5.4' },
          systemPromptContent: 'You are an assistant.',
          personalityContent: null,
          resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
        }),
      );

      await handler.execute(
        { action: 'spawn', prompt: 'Do something' },
        { runId: 'run-1', threadId: 'thread-1', personaId: 'persona-1', requestId: 'req-1' },
      );

      expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'Do something' }),
      );
      // Model must NOT be forwarded — the background default provider may differ
      expect(backgroundAgentManager.spawn.mock.calls[0][0].model).toBeUndefined();
    });

    it('passes model when persona.provider is registered in the background registry', async () => {
      const { handler, backgroundAgentManager, deps } = createHandler();

      deps.personaLoader.getByName = vi.fn().mockReturnValue(
        ok({
          config: {
            name: 'software-engineer',
            skills: [],
            provider: 'codex-cli',
            model: 'gpt-5.4',
          },
          systemPromptContent: 'You are an engineer.',
          personalityContent: null,
          resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
        }),
      );

      await handler.execute(
        { action: 'spawn', prompt: 'Build a feature' },
        { runId: 'run-1', threadId: 'thread-1', personaId: 'persona-1', requestId: 'req-1' },
      );

      expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'codex-cli',
          model: 'gpt-5.4',
        }),
      );
    });

    it('uses spawning persona when no profile is given (existing behavior)', async () => {
      const { handler, backgroundAgentManager } = createHandler();

      const result = await handler.execute(
        {
          action: 'spawn',
          prompt: 'Refactor the auth module',
        },
        {
          runId: 'run-1',
          threadId: 'thread-1',
          personaId: 'persona-1',
          requestId: 'req-1',
        },
      );

      expect(result.status).toBe('success');
      expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          personaPrompt: expect.stringContaining('Base system prompt.'),
        }),
      );
    });
  });

  it('returns validation errors for missing required fields', async () => {
    const { handler } = createHandler();

    const spawnResult = await handler.execute(
      { action: 'spawn' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );
    expect(spawnResult.status).toBe('error');
    expect(spawnResult.error).toContain('prompt');

    const cancelResult = await handler.execute(
      { action: 'cancel' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );
    expect(cancelResult.status).toBe('error');
    expect(cancelResult.error).toContain('taskId');
  });

  // -------------------------------------------------------------------------
  // profiles action
  // -------------------------------------------------------------------------

  it('profiles action returns available profiles with descriptions', async () => {
    const { handler } = createHandler();
    const result = await handler.execute(
      { action: 'profiles' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-profiles',
      },
    );
    expect(result.status).toBe('success');
    expect(result.result).toEqual({
      profiles: [
        { name: 'TestBot', description: 'A test bot' },
        { name: 'researcher', description: 'Deep web research' },
      ],
    });
  });

  it('profiles action does not require prompt or taskId', async () => {
    const { handler } = createHandler();
    const result = await handler.execute(
      { action: 'profiles' },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-profiles-2',
      },
    );
    expect(result.status).toBe('success');
  });

  it('passes sandbox=true and filters out background_agent from worker host tools', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: ['search-skill'],
              executionEnv: { sandboxDefault: false },
            },
            systemPromptContent: 'Base system prompt.',
            personalityContent: 'Friendly personality.',
            resolvedCapabilities: {
              allow: ['subagent.background', 'execution.env', 'channel.send:*'],
              requireApproval: [],
            },
          }),
        ),
        listNames: vi.fn().mockReturnValue(['TestBot']),
        listProfiles: vi.fn().mockReturnValue([]),
      } as any,
    });

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Run sandboxed',
        sandbox: true as any,
      } as any,
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: true,
        allowedMcpTools: expect.arrayContaining(['execution_env', 'channel_send']),
      }),
    );
    expect(backgroundAgentManager.spawn.mock.calls[0][0].allowedMcpTools).not.toContain(
      'background_agent',
    );
  });

  it('uses the profile sandbox default when sandbox is omitted', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: ['search-skill'],
              executionEnv: { sandboxDefault: true },
            },
            systemPromptContent: 'Base system prompt.',
            personalityContent: 'Friendly personality.',
            resolvedCapabilities: {
              allow: ['subagent.background', 'execution.env'],
              requireApproval: [],
            },
          }),
        ),
        listNames: vi.fn().mockReturnValue(['TestBot']),
        listProfiles: vi.fn().mockReturnValue([]),
      } as any,
    });

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Use default sandbox',
      },
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: true,
      }),
    );
  });

  it('rejects sandboxed spawn when the selected profile lacks execution.env capability', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: ['search-skill'],
            },
            systemPromptContent: 'Base system prompt.',
            personalityContent: 'Friendly personality.',
            resolvedCapabilities: {
              allow: ['subagent.background'],
              requireApproval: [],
            },
          }),
        ),
        listNames: vi.fn().mockReturnValue(['TestBot']),
        listProfiles: vi.fn().mockReturnValue([]),
      } as any,
    });

    const result = await handler.execute(
      {
        action: 'spawn',
        prompt: 'Run sandboxed',
        sandbox: true as any,
      } as any,
      {
        runId: 'run-1',
        threadId: 'thread-1',
        personaId: 'persona-1',
        requestId: 'req-1',
      },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('execution.env');
    expect(backgroundAgentManager.spawn).not.toHaveBeenCalled();
  });
});

describe('background-agent provider resolution chain', () => {
  it('uses persona.backgroundProvider when set, ignoring persona.provider', async () => {
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: ['search-skill'],
              provider: 'openai-compatible',
              backgroundProvider: 'claude-code',
            },
            systemPromptContent: 'Base system prompt.',
            personalityContent: 'Friendly personality.',
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    const result = await handler.execute(
      { action: 'spawn', prompt: 'do work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'claude-code' }),
    );
  });

  it('falls back to persona.provider only when it is available in the background registry', async () => {
    const backgroundProviderRegistry = {
      hasProvider: vi.fn().mockImplementation((name: string) => name === 'gemini-cli'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { skills: [], provider: 'gemini-cli' },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    const result = await handler.execute(
      { action: 'spawn', prompt: 'do work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'gemini-cli' }),
    );
  });

  it('drops persona.provider when it is NOT in the background registry (defaults to daemon)', async () => {
    const backgroundProviderRegistry = {
      hasProvider: vi.fn().mockImplementation((name: string) => name === 'claude-code'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { skills: [], provider: 'openai-compatible' },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    const result = await handler.execute(
      { action: 'spawn', prompt: 'do work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(result.status).toBe('success');
    const spawnArgs = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(spawnArgs.provider).toBeUndefined();
  });

  it('honors explicit args.provider strictly (still forwarded even when persona has backgroundProvider)', async () => {
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'openai-compatible',
              backgroundProvider: 'claude-code',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    const result = await handler.execute(
      { action: 'spawn', prompt: 'do work', provider: 'codex-cli' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(result.status).toBe('success');
    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex-cli' }),
    );
    expect((deps.backgroundProviderRegistry as any).hasProvider).not.toHaveBeenCalled();
  });
});

describe('background-agent model resolution chain', () => {
  it('forwards backgroundModel when backgroundProvider resolves', async () => {
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'openai-compatible',
              model: 'gpt-oss',
              backgroundProvider: 'claude-code',
              backgroundModel: 'claude-sonnet-4-6',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'claude-code', model: 'claude-sonnet-4-6' }),
    );
  });

  it('forwards persona.model when persona.provider resolves (registry has it)', async () => {
    const backgroundProviderRegistry = {
      hasProvider: vi.fn().mockImplementation((name: string) => name === 'codex-cli'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { skills: [], provider: 'codex-cli', model: 'gpt-5.4' },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex-cli', model: 'gpt-5.4' }),
    );
  });

  it('forwards persona reasoningEffort when persona.provider and persona.model resolve', async () => {
    const backgroundProviderRegistry = {
      hasProvider: vi.fn().mockImplementation((name: string) => name === 'codex-cli'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'codex-cli',
              model: 'gpt-5.4',
              reasoningEffort: 'xhigh',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'codex-cli',
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
      }),
    );
  });

  it('forwards persona reasoningEffort when the provider supplies the default model', async () => {
    const backgroundProviderRegistry = {
      hasProvider: vi.fn().mockImplementation((name: string) => name === 'codex-cli'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'codex-cli',
              reasoningEffort: 'high',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(backgroundAgentManager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'codex-cli',
        reasoningEffort: 'high',
      }),
    );
    expect(backgroundAgentManager.spawn.mock.calls[0][0].model).toBeUndefined();
  });

  it('does NOT forward any model when persona.provider is dropped (not in background registry)', async () => {
    const backgroundProviderRegistry = {
      hasProvider: vi.fn().mockImplementation((name: string) => name === 'claude-code'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'openai-compatible',
              model: 'gpt-oss',
              reasoningEffort: 'high',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    const spawnArgs = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(spawnArgs.provider).toBeUndefined();
    expect(spawnArgs.model).toBeUndefined();
    expect(spawnArgs.reasoningEffort).toBeUndefined();
  });

  it('does NOT forward model when args.provider is explicitly given', async () => {
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'codex-cli',
              model: 'gpt-5.4',
              backgroundProvider: 'claude-code',
              backgroundModel: 'claude-sonnet-4-6',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work', provider: 'gemini-cli' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    const spawnArgs = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(spawnArgs.provider).toBe('gemini-cli');
    expect(spawnArgs.model).toBeUndefined();
    expect(spawnArgs.reasoningEffort).toBeUndefined();
  });

  it('does NOT forward a model when backgroundProvider is set but backgroundModel is absent', async () => {
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'openai-compatible',
              model: 'gpt-oss',
              backgroundProvider: 'claude-code',
              // intentionally no backgroundModel
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    await handler.execute(
      { action: 'spawn', prompt: 'work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    const spawnArgs = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(spawnArgs.provider).toBe('claude-code');
    expect(spawnArgs.model).toBeUndefined();
  });
});

describe('regression: openai-compatible persona spawning background agents', () => {
  it('does not forward openai-compatible to the background manager (trace 91a662301c97b16bb345de7cec973286)', async () => {
    // Reproduces the original report: persona has `provider: openai-compatible`
    // (foreground), backgroundAgent.providers only enables claude-code + codex-cli.
    // Before the fix, openai-compatible was forwarded as an "explicit" provider
    // and tripped the manager's strict registry check.
    const backgroundProviderRegistry = {
      hasProvider: vi
        .fn()
        .mockImplementation((name: string) => name === 'claude-code' || name === 'codex-cli'),
    };
    const { backgroundAgentManager, deps } = createHandler({
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: {
              skills: [],
              provider: 'openai-compatible',
              model: 'kimi-k2.6:cloud',
            },
            resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
          }),
        ),
      } as any,
      backgroundProviderRegistry: backgroundProviderRegistry as any,
    });
    const handler = new BackgroundAgentHandler({
      ...deps,
      backgroundAgentManager: backgroundAgentManager as any,
    } as any);

    const result = await handler.execute(
      { action: 'spawn', prompt: 'do background work' },
      { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' },
    );

    expect(result.status).toBe('success');
    const spawnArgs = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(spawnArgs.provider).toBeUndefined(); // manager picks defaultProvider
    expect(spawnArgs.model).toBeUndefined(); // no cross-provider model leak
  });
});

describe('BackgroundAgentHandler built-in profiles', () => {
  const ctx = { runId: 'r', threadId: 'thread-1', personaId: 'persona-1', requestId: 'q' };
  const waitCtx = { ...ctx, toolWaitSupported: true };
  const builtinProfiles = new Map([
    [
      'researcher',
      {
        name: 'researcher',
        description: 'Reads',
        inherit: 'named-tools',
        hostTools: [],
        resultLimit: 1_000,
        prompt: 'p',
      },
    ],
    [
      'script-writer',
      {
        name: 'script-writer',
        description: 'Writes scripts',
        inherit: 'none',
        hostTools: ['script_manage'],
        resultLimit: 2_000,
        prompt: 'p',
      },
    ],
  ]) as any;

  function scriptService(toolClass: string) {
    return {
      listTools: vi
        .fn()
        .mockImplementation((input: { name: string }) =>
          Promise.resolve(ok([{ name: input.name, toolClass }])),
        ),
    };
  }

  function withCaps(allow: string[]) {
    return {
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { skills: ['search-skill'], provider: 'openai-compatible' },
            resolvedCapabilities: { allow, requireApproval: [] },
          }),
        ),
        listNames: vi.fn().mockReturnValue([]),
        listProfiles: vi.fn().mockReturnValue([{ name: 'TestBot', description: 'A test bot' }]),
      } as any,
    };
  }

  it('refuses a researcher on a write tool before any spawn', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      getScriptService: () => scriptService('write'),
    });
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', profile: 'researcher', tools: ['perplexity.search'] },
      ctx,
    );
    expect(r.status).toBe('error');
    expect(r.error).toContain('perplexity.search is not a read tool');
    expect(backgroundAgentManager.spawn).not.toHaveBeenCalled();
  });

  it('gives a researcher only the named servers, narrowed to the named tools', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      getScriptService: () => scriptService('read'),
    });
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', profile: 'researcher', tools: ['perplexity.search'] },
      ctx,
    );
    expect(r.status).toBe('success');
    const input = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(Object.keys(input.mcpServers)).toEqual(['perplexity']);
    expect(input.mcpServers.perplexity.allowedTools).toEqual(['search']);
    expect(input.allowedMcpTools).toEqual([]);
    expect(input.workerPersonaId).toBe('persona-1');
    expect(input.disableNativeTools).toBe(true);
    expect(input.hasSkills).toBe(false);
    expect(input.threadContext).toBeUndefined();
    expect(input.channelContext).toBeUndefined();
    expect(input.builtinProfile.name).toBe('researcher');
    expect(input.profileName).toBe('researcher');
  });

  it('fails a researcher when the script runtime is off', async () => {
    const { handler } = createHandler({ builtinProfiles });
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', profile: 'researcher', tools: ['perplexity.search'] },
      ctx,
    );
    expect(r.error).toBe('built-in researcher needs the script runtime');
  });

  it('refuses tools for a script-writer and a persona profile', async () => {
    const { handler } = createHandler({ builtinProfiles });
    for (const profile of ['script-writer', 'TestBot', undefined]) {
      const r = await handler.execute(
        { action: 'spawn', prompt: 'x', profile, tools: ['a.b'] },
        ctx,
      );
      expect(r.error).toBe('tools is only allowed for the built-in researcher profile (a persona named researcher replaces it)');
    }
  });

  it('refuses a script-writer without script.manage', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      ...withCaps(['subagent.background']),
    });
    const r = await handler.execute({ action: 'spawn', prompt: 'x', profile: 'script-writer' }, ctx);
    expect(r.error).toBe('script-writer needs script.manage');
    expect(backgroundAgentManager.spawn).not.toHaveBeenCalled();
  });

  it('spawns a script-writer with only script_manage and no servers', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      ...withCaps(['subagent.background', 'script.manage:own']),
    });
    const r = await handler.execute({ action: 'spawn', prompt: 'x', profile: 'script-writer' }, ctx);
    expect(r.status).toBe('success');
    const input = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(input.mcpServers).toEqual({});
    expect(input.allowedMcpTools).toEqual(['script_manage']);
    expect(input.disableNativeTools).toBe(true);
    expect(input.threadContext).toBeUndefined();
  });

  it('returns the cut result when it waited', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    backgroundAgentManager.waitForTask.mockResolvedValue(
      makeTask({ status: 'completed', output: 'a'.repeat(5_000) }),
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    let r;
    try {
      r = await handler.execute({ action: 'spawn', prompt: 'x', wait: true }, waitCtx);
    } finally {
      clock.mockRestore();
    }
    expect(r.status).toBe('success');
    const res = r.result as { result: string; cut: boolean; status: string; taskId: string };
    expect(res.result).toHaveLength(4_000);
    expect(res.cut).toBe(true);
    expect(res.status).toBe('completed');
    expect(backgroundAgentManager.spawn.mock.calls[0][0].waitForSlotMs).toBe(30 * 60_000);
  });

  it('shows the error, not partial output, for a failed waited task', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    backgroundAgentManager.waitForTask.mockResolvedValue(
      makeTask({ status: 'failed', output: 'partial text', error: 'provider crashed' }),
    );
    const r = await handler.execute({ action: 'spawn', prompt: 'x', wait: true }, waitCtx);
    expect(r.result).toMatchObject({ status: 'failed', result: 'provider crashed' });
  });

  it('cuts a built-in result at the profile limit', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      ...withCaps(['subagent.background', 'script.manage:own']),
    });
    backgroundAgentManager.waitForTask.mockResolvedValue(
      makeTask({ status: 'completed', output: 'a'.repeat(5_000) }),
    );
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', profile: 'script-writer', wait: true },
      waitCtx,
    );
    expect((r.result as { result: string }).result).toHaveLength(2_000);
  });

  it('returns running when the wait timed out', async () => {
    const { handler } = createHandler();
    const r = await handler.execute({ action: 'spawn', prompt: 'x', wait: true }, waitCtx);
    expect(r.status).toBe('success');
    expect(r.result).toEqual({ taskId: 'task-1', status: 'running' });
  });

  it('cancels the waited task when the run stops', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const abort = new AbortController();
    abort.abort();
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', wait: true },
      { ...waitCtx, abortSignal: abort.signal },
    );
    expect(r.status).toBe('error');
    expect(r.error).toBe('Run stopped; background task task-1 cancelled');
    expect(backgroundAgentManager.cancel).toHaveBeenCalledWith('task-1');
  });

  it('keeps a waited result deliverable when the run ends without a stop', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const detach = new AbortController();
    backgroundAgentManager.waitForTask.mockImplementation(
      (_id: string, _ms: number, signal: AbortSignal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(null), { once: true });
          detach.abort();
        }),
    );
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', wait: true },
      { ...waitCtx, abortSignal: new AbortController().signal, detachSignal: detach.signal },
    );
    expect(r.status).toBe('success');
    expect(r.result).toEqual({ taskId: 'task-1', status: 'running' });
    expect(backgroundAgentManager.cancel).not.toHaveBeenCalled();
  });

  it('passes the stop and end signals into the slot wait', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const abort = new AbortController();
    const detach = new AbortController();
    await handler.execute(
      { action: 'spawn', prompt: 'x', wait: true },
      { ...waitCtx, abortSignal: abort.signal, detachSignal: detach.signal },
    );
    const input = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(input.abortSignal).toBe(abort.signal);
    expect(input.detachSignal).toBe(detach.signal);
  });

  it('does not wait when the main agent cannot wait that long', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const r = await handler.execute({ action: 'spawn', prompt: 'x', wait: true }, ctx);
    expect(r.status).toBe('success');
    expect(r.result).toEqual({
      taskId: 'task-1',
      status: 'running',
      note: 'wait needs an openai-compatible main agent; the result arrives as a message',
    });
    expect(backgroundAgentManager.spawn.mock.calls[0][0].waitForSlotMs).toBeUndefined();
    expect(backgroundAgentManager.waitForTask).not.toHaveBeenCalled();
  });

  it('clamps the wait to the run time left minus a 30 s margin', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await handler.execute(
        { action: 'spawn', prompt: 'x', wait: true },
        { ...waitCtx, runDeadline: now + 5 * 60_000 },
      );
    } finally {
      clock.mockRestore();
    }
    const bound = 5 * 60_000 - 30_000;
    expect(backgroundAgentManager.spawn.mock.calls[0][0].waitForSlotMs).toBe(bound);
    expect(backgroundAgentManager.waitForTask.mock.calls[0][1]).toBe(bound);
  });

  it('does not wait when the run has no time left to wait', async () => {
    const { handler, backgroundAgentManager } = createHandler();
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', wait: true },
      { ...waitCtx, runDeadline: Date.now() + 20_000 },
    );
    expect(r.status).toBe('success');
    expect(r.result).toMatchObject({ taskId: 'task-1', status: 'running' });
    expect(backgroundAgentManager.spawn).toHaveBeenCalledTimes(1);
    expect(backgroundAgentManager.spawn.mock.calls[0][0].waitForSlotMs).toBeUndefined();
    expect(backgroundAgentManager.waitForTask).not.toHaveBeenCalled();
  });

  it('counts the researcher pre-check against the wait bound', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      getScriptService: () => ({
        listTools: vi.fn().mockImplementation((input: { name: string }) => {
          now += 9_000;
          return Promise.resolve(ok([{ name: input.name, toolClass: 'read' }]));
        }),
      }),
    });
    try {
      await handler.execute(
        {
          action: 'spawn',
          prompt: 'x',
          profile: 'researcher',
          tools: ['perplexity.search'],
          wait: true,
          timeoutMinutes: 5,
        },
        waitCtx,
      );
    } finally {
      clock.mockRestore();
    }
    const bound = 5 * 60_000 - 9_000;
    expect(backgroundAgentManager.spawn.mock.calls[0][0].waitForSlotMs).toBe(bound);
    expect(backgroundAgentManager.waitForTask.mock.calls[0][1]).toBe(bound);
  });

  it('gives a researcher the servers of the caller persona skills', async () => {
    const { SkillResolver } = await import('../../../src/skills/skill-resolver.js');
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      skillResolver: new SkillResolver(makeLogger()),
      getScriptService: () => scriptService('read'),
    });
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', profile: 'researcher', tools: ['perplexity.search'] },
      ctx,
    );
    expect(r.status).toBe('success');
    const input = backgroundAgentManager.spawn.mock.calls[0][0];
    expect(input.mcpServers).toEqual({
      perplexity: {
        transport: 'stdio',
        command: 'npx',
        args: ['perplexity-mcp'],
        env: { API_KEY: 'secret' },
        allowedTools: ['search'],
      },
    });
    expect(input.hasSkills).toBe(false);
    expect(input.personaPrompt).not.toContain('search-skill');
  });

  it('refuses a researcher when the caller skills give no MCP servers', async () => {
    const { handler, backgroundAgentManager } = createHandler({
      builtinProfiles,
      loadedSkills: [{ manifest: { name: 'search-skill' }, resolvedMcpServers: [] }],
      getScriptService: () => scriptService('read'),
    });
    const r = await handler.execute(
      { action: 'spawn', prompt: 'x', profile: 'researcher', tools: ['perplexity.search'] },
      ctx,
    );
    expect(r.status).toBe('error');
    expect(r.error).toBe(
      "researcher needs MCP servers from the caller persona's skills; none are available",
    );
    expect(backgroundAgentManager.spawn).not.toHaveBeenCalled();
  });

  it('lists built-in profiles first', async () => {
    const { handler } = createHandler({ builtinProfiles, ...withCaps(['subagent.background']) });
    const r = await handler.execute({ action: 'profiles' }, ctx);
    const profiles = (r.result as { profiles: any[] }).profiles;
    expect(profiles[0]).toEqual({ name: 'researcher', description: 'Reads', builtIn: true });
    expect(profiles[1].name).toBe('script-writer');
    expect(profiles[2].name).toBe('TestBot');
  });

  describe('a persona named like a built-in profile', () => {
    function withResearcherPersona() {
      const persona = ok({
        config: { skills: [], provider: 'claude-code', model: 'm' },
        resolvedCapabilities: { allow: ['subagent.background'], requireApproval: [] },
      });
      return {
        personaLoader: {
          getByName: vi.fn().mockReturnValue(persona),
          listNames: vi.fn().mockReturnValue(['TestBot', 'researcher']),
          listProfiles: vi.fn().mockReturnValue([
            { name: 'TestBot', description: 'A test bot' },
            { name: 'researcher', description: 'My own researcher' },
          ]),
        } as any,
      };
    }

    it('spawns the persona, not the built-in profile', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        builtinProfiles,
        getScriptService: () => scriptService('read'),
        ...withResearcherPersona(),
      });
      const r = await handler.execute(
        { action: 'spawn', prompt: 'x', profile: 'researcher' },
        ctx,
      );
      expect(r.status).toBe('success');
      const input = backgroundAgentManager.spawn.mock.calls[0][0];
      expect(input.builtinProfile).toBeUndefined();
      expect(input.profileName).toBe('researcher');
    });

    it('lists the persona once and not the built-in of that name', async () => {
      const { handler } = createHandler({ builtinProfiles, ...withResearcherPersona() });
      const r = await handler.execute({ action: 'profiles' }, ctx);
      const profiles = (r.result as { profiles: any[] }).profiles;
      expect(profiles.filter((p) => p.name === 'researcher')).toEqual([
        { name: 'researcher', description: 'My own researcher' },
      ]);
      expect(profiles.map((p) => p.name)).toContain('script-writer');
    });

    it('runs the built-in when no such persona exists', async () => {
      const { handler, backgroundAgentManager } = createHandler({
        builtinProfiles,
        getScriptService: () => scriptService('read'),
      });
      const r = await handler.execute(
        { action: 'spawn', prompt: 'x', profile: 'researcher', tools: ['perplexity.search'] },
        ctx,
      );
      expect(r.status).toBe('success');
      expect(backgroundAgentManager.spawn.mock.calls[0][0].builtinProfile.name).toBe('researcher');
    });
  });
});
