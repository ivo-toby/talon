import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from '../../../src/providers/openai-compatible-provider.js';
import type { AgentStreamEvent } from '../../../src/providers/provider.js';

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawn: vi.fn(),
  };
});

const { spawn: mockedSpawn } = await import('node:child_process');

interface FakeChildOptions {
  stdoutLines: string[];
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
}

function makeFakeChild(options: FakeChildOptions): EventEmitter & {
  stdout: Readable;
  stderr: Readable;
  stdin: PassThrough;
  kill: (signal?: string) => boolean;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const child = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: Readable;
    stdin: PassThrough;
    kill: (signal?: string) => boolean;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = stdin;
  child.kill = vi.fn().mockReturnValue(true);

  const exitCode = options.exitCode ?? 0;
  const delayMs = options.delayMs ?? 0;

  setTimeout(() => {
    for (const line of options.stdoutLines) {
      stdout.write(`${line}\n`);
    }
    if (options.stderr) {
      stderr.write(options.stderr);
    }
    stdout.end();
    stderr.end();
    // The agent-runner expects `close` with the exit code after the streams end.
    setImmediate(() => {
      child.emit('close', exitCode);
    });
  }, delayMs);

  return child;
}

describe('OpenAiCompatibleProvider', () => {
  function makeProvider() {
    return new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'qwen3-coder:30b',
        baseUrl: 'http://127.0.0.1:11434/v1',
      },
    });
  }

  it('can report an alias provider name', () => {
    const provider = new OpenAiCompatibleProvider(
      {
        enabled: true,
        command: 'node',
        contextWindowTokens: 256_000,
        options: {
          defaultModel: 'qwen3-coder:30b',
          baseUrl: 'http://127.0.0.1:11434/v1',
        },
      },
      {},
      'ollama-mac',
    );

    expect(provider.name).toBe('ollama-mac');
  });

  it('sends promptParts instead of prompt, and prompt when there are no parts', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 8_000,
      options: { defaultModel: 'qwen', baseUrl: 'http://127.0.0.1:8080/v1' },
    });
    const base = {
      prompt: 'one\n\ntwo',
      systemPrompt: 's',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 10_000,
      model: 'qwen',
    };
    const payloadOf = (extra: Record<string, unknown>) =>
      JSON.parse(
        provider.prepareBackgroundInvocation({ ...base, ...extra })._unsafeUnwrap().stdin,
      ) as Record<string, unknown>;

    const split = payloadOf({ promptParts: ['one', 'two'] });
    expect(split.promptParts).toEqual(['one', 'two']);
    expect(split).not.toHaveProperty('prompt');

    const singlePart = payloadOf({ promptParts: ['only'] });
    expect(singlePart.promptParts).toEqual(['only']);
    expect(singlePart).not.toHaveProperty('prompt');

    expect(split).not.toHaveProperty('splitHistoryMessages');

    const plain = payloadOf({});
    expect(plain.prompt).toBe('one\n\ntwo');
    expect(plain).not.toHaveProperty('promptParts');
  });

  it('forwards splitHistoryMessages only when the option is true', () => {
    const payloadFor = (option: unknown) => {
      const provider = new OpenAiCompatibleProvider({
        enabled: true,
        command: 'node',
        contextWindowTokens: 8_000,
        options: {
          defaultModel: 'qwen',
          baseUrl: 'http://127.0.0.1:8080/v1',
          ...(option === undefined ? {} : { splitHistoryMessages: option }),
        },
      });
      return JSON.parse(
        provider
          .prepareBackgroundInvocation({
            prompt: 'x',
            promptParts: ['a', 'b'],
            systemPrompt: 's',
            mcpServers: {},
            cwd: '/tmp',
            timeoutMs: 10_000,
            model: 'qwen',
          })
          ._unsafeUnwrap().stdin,
      ) as Record<string, unknown>;
    };
    expect(payloadFor(true).splitHistoryMessages).toBe(true);
    expect(payloadFor(false)).not.toHaveProperty('splitHistoryMessages');
    expect(payloadFor(undefined)).not.toHaveProperty('splitHistoryMessages');
  });

  it('passes promptParts and splitHistoryMessages to the wrapper on the foreground run path', async () => {
    let stdin = '';
    vi.mocked(mockedSpawn).mockImplementation((() => {
      const child = makeFakeChild({
        stdoutLines: [
          JSON.stringify({ type: 'result', output: 'ok', usage: { inputTokens: 1, outputTokens: 1 } }),
        ],
      });
      child.stdin.on('data', (chunk: Buffer) => {
        stdin += chunk.toString();
      });
      return child;
    }) as unknown as typeof mockedSpawn);
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 8_000,
      options: {
        defaultModel: 'qwen',
        baseUrl: 'http://127.0.0.1:8080/v1',
        splitHistoryMessages: true,
      },
    });
    for await (const _event of provider.createExecutionStrategy().run({
      threadId: 'thread-test',
      prompt: 'joined',
      promptParts: ['one', 'two'],
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'qwen',
      maxTurns: 5,
      timeoutMs: 10_000,
    })) {
      // drain
    }
    const payload = JSON.parse(stdin.split('\n')[0]!) as Record<string, unknown>;
    expect(payload.promptParts).toEqual(['one', 'two']);
    expect(payload.splitHistoryMessages).toBe(true);
    expect(payload).not.toHaveProperty('prompt');
  });

  it('forwards options.toolOutputCap to the wrapper payload when configured', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 8_000,
      options: {
        defaultModel: 'qwen2.5-coder:7b',
        baseUrl: 'http://127.0.0.1:11434/v1',
        toolOutputCap: 2048,
      },
    });
    const result = provider.prepareBackgroundInvocation({
      prompt: 'hi',
      systemPrompt: 's',
      mcpServers: {
        remoteDocs: {
          transport: 'http',
          url: 'https://mcp.example.test',
          toolOutputCap: 0,
          timeoutMs: 180_000,
        },
      },
      cwd: '/tmp',
      timeoutMs: 10_000,
      model: 'qwen2.5-coder:7b',
    });
    expect(result.isOk()).toBe(true);
    const payload = JSON.parse(result._unsafeUnwrap().stdin) as Record<string, unknown>;
    // Provider-level cap must be forwarded independently of any per-server
    // limit; the per-server cap of 0 (disable) is preserved as-is and does
    // not mask or replace the provider cap.
    expect(payload.toolOutputCap).toBe(2048);
    expect(payload['mcpServers']).toMatchObject({
      remoteDocs: {
        toolOutputCap: 0,
        timeoutMs: 180_000,
      },
    });
  });

  it('wraps options.providerOptions under the configured providerId', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      type: 'openai-compatible',
      command: 'node',
      contextWindowTokens: 128_000,
      options: {
        defaultModel: 'qwen3-coder:30b',
        baseUrl: 'http://mac.local:11434/v1',
        providerId: 'ollama-mac',
        providerOptions: {
          chat_template_kwargs: {
            enable_thinking: false,
          },
        },
      },
    });

    const result = provider.prepareBackgroundInvocation({
      prompt: 'hi',
      systemPrompt: 's',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 10_000,
      model: 'qwen3-coder:30b',
    });

    expect(result.isOk()).toBe(true);
    const payload = JSON.parse(result._unsafeUnwrap().stdin) as Record<string, unknown>;
    expect(payload.providerId).toBe('ollama-mac');
    expect(payload.providerOptions).toEqual({
      'ollama-mac': {
        chat_template_kwargs: {
          enable_thinking: false,
        },
      },
    });
  });

  it('passes persona reasoningEffort to Responses wrapper payload while preserving provider reasoning options', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      type: 'openai-compatible',
      command: 'node',
      contextWindowTokens: 128_000,
      options: {
        defaultModel: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:8000/v1',
        providerId: 'openai',
        apiMode: 'responses',
        providerOptions: {
          reasoning: {
            effort: 'medium',
            summary: 'auto',
          },
          text: {
            verbosity: 'low',
          },
        },
      },
    });

    const result = provider.prepareBackgroundInvocation({
      prompt: 'hi',
      systemPrompt: 's',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 10_000,
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });

    expect(result.isOk()).toBe(true);
    const payload = JSON.parse(result._unsafeUnwrap().stdin) as Record<string, unknown>;
    expect(payload.apiMode).toBe('responses');
    expect(payload.reasoningEffort).toBe('high');
    expect(payload.providerOptions).toEqual({
      openai: {
        reasoning: {
          effort: 'medium',
          summary: 'auto',
        },
        text: {
          verbosity: 'low',
        },
      },
    });
  });

  it('forwards max and ultra reasoningEffort to Responses wrapper payload', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      type: 'openai-compatible',
      command: 'node',
      contextWindowTokens: 128_000,
      options: {
        defaultModel: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:8000/v1',
        providerId: 'openai',
        apiMode: 'responses',
      },
    });

    for (const reasoningEffort of ['max', 'ultra'] as const) {
      const result = provider.prepareBackgroundInvocation({
        prompt: 'hi',
        systemPrompt: 's',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 10_000,
        model: 'gpt-5.4',
        reasoningEffort,
      });

      expect(result.isOk()).toBe(true);
      const payload = JSON.parse(result._unsafeUnwrap().stdin) as Record<string, unknown>;
      expect(payload.reasoningEffort).toBe(reasoningEffort);
    }
  });

  it('returns a deterministic error for reasoningEffort with chat-completions mode', () => {
    const provider = makeProvider();

    const result = provider.prepareBackgroundInvocation({
      prompt: 'hi',
      systemPrompt: 's',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 10_000,
      model: 'qwen3-coder:30b',
      reasoningEffort: 'low',
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain(
      'reasoningEffort requires openai-compatible apiMode: responses',
    );
  });

  it('creates a stateless streaming SDK execution strategy for foreground runs', () => {
    const provider = makeProvider();
    const strategy = provider.createExecutionStrategy();

    expect(strategy.type).toBe('sdk');
    expect(strategy.supportsSessionResumption).toBe(false);
    expect(typeof strategy.run).toBe('function');
  });

  it('creates a resumable SDK strategy when previous-response session mode is enabled', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'qwen3.5-9b-optiq-4bit',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiMode: 'responses',
        sessionMode: 'previous_response_id',
      },
    });

    const strategy = provider.createExecutionStrategy();

    expect(strategy.type).toBe('sdk');
    expect(strategy.supportsSessionResumption).toBe(true);
    expect(strategy.requiresContinuationAfterContextRotation).toBe(true);
  });

  it('does not mark stateless Responses API mode as session-resumable', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'qwen3.5-9b-optiq-4bit',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiMode: 'responses',
        sessionMode: 'none',
      },
    });

    const strategy = provider.createExecutionStrategy();

    expect(strategy.type).toBe('sdk');
    expect(strategy.supportsSessionResumption).toBe(false);
  });

  it('treats legacy omlxResponses as stateful Responses API mode', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'qwen3.5-9b-optiq-4bit',
        baseUrl: 'http://127.0.0.1:8000/v1',
        omlxResponses: true,
      },
    });

    const strategy = provider.createExecutionStrategy();

    expect(strategy.type).toBe('sdk');
    expect(strategy.supportsSessionResumption).toBe(true);
  });

  it('passes Responses API mode and previous response ids to the wrapper payload', async () => {
    const capturedStdin: string[] = [];
    vi.mocked(mockedSpawn).mockImplementation((() => {
      const child = makeFakeChild({
        stdoutLines: [
          JSON.stringify({
            type: 'result',
            output: 'ok',
            sessionId: 'resp-new',
            usage: { inputTokens: 5, outputTokens: 1 },
          }),
        ],
      });
      child.stdin.on('data', (chunk: Buffer) => {
        capturedStdin.push(chunk.toString('utf8'));
      });
      return child;
    }) as unknown as typeof mockedSpawn);

    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'qwen3.5-9b-optiq-4bit',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiMode: 'responses',
        sessionMode: 'previous_response_id',
      },
    });
    const strategy = provider.createExecutionStrategy();
    const events: AgentStreamEvent[] = [];

    for await (const event of strategy.run({
      threadId: 'thread-test',
      prompt: 'continue',
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'qwen3.5-9b-optiq-4bit',
      maxTurns: 10,
      timeoutMs: 5_000,
      sessionId: 'resp-prev',
    })) {
      events.push(event);
    }

    const payload = JSON.parse(capturedStdin.join('')) as Record<string, unknown>;
    expect(payload.apiMode).toBe('responses');
    expect(payload.sessionMode).toBe('previous_response_id');
    expect(payload).not.toHaveProperty('omlxResponses');
    expect(payload.previousResponseId).toBe('resp-prev');
    expect(payload).not.toHaveProperty('maxSteps');
    expect(payload.threadId).toBe('thread-test');

    const resultEvent = events.find((event) => event.type === 'result');
    expect(resultEvent).toBeDefined();
    if (resultEvent?.type === 'result') {
      expect(resultEvent.result.sessionId).toBe('resp-new');
    }
  });

  it('passes persona reasoningEffort to foreground Responses wrapper payload', async () => {
    const capturedStdin: string[] = [];
    vi.mocked(mockedSpawn).mockImplementation((() => {
      const child = makeFakeChild({
        stdoutLines: [
          JSON.stringify({
            type: 'result',
            output: 'ok',
            sessionId: 'resp-new',
            usage: { inputTokens: 5, outputTokens: 1 },
          }),
        ],
      });
      child.stdin.on('data', (chunk: Buffer) => {
        capturedStdin.push(chunk.toString('utf8'));
      });
      return child;
    }) as unknown as typeof mockedSpawn);

    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiMode: 'responses',
      },
    });
    const strategy = provider.createExecutionStrategy();

    for await (const _event of strategy.run({
      threadId: 'thread-test',
      prompt: 'continue',
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'gpt-5.4',
      maxTurns: 10,
      timeoutMs: 5_000,
      reasoningEffort: 'xhigh',
    })) {
      // Exhaust the stream so stdin is captured.
    }

    const payload = JSON.parse(capturedStdin.join('')) as Record<string, unknown>;
    expect(payload.apiMode).toBe('responses');
    expect(payload.reasoningEffort).toBe('xhigh');
  });

  it('returns an error when neither input.model nor defaultModel is configured', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        baseUrl: 'http://127.0.0.1:11434/v1',
      },
    });

    const result = provider.prepareBackgroundInvocation({
      prompt: 'Read the repo and summarize the result.',
      systemPrompt: 'You are a helpful coding agent.',
      mcpServers: {},
      cwd: '/workspace/repo',
      timeoutMs: 60_000,
      model: undefined,
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain(
      'OpenAI-compatible provider requires input.model or providers.<name>.options.defaultModel',
    );
  });

  it('returns an error when no baseUrl is configured', () => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 256_000,
      options: {
        defaultModel: 'qwen3-coder:30b',
      },
    });

    const result = provider.prepareBackgroundInvocation({
      prompt: 'Read the repo and summarize the result.',
      systemPrompt: 'You are a helpful coding agent.',
      mcpServers: {},
      cwd: '/workspace/repo',
      timeoutMs: 60_000,
      model: undefined,
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain(
      'OpenAI-compatible provider requires providers.<name>.options.baseUrl, or auth.providers.<options.providerId>.baseURL, or auth.providers.openai-compatible.baseURL',
    );
  });

  it('prepares background invocations for the bundled wrapper with MCP server config and provider options', () => {
    const provider = makeProvider();

    const result = provider.prepareBackgroundInvocation({
      prompt: 'Read the repo and summarize the result.',
      systemPrompt: 'You are a helpful coding agent.',
      mcpServers: {
        hostTools: {
          transport: 'stdio',
          command: 'node',
          args: ['dist/tools/host-tools-mcp-server.js'],
          env: { TALOND_SOCKET: '/tmp/talond.sock' },
          timeoutMs: 180_000,
          toolOutputCap: 12_000,
        },
        remoteDocs: {
          transport: 'http',
          url: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer test-token' },
          toolOutputCap: 0,
          timeoutMs: 1_000,
        },
        sseFeed: {
          transport: 'sse',
          url: 'https://sse.example.test',
          headers: { 'X-Test': 'abc' },
        },
        inProcess: {
          transport: 'sdk',
          instance: { connect: vi.fn() },
        },
      },
      cwd: '/workspace/repo',
      timeoutMs: 60_000,
      model: 'qwen3-coder:30b',
      disableNativeShellAndFilesystemTools: true,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();

    expect(invocation.command).toBe('node');
    expect(invocation.cwd).toBe('/workspace/repo');
    expect(invocation.timeoutMs).toBe(60_000);
    // Background invocations allocate a temp result file that must be
    // cleaned up after the run and threaded to the background runner via
    // resultFiles.lastMessagePath.
    expect(invocation.cleanupPaths).toHaveLength(2);
    expect(invocation.cleanupPaths[0]).toMatch(/talon-openai-compat-.*\/last-message\.txt$/);
    expect(invocation.resultFiles?.lastMessagePath).toBe(invocation.cleanupPaths[0]);
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/providers\/openai-compatible\/agent-cli\/index\.(ts|js)$/),
      ]),
    );

    const payload = JSON.parse(invocation.stdin) as Record<string, unknown>;
    expect(payload).toMatchObject({
      prompt: 'Read the repo and summarize the result.',
      systemPrompt: 'You are a helpful coding agent.',
      cwd: '/workspace/repo',
      model: 'qwen3-coder:30b',
      baseUrl: 'http://127.0.0.1:11434/v1',
      // Background invocations must disable streaming so the wrapper emits
      // only the terminal result/error event — otherwise the background
      // stdout buffer (100KB) could truncate away the summary line.
      streamEvents: false,
      disableNativeShellAndFilesystemTools: true,
    });
    // The wrapper must receive the same result-file path the background
    // runner will later read from, so large outputs bypass the stdout cap.
    expect(payload.outputFilePath).toBe(invocation.resultFiles?.lastMessagePath);
    // toolOutputCap is omitted from the payload when not configured so the
    // wrapper falls back to its internal default.
    expect(payload).not.toHaveProperty('toolOutputCap');
    expect(payload['mcpServers']).toEqual({
      hostTools: {
        transport: 'stdio',
        command: 'node',
        args: ['dist/tools/host-tools-mcp-server.js'],
        env: { TALOND_SOCKET: '/tmp/talond.sock' },
        timeoutMs: 180_000,
        toolOutputCap: 12_000,
      },
      remoteDocs: {
        transport: 'http',
        url: 'https://mcp.example.test',
        headers: { Authorization: 'Bearer test-token' },
        toolOutputCap: 0,
        timeoutMs: 1_000,
      },
      sseFeed: {
        transport: 'sse',
        url: 'https://sse.example.test',
        headers: { 'X-Test': 'abc' },
      },
    });
  });

  it('parses NDJSON wrapper events into normalized background output and usage', () => {
    const provider = makeProvider();

    const stdout = [
      JSON.stringify({ type: 'text', content: 'Completed ' }),
      JSON.stringify({ type: 'text', content: 'successfully.' }),
      JSON.stringify({
        type: 'tool_event',
        messageType: 'tool_use',
        tool: 'fs.read',
        toolUseId: 'call-1',
        input: { path: '/tmp' },
      }),
      JSON.stringify({
        type: 'result',
        output: 'Completed successfully.',
        usage: { inputTokens: 120, outputTokens: 24 },
      }),
      '',
    ].join('\n');

    const result = provider.parseBackgroundResult({
      stdout,
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    expect(result).toEqual({
      output: 'Completed successfully.',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      usage: {
        inputTokens: 120,
        outputTokens: 24,
        cacheReadTokens: undefined,
      },
    });
  });

  it('surfaces wrapper stderr and structured error events when the child fails', () => {
    const provider = makeProvider();

    const stdout = [
      JSON.stringify({ type: 'text', content: 'partial' }),
      JSON.stringify({ type: 'error', message: 'AI_APICallError: Unauthorized' }),
      '',
    ].join('\n');

    const result = provider.parseBackgroundResult({
      stdout,
      stderr: '  AI_APICallError: Unauthorized\n    at postToApi (...)  ',
      exitCode: 1,
      timedOut: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.output).toBe('');
    expect(result.stderr).toContain('AI_APICallError: Unauthorized');
    expect(result.stderr).toContain('at postToApi');
    expect(result.usage).toBeUndefined();
  });

  it('streams NDJSON wrapper events as AgentStreamEvents and yields a terminal result', async () => {
    vi.mocked(mockedSpawn).mockImplementation((() =>
      makeFakeChild({
        stdoutLines: [
          JSON.stringify({ type: 'text', content: 'Hel' }),
          JSON.stringify({ type: 'text', content: 'lo.' }),
          JSON.stringify({
            type: 'tool_event',
            messageType: 'tool_use',
            tool: 'fs.read',
            toolUseId: 'call-1',
            input: { path: '/tmp' },
          }),
          JSON.stringify({
            type: 'result',
            output: 'Hello.',
            usage: { inputTokens: 42, outputTokens: 7 },
          }),
        ],
      })) as unknown as typeof mockedSpawn);

    const provider = makeProvider();
    const strategy = provider.createExecutionStrategy();
    const events: AgentStreamEvent[] = [];

    for await (const event of strategy.run({
      threadId: 'thread-test',
      prompt: 'hello',
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'qwen3-coder:30b',
      maxTurns: 10,
      timeoutMs: 5_000,
    })) {
      events.push(event);
    }

    const textEvents = events.filter((e) => e.type === 'text');
    expect(textEvents).toEqual([
      { type: 'text', content: 'Hel' },
      { type: 'text', content: 'lo.' },
    ]);

    const toolEvents = events.filter((e) => e.type === 'tool_event');
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0]).toMatchObject({
      type: 'tool_event',
      messageType: 'tool_use',
      tool: 'fs.read',
      toolUseId: 'call-1',
    });

    const resultEvent = events.find((e) => e.type === 'result');
    expect(resultEvent).toBeDefined();
    if (resultEvent?.type === 'result') {
      expect(resultEvent.result.output).toBe('Hello.');
      expect(resultEvent.result.usage).toEqual({
        inputTokens: 42,
        outputTokens: 7,
        cacheReadTokens: undefined,
      });
      expect(resultEvent.result.isError).toBe(false);
    }

    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('propagates tool-output excerpt telemetry (truncated/originalChars/excerptChars) across the wrapper boundary', async () => {
    // The wrapper emits a single enriched tool_result event with the
    // excerpting telemetry; the provider must forward those fields onto
    // AgentStreamEvent so downstream observability (Langfuse, audit log)
    // can count truncation rate without losing the original-size signal.
    vi.mocked(mockedSpawn).mockImplementation((() =>
      makeFakeChild({
        stdoutLines: [
          JSON.stringify({
            type: 'tool_event',
            messageType: 'tool_result',
            tool: 'mcp_read_file',
            toolUseId: 'call-42',
            output: '…excerpt…',
            truncated: true,
            originalChars: 51234,
            excerptChars: 3987,
          }),
          JSON.stringify({
            type: 'result',
            output: 'done',
            usage: { inputTokens: 10, outputTokens: 2 },
          }),
        ],
      })) as unknown as typeof mockedSpawn);

    const provider = makeProvider();
    const strategy = provider.createExecutionStrategy();
    const events: AgentStreamEvent[] = [];
    for await (const event of strategy.run({
      threadId: 'thread-t',
      prompt: 'x',
      systemPrompt: 's',
      mcpServers: {},
      cwd: '/tmp',
      model: 'qwen3-coder:30b',
      maxTurns: 10,
      timeoutMs: 5_000,
    })) {
      events.push(event);
    }

    const toolEvents = events.filter((e) => e.type === 'tool_event');
    // Single event only — no duplicate from a synthetic wrapper emit.
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0]).toMatchObject({
      type: 'tool_event',
      messageType: 'tool_result',
      toolUseId: 'call-42',
      truncated: true,
      originalChars: 51234,
      excerptChars: 3987,
    });
  });

  it('sends streamEvents=true to the wrapper when the foreground strategy spawns the child', async () => {
    const capturedStdin: string[] = [];
    vi.mocked(mockedSpawn).mockImplementation((() => {
      const child = makeFakeChild({
        stdoutLines: [
          JSON.stringify({
            type: 'result',
            output: 'ok',
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        ],
      });
      child.stdin.on('data', (chunk: Buffer) => {
        capturedStdin.push(chunk.toString('utf8'));
      });
      return child;
    }) as unknown as typeof mockedSpawn);

    const provider = makeProvider();
    const strategy = provider.createExecutionStrategy();

    // Drain the generator so the child receives stdin.
    for await (const _event of strategy.run({
      threadId: 'thread-test',
      prompt: 'hello',
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'qwen3-coder:30b',
      maxTurns: 10,
      timeoutMs: 5_000,
      disableNativeShellAndFilesystemTools: true,
    })) {
      void _event;
    }

    const stdinJoined = capturedStdin.join('');
    expect(stdinJoined.length).toBeGreaterThan(0);
    const payload = JSON.parse(stdinJoined) as Record<string, unknown>;
    expect(payload.streamEvents).toBe(true);
    expect(payload.disableNativeShellAndFilesystemTools).toBe(true);
    expect(payload).not.toHaveProperty('maxSteps');
  });

  it('preserves safe diagnostics from serialized wrapper error events', async () => {
    vi.mocked(mockedSpawn).mockImplementation((() =>
      makeFakeChild({
        stdoutLines: [
          JSON.stringify({
            type: 'error',
            message: 'private payload',
            diagnostic: {
              category: 'rate-limit',
              httpStatus: 429,
              stage: 'wrapper-stream',
              code: 'private payload',
              headers: 'private payload',
            },
          }),
        ],
      })) as unknown as typeof mockedSpawn);
    const events: AgentStreamEvent[] = [];
    for await (const event of makeProvider().createExecutionStrategy().run({
      threadId: 'thread-test',
      prompt: 'hello',
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'test',
    }))
      events.push(event);
    expect(events.find((event) => event.type === 'error')).toEqual({
      type: 'error',
      message: 'private payload',
      diagnostic: { category: 'rate-limit', httpStatus: 429, stage: 'wrapper-stream' },
    });
  });

  describe('wrapper environment isolation', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('background invocation carries an allowlisted env and opts out of process.env inheritance', () => {
      vi.stubEnv('TALON_TEST_DAEMON_SECRET', 'leak-me');
      vi.stubEnv('PATH', '/usr/bin');
      const result = makeProvider().prepareBackgroundInvocation({
        prompt: 'hi',
        systemPrompt: 's',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 10_000,
        traceparent: '00-abc-def-01',
      });
      const invocation = result._unsafeUnwrap();
      expect(invocation.inheritEnv).toBe(false);
      expect(invocation.env).toMatchObject({ PATH: '/usr/bin', TALOND_TRACEPARENT: '00-abc-def-01' });
      expect(invocation.env).not.toHaveProperty('TALON_TEST_DAEMON_SECRET');
    });

    it('forwards operator-listed envPassthrough names only', () => {
      vi.stubEnv('TALON_TEST_DAEMON_SECRET', 'leak-me');
      vi.stubEnv('TALON_TEST_ALLOWED', 'ok');
      const provider = new OpenAiCompatibleProvider({
        enabled: true,
        command: 'node',
        contextWindowTokens: 256_000,
        options: {
          defaultModel: 'qwen3-coder:30b',
          baseUrl: 'http://127.0.0.1:11434/v1',
          envPassthrough: ['TALON_TEST_ALLOWED'],
        },
      });
      const env = provider
        .prepareBackgroundInvocation({
          prompt: 'hi',
          systemPrompt: 's',
          mcpServers: {},
          cwd: '/tmp',
          timeoutMs: 10_000,
        })
        ._unsafeUnwrap().env;
      expect(env?.TALON_TEST_ALLOWED).toBe('ok');
      expect(env).not.toHaveProperty('TALON_TEST_DAEMON_SECRET');
    });

    it('foreground spawn does not merge process.env into the wrapper environment', async () => {
      vi.stubEnv('TALON_TEST_DAEMON_SECRET', 'leak-me');
      vi.mocked(mockedSpawn).mockImplementation((() =>
        makeFakeChild({
          stdoutLines: [
            JSON.stringify({ type: 'result', output: 'ok', usage: { inputTokens: 1, outputTokens: 1 } }),
          ],
        })) as unknown as typeof mockedSpawn);

      for await (const _event of makeProvider().createExecutionStrategy().run({
        threadId: 'thread-test',
        prompt: 'hello',
        systemPrompt: 'system',
        mcpServers: {},
        cwd: '/tmp',
        model: 'qwen3-coder:30b',
        maxTurns: 10,
        timeoutMs: 5_000,
      })) {
        void _event;
      }

      const spawnOptions = vi.mocked(mockedSpawn).mock.calls.at(-1)?.[2] as { env?: Record<string, string> };
      expect(spawnOptions.env).toBeDefined();
      expect(spawnOptions.env).not.toHaveProperty('TALON_TEST_DAEMON_SECRET');
    });
  });

  it('emits an error stream event containing stderr when the wrapper exits non-zero', async () => {
    vi.mocked(mockedSpawn).mockImplementation((() =>
      makeFakeChild({
        stdoutLines: [],
        stderr: 'AI_APICallError: Unauthorized\n    at postToApi (...)',
        exitCode: 1,
      })) as unknown as typeof mockedSpawn);

    const provider = makeProvider();
    const strategy = provider.createExecutionStrategy();
    const events: AgentStreamEvent[] = [];

    for await (const event of strategy.run({
      threadId: 'thread-test',
      prompt: 'hello',
      systemPrompt: 'system',
      mcpServers: {},
      cwd: '/tmp',
      model: 'qwen3-coder:30b',
      maxTurns: 10,
      timeoutMs: 5_000,
    })) {
      events.push(event);
    }

    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent).toBeDefined();
    if (errorEvent?.type === 'error') {
      expect(errorEvent.message).toContain('AI_APICallError: Unauthorized');
    }
  });

  it('does not leak an unhandled rejection when the consumer cancels the generator early', async () => {
    // Reproduces the early-termination cleanup path: the child is still
    // running (no close event yet) when the caller breaks out of the for-await
    // loop. The finally block should clean up synchronously, and the pending
    // closePromise (which will later resolve/reject when the mock child
    // eventually closes) must not surface as an unhandled rejection.
    vi.mocked(mockedSpawn).mockImplementation((() =>
      makeFakeChild({
        stdoutLines: [
          JSON.stringify({ type: 'text', content: 'start' }),
          JSON.stringify({ type: 'text', content: ' middle' }),
          JSON.stringify({
            type: 'result',
            output: 'start middle end',
            usage: { inputTokens: 1, outputTokens: 3 },
          }),
        ],
        delayMs: 0,
      })) as unknown as typeof mockedSpawn);

    const unhandled: unknown[] = [];
    const handler = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', handler);

    try {
      const provider = makeProvider();
      const strategy = provider.createExecutionStrategy();
      const iterator = strategy
        .run({
          threadId: 'thread-test',
          prompt: 'hello',
          systemPrompt: 'system',
          mcpServers: {},
          cwd: '/tmp',
          model: 'qwen3-coder:30b',
          maxTurns: 10,
          timeoutMs: 5_000,
        })
        [Symbol.asyncIterator]();

      const first = await iterator.next();
      expect(first.done).toBe(false);
      // Abandon the iterator — triggers finally-based cleanup.
      if (iterator.return) {
        await iterator.return(undefined);
      }

      // Allow any queued microtasks (close event handlers, no-op catches) to run.
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
    } finally {
      process.off('unhandledRejection', handler);
    }

    expect(unhandled).toEqual([]);
  });

  describe('file-based background result transport', () => {
    const tempPaths: string[] = [];

    afterEach(() => {
      for (const path of tempPaths) {
        rmSync(path, { recursive: true, force: true });
      }
      tempPaths.length = 0;
    });

    it('reads the aggregated output from resultFiles.lastMessagePath when present', () => {
      const dir = mkdtempSync(join(tmpdir(), 'openai-compat-test-'));
      tempPaths.push(dir);
      const lastMessagePath = join(dir, 'last-message.txt');
      // Intentionally larger than the 100KB stdout cap to prove the file
      // transport is immune to it.
      const bigOutput = 'A'.repeat(200 * 1024);
      writeFileSync(lastMessagePath, bigOutput, 'utf8');

      const provider = makeProvider();

      // Background mode: stdout contains only the tiny terminal envelope
      // (usage, empty output) because the real content went to the file.
      const stdout = `${JSON.stringify({
        type: 'result',
        output: '',
        usage: { inputTokens: 500, outputTokens: 2048 },
      })}\n`;

      const result = provider.parseBackgroundResult(
        {
          stdout,
          stderr: '',
          exitCode: 0,
          timedOut: false,
        },
        { lastMessagePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.output).toBe(bigOutput);
      expect(result.usage).toEqual({
        inputTokens: 500,
        outputTokens: 2048,
        cacheReadTokens: undefined,
      });
    });

    it('falls back to the stdout envelope when the result file is missing', () => {
      const provider = makeProvider();
      const missingPath = join(tmpdir(), `openai-compat-missing-${Date.now()}.txt`);

      const result = provider.parseBackgroundResult(
        {
          stdout: `${JSON.stringify({
            type: 'result',
            output: 'fallback from stdout',
            usage: { inputTokens: 10, outputTokens: 5 },
          })}\n`,
          stderr: '',
          exitCode: 0,
          timedOut: false,
        },
        { lastMessagePath: missingPath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.output).toBe('fallback from stdout');
    });
  });

  it('flags the background result as failed when no result event is emitted even though exit is zero', () => {
    const provider = makeProvider();

    const result = provider.parseBackgroundResult({
      stdout: `${JSON.stringify({ type: 'text', content: 'only text' })}\n`,
      stderr: 'wrapper exited without emitting a result event',
      exitCode: 0,
      timedOut: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.output).toBe('');
    expect(result.stderr).toContain('wrapper exited without emitting a result event');
  });

  describe('estimateContextUsage', () => {
    it('derives cache_creation_input_tokens from input - cache reads when the upstream reports caching', () => {
      // OpenAI-compatible servers that honour prompt caching (OpenAI,
      // DeepSeek, GLM, vLLM with prefix caching, …) set
      // prompt_tokens_details.cached_tokens on the usage object. The
      // Mastra AI-SDK wrapper maps it onto cachedInputTokens, our usage
      // extractor maps it onto AgentUsage.cacheReadTokens, and this
      // method must then expose all four cache metrics so the context
      // roller and Langfuse observations see them.
      const provider = makeProvider();

      expect(
        provider.estimateContextUsage({
          inputTokens: 12_345,
          cacheReadTokens: 6_789,
          outputTokens: 100,
        }),
      ).toEqual({
        inputTokens: 12_345,
        metrics: {
          input_tokens: 12_345,
          cache_read_input_tokens: 6_789,
          cache_creation_input_tokens: 5_556,
          cache_total_input_tokens: 12_345,
        },
      });
    });

    it('falls back to zero cache metrics for upstreams that do not report caching (Ollama, Groq, …)', () => {
      // Ollama self-hosted and Ollama Cloud do not populate
      // prompt_tokens_details in their OpenAI-compatible response, and
      // neither do Groq/Together. cacheReadTokens is therefore undefined
      // and the three cache metrics must degrade gracefully:
      // cache_read stays zero, cache_creation = input_tokens, and
      // cache_total = input_tokens.
      const provider = makeProvider();

      expect(
        provider.estimateContextUsage({
          inputTokens: 10_000,
          outputTokens: 500,
        }),
      ).toEqual({
        inputTokens: 10_000,
        metrics: {
          input_tokens: 10_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 10_000,
          cache_total_input_tokens: 10_000,
        },
      });
    });

    it('handles the zero-input edge case without going negative', () => {
      const provider = makeProvider();

      expect(
        provider.estimateContextUsage({
          inputTokens: 0,
          outputTokens: 0,
        }),
      ).toEqual({
        inputTokens: 0,
        metrics: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_total_input_tokens: 0,
        },
      });
    });
  });
});

describe('OpenAiCompatibleProvider steering', () => {
  /**
   * Fake wrapper: reads the input line, waits for one steering line, reports
   * it consumed, then finishes. Records everything written to stdin.
   */
  function makeSteeringChild(written: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable;
      stderr: Readable;
      stdin: PassThrough;
      exitCode: number | null;
      killed: boolean;
      kill: (signal?: string) => boolean;
    };
    Object.assign(child, { stdout, stderr, stdin, exitCode: null, killed: false });
    child.kill = vi.fn().mockReturnValue(true);
    let buffer = '';
    let lines = 0;
    stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let i = buffer.indexOf('\n');
      while (i !== -1) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        written.push(line);
        lines++;
        if (lines === 1) {
          stdout.write(`${JSON.stringify({ type: 'text', content: 'Adding 5. ' })}\n`);
        } else {
          const steer = JSON.parse(line) as { id: string };
          stdout.write(`${JSON.stringify({ type: 'steer_consumed', id: steer.id })}\n`);
          stdout.write(`${JSON.stringify({ type: 'result', output: 'Changed to 2.', usage: { inputTokens: 1, outputTokens: 1 } })}\n`);
        }
        i = buffer.indexOf('\n');
      }
    });
    stdin.on('finish', () => {
      stdout.end();
      stderr.end();
      setImmediate(() => {
        child.exitCode = 0;
        child.emit('close', 0);
      });
    });
    return child;
  }

  it('writes steering messages as extra stdin lines and reports them consumed', async () => {
    const written: string[] = [];
    vi.mocked(mockedSpawn).mockImplementation((() => makeSteeringChild(written)) as unknown as typeof mockedSpawn);
    let deliver: ((m: { id: string; content: string }) => void) | undefined;
    const steering = {
      attach: vi.fn((fn: (m: { id: string; content: string }) => void) => {
        deliver = fn;
      }),
      consumed: vi.fn(),
      close: vi.fn(),
    };
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 128_000,
      options: { defaultModel: 'm', baseUrl: 'http://127.0.0.1:1/v1' },
    });
    const strategy = provider.createExecutionStrategy();
    expect(strategy.supportsSteering).toBe(true);
    // The Responses-API mode has no prepareStep, so it does not steer.
    for (const options of [
      { apiMode: 'responses' },
      { apiMode: 'responses', sessionMode: 'previous_response_id' },
    ]) {
      const responses = new OpenAiCompatibleProvider({
        enabled: true,
        command: 'node',
        contextWindowTokens: 128_000,
        options: { defaultModel: 'm', baseUrl: 'http://127.0.0.1:1/v1', ...options },
      });
      expect(responses.createExecutionStrategy().supportsSteering).toBe(false);
    }

    const events: AgentStreamEvent[] = [];
    for await (const event of strategy.run({
      threadId: 't',
      prompt: 'put 5 milk on the list',
      systemPrompt: '',
      mcpServers: {},
      cwd: '/tmp',
      model: 'm',
      maxTurns: 5,
      timeoutMs: 5_000,
      steering: steering as never,
    })) {
      events.push(event);
      if (event.type === 'text') deliver!({ id: 'msg-2', content: 'make that 2' });
    }

    expect(JSON.parse(written[0]!)).toMatchObject({ prompt: 'put 5 milk on the list' });
    expect(JSON.parse(written[1]!)).toEqual({ type: 'steer', id: 'msg-2', content: 'make that 2' });
    expect(steering.consumed).toHaveBeenCalledWith('msg-2');
    expect(steering.close).toHaveBeenCalled();
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });
});
