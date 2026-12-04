import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { ClaudeCodeProvider } from '../../../src/providers/claude-code-provider.js';
import type { AgentStreamEvent } from '../../../src/providers/provider.js';

describe('ClaudeCodeProvider', () => {
  const cleanupPaths: string[] = [];
  const provider = new ClaudeCodeProvider({
    enabled: true,
    command: 'claude',
    contextWindowTokens: 200000,
  });

  afterEach(() => {
    for (const path of cleanupPaths) {
      rmSync(path, { recursive: true, force: true });
    }
    cleanupPaths.length = 0;
  });

  it('creates an SDK execution strategy with session resumption enabled', () => {
    const strategy = provider.createExecutionStrategy();

    expect(strategy.type).toBe('sdk');
    expect(strategy.supportsSessionResumption).toBe(true);
    expect(typeof strategy.run).toBe('function');
  });

  it('can report an alias provider name', () => {
    const aliasedProvider = new ClaudeCodeProvider(
      {
        enabled: true,
        command: 'claude',
        contextWindowTokens: 200000,
      },
      'claude-work',
    );

    expect(aliasedProvider.name).toBe('claude-work');
  });

  it('prepares background CLI invocations with provider-native config files', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Refactor the auth module.',
      systemPrompt: 'You are a helpful assistant.',
      mcpServers: {
        hostTools: {
          transport: 'stdio',
          command: 'node',
          args: ['dist/tools/host-tools-mcp-server.js'],
          env: { TALOND_SOCKET: '/tmp/talond.sock' },
          timeoutMs: 180_000,
          toolOutputCap: 12_000,
        },
        remoteBrowser: {
          transport: 'http',
          url: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer token' },
          toolOutputCap: 0,
          timeoutMs: 1_000,
        },
      },
      cwd: '/tmp',
      timeoutMs: 60_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    // Background runs spawn the native Claude Code binary shipped with the
    // Agent SDK's platform package, so a `claude` binary need not be on PATH
    // (this is what makes background runs work inside the docker image).
    expect(invocation.command).toMatch(/claude-agent-sdk-[a-z0-9-]+[\\/]claude(\.exe)?$/);
    expect(existsSync(invocation.command)).toBe(true);
    expect(invocation.stdin).toBe('Refactor the auth module.');
    expect(invocation.cwd).toBe('/tmp');
    expect(invocation.args).toContain('--append-system-prompt');
    expect(invocation.args).toContain('You are a helpful assistant.');
    expect(invocation.args).toContain('--mcp-config');

    const configPath = invocation.args[invocation.args.indexOf('--mcp-config') + 1];
    expect(existsSync(configPath)).toBe(true);
    const parsedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    expect(parsedConfig).toEqual({
      mcpServers: {
        hostTools: {
          type: 'stdio',
          command: 'node',
          args: ['dist/tools/host-tools-mcp-server.js'],
          env: { TALOND_SOCKET: '/tmp/talond.sock' },
        },
        remoteBrowser: {
          type: 'http',
          url: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer token' },
        },
      },
    });
    // Talon runtime MCP limits (per-server timeoutMs/toolOutputCap) must NOT
    // leak into the Claude-native MCP config; the 60_000ms invocation
    // timeout must not become a native per-server timeout either.
    for (const name of ['hostTools', 'remoteBrowser']) {
      expect(parsedConfig).not.toHaveProperty(`mcpServers.${name}.timeoutMs`);
      expect(parsedConfig).not.toHaveProperty(`mcpServers.${name}.toolOutputCap`);
      expect(parsedConfig).not.toHaveProperty(`mcpServers.${name}.timeout`);
    }
    expect(readdirSync(dirname(configPath)).sort()).toEqual(['mcp-config.json']);
  });

  it('keeps MCP tools while restricting OAuth runs to web tools', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Search the docs.',
      systemPrompt: 'You are a helpful assistant.',
      mcpServers: {
        oauthSearch: {
          transport: 'http',
          url: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer token' },
        },
      },
      disableNativeShellAndFilesystemTools: true,
      cwd: '/tmp',
      timeoutMs: 60_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);
    expect(invocation.args).toContain('--tools');
    expect(invocation.args).toContain('WebSearch,WebFetch');
    const configPath = invocation.args[invocation.args.indexOf('--mcp-config') + 1];
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      mcpServers: {
        oauthSearch: {
          type: 'http',
          url: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer token' },
        },
      },
    });
  });

  it('writes an empty MCP config when no background MCP servers are configured', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Ping.',
      systemPrompt: 'You are a helpful assistant.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 60_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    const configPath = invocation.args[invocation.args.indexOf('--mcp-config') + 1];
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      mcpServers: {},
    });
  });

  it('honors an explicitly configured command for background invocations', () => {
    // A non-default command (operator chose a specific path/wrapper) is
    // used verbatim — not replaced by the SDK-bundled CLI.
    const customProvider = new ClaudeCodeProvider({
      enabled: true,
      command: '/opt/claude/bin/claude',
      contextWindowTokens: 200000,
    });

    const result = customProvider.prepareBackgroundInvocation({
      prompt: 'Ping.',
      systemPrompt: 'You are a helpful assistant.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 60_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    expect(invocation.command).toBe('/opt/claude/bin/claude');
    expect(invocation.args[0]).toBe('--print');
  });

  it('parses Claude JSON output into normalized usage and text', () => {
    const result = provider.parseBackgroundResult({
      stdout: JSON.stringify({
        result: 'Finished successfully.',
        total_cost_usd: 0.002,
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          cache_read_input_tokens: 40,
          cache_creation_input_tokens: 10,
        },
      }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    expect(result).toEqual({
      output: 'Finished successfully.',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        totalCostUsd: 0.002,
      },
    });
  });

  it('falls back to raw stdout when the provider output is not JSON', () => {
    const result = provider.parseBackgroundResult({
      stdout: 'plain text output',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    expect(result.output).toBe('plain text output');
    expect(result.usage).toBeUndefined();
  });

  it('estimates context usage from supported Claude cache metrics', () => {
    expect(
      provider.estimateContextUsage({
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 50000,
        cacheWriteTokens: 500,
      }),
    ).toEqual({
      inputTokens: 1000,
      metrics: {
        input_tokens: 1000,
        cache_read_input_tokens: 50000,
        cache_creation_input_tokens: 500,
        cache_total_input_tokens: 50500,
      },
    });
  });

  it('returns err and cleans up the temp dir when writeFileSync throws', async () => {
    // Track whether rmSync was called for our temp dir. We use a wrapper
    // around the real rmSync rather than trying to spy on the non-configurable
    // node:fs named export directly.
    const capturedRmCalls: Array<[string, unknown]> = [];
    const realFs = await import('node:fs');

    // Temporarily replace the module in the registry via doMock + resetModules.
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      let writeCount = 0;
      return {
        ...actual,
        writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
          if (writeCount++ === 0) {
            throw new Error('disk full');
          }
          return actual.writeFileSync(...args);
        },
        rmSync: (path: string, opts: unknown) => {
          capturedRmCalls.push([path, opts]);
          return actual.rmSync(path, opts as Parameters<typeof actual.rmSync>[1]);
        },
      };
    });

    vi.resetModules();

    try {
      const { ClaudeCodeProvider: IsolatedProvider } =
        await import('../../../src/providers/claude-code-provider.js');
      const isolatedProvider = new IsolatedProvider({
        enabled: true,
        command: 'claude',
        contextWindowTokens: 200000,
      });

      const result = isolatedProvider.prepareBackgroundInvocation({
        prompt: 'Test prompt.',
        systemPrompt: 'System.',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 30_000,
      });

      expect(result.isErr()).toBe(true);
      const error = result._unsafeUnwrapErr();
      expect(error.message).toContain('failed to prepare background invocation');
      expect(error.message).toContain('disk full');

      const talonRmCalls = capturedRmCalls.filter(([p]) =>
        p.includes('talon-provider-claude-code-'),
      );
      expect(talonRmCalls.length).toBeGreaterThanOrEqual(1);
      expect(talonRmCalls[0][1]).toEqual({ recursive: true, force: true });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
      // Suppress unused-variable lint warning
      void realFs;
    }
  });

  it('createExecutionStrategy returns the correct shape with a run method', () => {
    const strategy = provider.createExecutionStrategy();

    expect(strategy).toMatchObject({
      type: 'sdk',
      supportsSessionResumption: true,
    });
    expect(typeof strategy.run).toBe('function');
    // run must return an async iterable (has Symbol.asyncIterator)
    const iterable = strategy.run({
      prompt: 'hi',
      systemPrompt: '',
      model: 'claude-3-5-sonnet-20241022',
      mcpServers: {},
      cwd: '/tmp',
      maxTurns: 1,
      timeoutMs: 30_000,
    });
    expect(iterable).toBeDefined();
    expect(typeof iterable[Symbol.asyncIterator]).toBe('function');
  });

  it('passes SDK MCP server instances through to the Claude SDK strategy', async () => {
    const sdkInstance = { connect: vi.fn() };
    const queryMock = vi.fn(() =>
      (async function* () {
        yield {
          type: 'result',
          result: 'Finished.',
          session_id: 'session-001',
          usage: {
            input_tokens: 1,
            output_tokens: 1,
          },
          is_error: false,
        };
      })(),
    );

    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: queryMock,
    }));

    try {
      const strategy = provider.createExecutionStrategy();

      for await (const _event of strategy.run({
        prompt: 'Inspect SDK MCP',
        systemPrompt: 'You are helpful.',
        model: 'claude-3-5-sonnet-20241022',
        mcpServers: {
          inProcess: {
            transport: 'sdk',
            instance: sdkInstance,
          },
          remoteBrowser: {
            transport: 'http',
            url: 'https://mcp.example.test',
          },
        },
        cwd: '/tmp',
        maxTurns: 4,
        timeoutMs: 30_000,
        disableNativeShellAndFilesystemTools: true,
      })) {
        // drain iterable
      }

      expect(queryMock).toHaveBeenCalledWith({
        prompt: 'Inspect SDK MCP',
        options: expect.objectContaining({
          mcpServers: {
            inProcess: sdkInstance,
            remoteBrowser: {
              type: 'http',
              url: 'https://mcp.example.test',
            },
          },
          tools: ['WebSearch', 'WebFetch'],
        }),
      });
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });

  describe('steering (streaming input)', () => {
    type Streamed = {
      type: 'user';
      message: { content: string };
      uuid?: string;
      priority?: string;
      client_composed?: boolean;
    };

    function steeringSpy() {
      let deliver: ((m: { id: string; content: string }) => void) | undefined;
      return {
        attach: vi.fn((fn: (m: { id: string; content: string }) => void) => {
          deliver = fn;
        }),
        consumed: vi.fn(),
        close: vi.fn(),
        send: (id: string, content: string) => deliver!({ id, content }),
      };
    }

    const runInput = (steering: unknown) => ({
      prompt: 'put 5 milk on the list',
      systemPrompt: '',
      model: 'claude-test',
      mcpServers: {},
      cwd: '/tmp',
      maxTurns: 5,
      timeoutMs: 30_000,
      steering: steering as never,
    });

    it('folds a message sent mid-turn into the running turn and ends the query', async () => {
      const steer = steeringSpy();
      const seen: Streamed[] = [];
      const queryMock = vi.fn((args: { prompt: AsyncIterable<Streamed> }) =>
        (async function* () {
          const input = args.prompt[Symbol.asyncIterator]();
          seen.push((await input.next()).value as Streamed);
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Adding 5. ' }] } };
          // The user writes while a tool runs.
          steer.send('11111111-1111-4111-8111-111111111111', 'make that 2');
          seen.push((await input.next()).value as Streamed);
          yield {
            type: 'assistant',
            user_message_uuids: ['11111111-1111-4111-8111-111111111111'],
            message: { content: [{ type: 'text', text: 'Changed to 2.' }] },
          };
          yield {
            type: 'result',
            result: 'Changed to 2.',
            session_id: 's1',
            usage: { input_tokens: 10, output_tokens: 4 },
            is_error: false,
            user_message_uuids: ['first', '11111111-1111-4111-8111-111111111111'],
          };
          // The provider must end the input once everything is answered.
          const end = await input.next();
          if (!end.done) throw new Error('input stream should be closed');
        })(),
      );
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        const events: AgentStreamEvent[] = [];
        let closedAtTurnEnd: boolean | undefined;
        for await (const event of provider.createExecutionStrategy().run(runInput(steer))) {
          events.push(event);
          // Nothing pending: the input is closed before the last turn_end, so
          // the runner knows the run is done working.
          if (event.type === 'turn_end') closedAtTurnEnd = steer.close.mock.calls.length > 0;
        }
        expect(closedAtTurnEnd).toBe(true);
        expect(steer.attach).toHaveBeenCalledTimes(1);
        expect(seen[0]).toMatchObject({ type: 'user', message: { content: 'put 5 milk on the list' } });
        // The prompt carries a client uuid so the CLI echoes consumption.
        expect(typeof seen[0]!.uuid).toBe('string');
        expect(seen[0]).not.toHaveProperty('client_composed');
        expect(seen[1]).toMatchObject({
          uuid: '11111111-1111-4111-8111-111111111111',
          priority: 'next',
          client_composed: true,
          message: { content: 'make that 2' },
        });
        expect(steer.consumed).toHaveBeenCalledTimes(1);
        expect(steer.consumed).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
        expect(steer.close).toHaveBeenCalled();
        expect(events.filter((e) => e.type === 'result')).toHaveLength(1);
      } finally {
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });

    it('waits for the follow-up turn of a message that missed the turn, and sums usage', async () => {
      const steer = steeringSpy();
      const queryMock = vi.fn((args: { prompt: AsyncIterable<Streamed> }) =>
        (async function* () {
          const input = args.prompt[Symbol.asyncIterator]();
          await input.next();
          yield { type: 'result', result: 'Added 5.', session_id: 's1', usage: { input_tokens: 10, output_tokens: 2 }, total_cost_usd: 0.01, is_error: false, user_message_uuids: ['first'] };
          // The message is sent right after the first turn ended.
          steer.send('22222222-2222-4222-8222-222222222222', 'make that 2');
          await input.next();
          yield { type: 'result', result: 'Changed to 2.', session_id: 's1', usage: { input_tokens: 12, output_tokens: 3 }, total_cost_usd: 0.02, is_error: false, user_message_uuids: ['22222222-2222-4222-8222-222222222222'] };
          const end = await input.next();
          if (!end.done) throw new Error('input stream should be closed');
        })(),
      );
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        const events: AgentStreamEvent[] = [];
        // The send happens before the provider sees the first result, so the
        // stream must still be open: deliver through the steering callback.
        for await (const event of provider.createExecutionStrategy().run(runInput(steer))) {
          events.push(event);
        }
        const results = events.filter((e) => e.type === 'result');
        expect(results).toHaveLength(1);
        const result = results[0]!.type === 'result' ? results[0]!.result : null;
        expect(result).toMatchObject({
          output: 'Added 5.\n\nChanged to 2.',
          sessionId: 's1',
          // Tokens are per turn (summed); total_cost_usd is cumulative (last wins).
          usage: { inputTokens: 22, outputTokens: 5, totalCostUsd: 0.02 },
          // Rotation gates on the last turn, not the sum.
          lastStepUsage: { inputTokens: 12, outputTokens: 3 },
          isError: false,
        });
        // Each turn ends with turn_end so the runner delivers it separately.
        expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(2);
        expect(steer.consumed).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222');
      } finally {
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });

    it('ends the query when no follow-up turn starts, leaving the message unconsumed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const steer = steeringSpy();
      const queryMock = vi.fn((args: { prompt: AsyncIterable<Streamed> }) =>
        (async function* () {
          const input = args.prompt[Symbol.asyncIterator]();
          await input.next();
          steer.send('33333333-3333-4333-8333-333333333333', 'make that 2');
          yield { type: 'result', result: 'Added 5.', usage: {}, is_error: false, user_message_uuids: ['first'] };
          // The SDK reads the late message but never answers it.
          await input.next();
          const end = await input.next();
          if (!end.done) throw new Error('input stream should be closed');
        })(),
      );
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        let finished = false;
        const done = (async () => {
          for await (const _e of provider.createExecutionStrategy().run(runInput(steer))) {
            // drain
          }
          finished = true;
        })();
        // Advance fake time until the run ends, bounded by real time: on a cold
        // module cache the provider may arm its guard only after a while.
        const deadline = Date.now() + 4_000;
        while (!finished && Date.now() < deadline) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await vi.advanceTimersByTimeAsync(1_000);
        }
        await done;
        expect(steer.consumed).not.toHaveBeenCalled();
        expect(steer.close).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });

    it('a system frame after the turn does not disarm the follow-up guard', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const steer = steeringSpy();
      const queryMock = vi.fn((args: { prompt: AsyncIterable<Streamed> }) =>
        (async function* () {
          const input = args.prompt[Symbol.asyncIterator]();
          await input.next();
          steer.send('44444444-4444-4444-8444-444444444444', 'make that 2');
          yield { type: 'result', result: 'Added 5.', usage: {}, is_error: false, user_message_uuids: ['first'] };
          // A non-turn frame (e.g. a session-state notice) arrives, then nothing.
          yield { type: 'system', subtype: 'session_state' };
          await input.next();
          const end = await input.next();
          if (!end.done) throw new Error('input stream should be closed');
        })(),
      );
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        let finished = false;
        const done = (async () => {
          for await (const _e of provider.createExecutionStrategy().run(runInput(steer))) {
            // drain
          }
          finished = true;
        })();
        const deadline = Date.now() + 4_000;
        while (!finished && Date.now() < deadline) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await vi.advanceTimersByTimeAsync(1_000);
        }
        await done;
        expect(finished).toBe(true);
        expect(steer.consumed).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });

    it('flags a turn that ended in an error result', async () => {
      const steer = steeringSpy();
      const queryMock = vi.fn((args: { prompt: AsyncIterable<Streamed> }) =>
        (async function* () {
          await args.prompt[Symbol.asyncIterator]().next();
          yield { type: 'result', result: 'boom', usage: {}, is_error: true };
        })(),
      );
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        const events: AgentStreamEvent[] = [];
        for await (const e of provider.createExecutionStrategy().run(runInput(steer))) events.push(e);
        expect(events.find((e) => e.type === 'turn_end')).toEqual({ type: 'turn_end', isError: true });
      } finally {
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });

    it('accepts the singular user_message_uuid when the list is missing', async () => {
      const steer = steeringSpy();
      const queryMock = vi.fn((args: { prompt: AsyncIterable<Streamed> }) =>
        (async function* () {
          const input = args.prompt[Symbol.asyncIterator]();
          await input.next();
          steer.send('55555555-5555-4555-8555-555555555555', 'make that 2');
          await input.next();
          yield { type: 'result', result: 'ok', usage: {}, is_error: false, user_message_uuid: '55555555-5555-4555-8555-555555555555' };
          await input.next();
        })(),
      );
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        for await (const _e of provider.createExecutionStrategy().run(runInput(steer))) {
          // drain
        }
        expect(steer.consumed).toHaveBeenCalledWith('55555555-5555-4555-8555-555555555555');
      } finally {
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });

    it('without steering the prompt stays a plain string', async () => {
      let promptArg: unknown;
      const queryMock = vi.fn((args: { prompt: unknown }) => {
        promptArg = args.prompt;
        return (async function* () {
          yield { type: 'result', result: 'ok', usage: {}, is_error: false };
        })();
      });
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
      try {
        for await (const _e of provider.createExecutionStrategy().run({ ...runInput(undefined), steering: undefined })) {
          // drain
        }
        expect(promptArg).toBe('put 5 milk on the list');
      } finally {
        vi.doUnmock('@anthropic-ai/claude-agent-sdk');
      }
    });
  });

  it('aborts the SDK query when the run abort signal fires', async () => {
    let capturedController: AbortController | undefined;
    const queryMock = vi.fn((args: { options: { abortController?: AbortController } }) => {
      capturedController = args.options.abortController;
      return (async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } };
        yield { type: 'result', result: 'done', usage: {}, is_error: false };
      })();
    });
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));

    try {
      const runAbort = new AbortController();
      const strategy = provider.createExecutionStrategy();
      const iterator = strategy
        .run({
          prompt: 'long task',
          systemPrompt: '',
          model: 'claude-test',
          mcpServers: {},
          cwd: '/tmp',
          maxTurns: 1,
          timeoutMs: 30_000,
          abortSignal: runAbort.signal,
        })
        [Symbol.asyncIterator]();
      await iterator.next();
      expect(capturedController).toBeInstanceOf(AbortController);
      expect(capturedController!.signal.aborted).toBe(false);
      runAbort.abort();
      expect(capturedController!.signal.aborted).toBe(true);
      await iterator.return?.(undefined);
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });

  it('parseBackgroundResult with timedOut:true preserves the flag and surfaces stderr', () => {
    const result = provider.parseBackgroundResult({
      stdout: '',
      stderr: 'process killed after timeout',
      exitCode: null,
      timedOut: true,
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe('process killed after timeout');
    // stdout was empty so output falls back to the raw empty string
    expect(result.output).toBe('');
  });

  it('parseBackgroundResult extracts JSON result even when exitCode is non-zero', () => {
    const result = provider.parseBackgroundResult({
      stdout: JSON.stringify({
        result: 'Partial output before crash.',
        usage: { input_tokens: 50, output_tokens: 10 },
      }),
      stderr: 'something went wrong',
      exitCode: 1,
      timedOut: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.output).toBe('Partial output before crash.');
    expect(result.usage).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
      totalCostUsd: undefined,
    });
  });

  it('estimateContextUsage returns ratio 0 when all token counts are zero', () => {
    const result = provider.estimateContextUsage({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    expect(result).toEqual({
      inputTokens: 0,
      metrics: {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_total_input_tokens: 0,
      },
    });
  });

  // ---------------------------------------------------------------------------
  // TALOND_TRACEPARENT env var injection (F4)
  // ---------------------------------------------------------------------------

  it('includes TALOND_TRACEPARENT in env when traceparent is provided', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Do something.',
      systemPrompt: 'You are helpful.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 30_000,
      traceparent: '00-abc123-def456-01',
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    expect(invocation.env).toEqual(
      expect.objectContaining({ TALOND_TRACEPARENT: '00-abc123-def456-01' }),
    );
  });

  it('does not set env when traceparent is not provided', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Do something.',
      systemPrompt: 'You are helpful.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 30_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    // env should be undefined (or not contain TALOND_TRACEPARENT)
    expect(invocation.env?.TALOND_TRACEPARENT).toBeUndefined();
  });

  it('includes --model flag when input.model is set', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Do something.',
      systemPrompt: 'You are helpful.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 30_000,
      model: 'claude-opus-4-6',
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    const modelIndex = invocation.args.indexOf('--model');
    expect(modelIndex).toBeGreaterThan(-1);
    expect(invocation.args[modelIndex + 1]).toBe('claude-opus-4-6');
  });

  it('does not include --model flag when input.model is not set', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Do something.',
      systemPrompt: 'You are helpful.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 30_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    expect(invocation.args).not.toContain('--model');
  });

  it('prepareBackgroundInvocation with empty mcpServers writes a valid empty JSON config', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Empty servers test.',
      systemPrompt: 'Be brief.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 10_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    const configPath = invocation.args[invocation.args.indexOf('--mcp-config') + 1];
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    expect(parsed).toEqual({ mcpServers: {} });
    // Confirm the written config is valid JSON (no parse errors would reach here)
    expect(typeof configPath).toBe('string');
    expect(existsSync(configPath)).toBe(true);
  });

  it('emits tool events for tool_use blocks inside assistant content', async () => {
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () =>
        (async function* () {
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Let me inspect that file.' },
                {
                  type: 'tool_use',
                  id: 'toolu_001',
                  name: 'Read',
                  input: { file_path: 'README.md' },
                  caller: 'direct',
                },
              ],
            },
          };
          yield {
            type: 'result',
            result: 'Finished.',
            session_id: 'session-001',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
            },
            is_error: false,
          };
        })(),
    }));

    try {
      const events: Array<Record<string, unknown>> = [];
      const strategy = provider.createExecutionStrategy();

      for await (const event of strategy.run({
        prompt: 'Inspect README',
        systemPrompt: 'You are helpful.',
        model: 'claude-3-5-sonnet-20241022',
        mcpServers: {},
        cwd: '/tmp',
        maxTurns: 4,
        timeoutMs: 30_000,
      })) {
        events.push(event as Record<string, unknown>);
      }

      expect(events).toContainEqual({
        type: 'tool_event',
        messageType: 'tool_use',
        tool: 'Read',
        toolUseId: 'toolu_001',
        input: { file_path: 'README.md' },
        subtype: undefined,
      });
      expect(events).toContainEqual({
        type: 'text',
        content: 'Let me inspect that file.',
      });
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });

  it('emits tool events for mcp_tool_use blocks inside assistant content', async () => {
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () =>
        (async function* () {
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
            result: 'Finished.',
            session_id: 'session-001',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
            },
            is_error: false,
          };
        })(),
    }));

    try {
      const events: Array<Record<string, unknown>> = [];
      const strategy = provider.createExecutionStrategy();

      for await (const event of strategy.run({
        prompt: 'Inspect memory',
        systemPrompt: 'You are helpful.',
        model: 'claude-3-5-sonnet-20241022',
        mcpServers: {},
        cwd: '/tmp',
        maxTurns: 4,
        timeoutMs: 30_000,
      })) {
        events.push(event as Record<string, unknown>);
      }

      expect(events).toContainEqual({
        type: 'tool_event',
        messageType: 'mcp_tool_use',
        tool: 'memory_access',
        toolUseId: 'mcpu_001',
        input: { operation: 'read', key: 'profile' },
        serverName: '__talond_host_tools',
        subtype: undefined,
      });
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });

  it('emits tool result events from user tool_result blocks', async () => {
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () =>
        (async function* () {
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
            result: 'Finished.',
            session_id: 'session-001',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
            },
            is_error: false,
          };
        })(),
    }));

    try {
      const events: Array<Record<string, unknown>> = [];
      const strategy = provider.createExecutionStrategy();

      for await (const event of strategy.run({
        prompt: 'Inspect README',
        systemPrompt: 'You are helpful.',
        model: 'claude-3-5-sonnet-20241022',
        mcpServers: {},
        cwd: '/tmp',
        maxTurns: 4,
        timeoutMs: 30_000,
      })) {
        events.push(event as Record<string, unknown>);
      }

      expect(events).toContainEqual({
        type: 'tool_event',
        messageType: 'tool_result',
        toolUseId: 'toolu_001',
        output: 'README contents',
        isError: false,
      });
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });
});
