import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { GeminiCliProvider } from '../../../src/providers/gemini-cli-provider.js';

describe('GeminiCliProvider', () => {
  const cleanupPaths: string[] = [];
  const provider = new GeminiCliProvider({
    enabled: true,
    command: 'gemini',
    contextWindowTokens: 1_000_000,
    options: {
      defaultModel: 'gemini-2.5-pro',
    },
  });

  afterEach(() => {
    for (const path of cleanupPaths) {
      rmSync(path, { recursive: true, force: true });
    }
    cleanupPaths.length = 0;
  });

  it('kills the CLI process when the run abort signal fires', async () => {
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'talon-gemini-abort-'));
    cleanupPaths.push(dir);
    const script = join(dir, 'fake-gemini');
    writeFileSync(script, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(script, 0o755);
    const hanging = new GeminiCliProvider({
      enabled: true,
      command: script,
      contextWindowTokens: 1_000_000,
    });
    const controller = new AbortController();
    const started = Date.now();
    const running = hanging.createExecutionStrategy().run({
      threadId: 'thread-abort',
      prompt: 'hang',
      systemPrompt: '',
      model: 'gemini-2.5-pro',
      mcpServers: {},
      cwd: dir,
      maxTurns: 1,
      timeoutMs: 60_000,
      abortSignal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await running;
    expect(result.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('creates a CLI execution strategy', () => {
    const strategy = provider.createExecutionStrategy();

    expect(strategy.type).toBe('cli');
    expect(strategy.supportsSessionResumption).toBe(false);
    expect(typeof strategy.run).toBe('function');
  });

  it('can report an alias provider name', () => {
    const aliasedProvider = new GeminiCliProvider(
      {
        enabled: true,
        command: 'gemini',
        contextWindowTokens: 1_000_000,
      },
      'gemini-fast',
    );

    expect(aliasedProvider.name).toBe('gemini-fast');
  });

  it('prepares Gemini background invocations with temp settings and env overrides', () => {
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
        liveFeed: {
          transport: 'sse',
          url: 'https://sse.example.test',
          headers: { 'X-Token': 'abc123' },
        },
        inProcess: {
          transport: 'sdk',
          instance: { connect: vi.fn() },
        },
      },
      cwd: '/tmp',
      timeoutMs: 60_000,
      disableNativeShellAndFilesystemTools: true,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    expect(invocation.command).toBe('gemini');
    expect(invocation.stdin).toBe('');
    expect(invocation.cwd).toBe('/tmp');
    expect(invocation.args).toEqual([
      '--approval-mode',
      'yolo',
      '--output-format',
      'json',
      '--model',
      'gemini-2.5-pro',
      'Refactor the auth module.',
    ]);
    expect(invocation.env).toEqual(
      expect.objectContaining({
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: expect.any(String),
        GEMINI_SYSTEM_MD: expect.any(String),
      }),
    );
    expect(invocation.env).not.toHaveProperty('GEMINI_CLI_HOME');

    const settingsPath = invocation.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    const systemPath = invocation.env?.GEMINI_SYSTEM_MD;

    expect(settingsPath).toBeDefined();
    expect(systemPath).toBeDefined();
    expect(existsSync(settingsPath!)).toBe(true);
    expect(existsSync(systemPath!)).toBe(true);
    expect(readFileSync(systemPath!, 'utf8')).toBe('You are a helpful assistant.');
    const settings = JSON.parse(readFileSync(settingsPath!, 'utf8')) as unknown;
    expect(settings).toEqual({
      security: {
        folderTrust: {
          enabled: false,
        },
      },
      tools: {
        core: ['google_web_search', 'web_fetch'],
      },
      mcpServers: {
        hostTools: {
          command: 'node',
          args: ['dist/tools/host-tools-mcp-server.js'],
          env: { TALOND_SOCKET: '/tmp/talond.sock' },
        },
        remoteBrowser: {
          httpUrl: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer token' },
        },
        liveFeed: {
          url: 'https://sse.example.test',
          headers: { 'X-Token': 'abc123' },
        },
      },
    });
    // Talon runtime MCP limits (per-server timeoutMs/toolOutputCap) must NOT
    // leak into the Gemini-native config; the full 60_000ms invocation
    // timeout must not become a native per-server timeout either.
    for (const name of ['hostTools', 'remoteBrowser', 'liveFeed']) {
      expect(settings).not.toHaveProperty(`mcpServers.${name}.timeoutMs`);
      expect(settings).not.toHaveProperty(`mcpServers.${name}.toolOutputCap`);
      expect(settings).not.toHaveProperty(`mcpServers.${name}.timeout`);
    }
  });

  it('uses input.model override when provided, ignoring the configured default', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Refactor.',
      systemPrompt: 'You are helpful.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 30_000,
      model: 'gemini-2.5-flash',
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    const modelIndex = invocation.args.indexOf('--model');
    expect(modelIndex).toBeGreaterThan(-1);
    expect(invocation.args[modelIndex + 1]).toBe('gemini-2.5-flash');
  });

  it('falls back to configured default model when input.model is not set', () => {
    const result = provider.prepareBackgroundInvocation({
      prompt: 'Refactor.',
      systemPrompt: 'You are helpful.',
      mcpServers: {},
      cwd: '/tmp',
      timeoutMs: 30_000,
    });

    expect(result.isOk()).toBe(true);
    const invocation = result._unsafeUnwrap();
    cleanupPaths.push(...invocation.cleanupPaths);

    const modelIndex = invocation.args.indexOf('--model');
    expect(modelIndex).toBeGreaterThan(-1);
    expect(invocation.args[modelIndex + 1]).toBe('gemini-2.5-pro');
  });

  it('parses Gemini JSON output into normalized usage and text', () => {
    const result = provider.parseBackgroundResult({
      stdout: JSON.stringify({
        response: 'Finished successfully.',
        stats: {
          models: {
            'gemini-2.5-pro': {
              tokens: {
                input: 120,
                candidates: 30,
                total: 150,
                cached: 0,
                thoughts: 0,
                tool: 0,
              },
            },
          },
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
        inputTokens: 120,
        outputTokens: 30,
      },
    });
  });

  it('marks successful non-JSON Gemini output as an incompatible CLI failure', () => {
    const result = provider.parseBackgroundResult({
      stdout: 'plain text output',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    expect(result.output).toBe('plain text output');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Upgrade gemini-cli');
    expect(result.usage).toBeUndefined();
  });

  it('throws an upgrade-required error from the CLI strategy when Gemini returns non-JSON success output', async () => {
    const executeInvocation = vi
      .spyOn(GeminiCliProvider.prototype as any, 'executeInvocation')
      .mockResolvedValue({
        stdout: 'plain text output',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      });

    try {
      const strategy = provider.createExecutionStrategy();
      await expect(
        strategy.run({
          prompt: 'Refactor the auth module.',
          systemPrompt: 'You are a helpful assistant.',
          mcpServers: {},
          cwd: '/tmp',
          model: 'gemini-2.5-pro',
          maxTurns: 25,
          timeoutMs: 60_000,
        }),
      ).rejects.toThrow(/Upgrade gemini-cli/);
    } finally {
      executeInvocation.mockRestore();
    }
  });

  it('keeps native shell and filesystem tools disabled in foreground OAuth runs', async () => {
    const executeInvocation = vi
      .spyOn(GeminiCliProvider.prototype as any, 'executeInvocation')
      .mockImplementation(async (invocation: { env?: Record<string, string>; cleanupPaths: string[] }) => {
        cleanupPaths.push(...invocation.cleanupPaths);
        const settingsPath = invocation.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
        expect(settingsPath).toBeDefined();
        expect(JSON.parse(readFileSync(settingsPath!, 'utf8')).tools.core).toEqual([
          'google_web_search',
          'web_fetch',
        ]);
        return {
          stdout: JSON.stringify({ response: 'Search complete.' }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
        };
      });

    try {
      const result = await provider.createExecutionStrategy().run({
        prompt: 'Search the docs.',
        systemPrompt: 'You are helpful.',
        mcpServers: {},
        cwd: '/tmp',
        timeoutMs: 60_000,
        disableNativeShellAndFilesystemTools: true,
      });
      expect(result.output).toBe('Search complete.');
    } finally {
      executeInvocation.mockRestore();
    }
  });

  it('estimates context usage from total input tokens', () => {
    expect(
      provider.estimateContextUsage({
        inputTokens: 500_000,
        outputTokens: 2_000,
      }),
    ).toEqual({
      inputTokens: 500_000,
      metrics: {
        input_tokens: 500_000,
      },
    });
  });

  it('returns err and cleans up the temp dir when settings cannot be written', async () => {
    const capturedRmCalls: Array<[string, unknown]> = [];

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
      const { GeminiCliProvider: IsolatedProvider } =
        await import('../../../src/providers/gemini-cli-provider.js');
      const isolatedProvider = new IsolatedProvider({
        enabled: true,
        command: 'gemini',
        contextWindowTokens: 1_000_000,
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

      const cleanupCalls = capturedRmCalls.filter(([p]) =>
        p.includes('talon-provider-gemini-cli-'),
      );
      expect(cleanupCalls.length).toBeGreaterThanOrEqual(1);
      expect(cleanupCalls[0][1]).toEqual({ recursive: true, force: true });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});
