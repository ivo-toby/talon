import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici';
import {
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  DEFAULT_REQUEST_IDLE_TIMEOUT_SECONDS,
  installIdleTimeoutDispatcher,
  resolveCommandTimeoutMs,
  resolveRequestIdleTimeoutMs,
} from '../../../src/providers/openai-compatible/agent-cli/runtime-limits.js';
import { OpenAiCompatibleProvider } from '../../../src/providers/openai-compatible-provider.js';
import { TalondConfigSchema } from '../../../src/core/config/config-schema.js';

describe('runtime limit resolution', () => {
  it('defaults to 1800 s idle and 30 s command timeouts', () => {
    expect(DEFAULT_REQUEST_IDLE_TIMEOUT_SECONDS).toBe(1800);
    expect(DEFAULT_COMMAND_TIMEOUT_SECONDS).toBe(30);
    expect(resolveRequestIdleTimeoutMs(undefined)).toBe(1_800_000);
    expect(resolveCommandTimeoutMs(undefined)).toBe(30_000);
  });

  it('converts configured seconds and treats idle 0 as no limit', () => {
    expect(resolveRequestIdleTimeoutMs(600)).toBe(600_000);
    expect(resolveRequestIdleTimeoutMs(0)).toBe(0);
    expect(resolveCommandTimeoutMs(900)).toBe(900_000);
  });

  it('falls back to defaults for invalid values', () => {
    expect(resolveRequestIdleTimeoutMs(-1)).toBe(1_800_000);
    expect(resolveRequestIdleTimeoutMs(Number.NaN)).toBe(1_800_000);
    expect(resolveCommandTimeoutMs(0)).toBe(30_000);
    expect(resolveCommandTimeoutMs(-5)).toBe(30_000);
  });
});

describe('installIdleTimeoutDispatcher', () => {
  const original = getGlobalDispatcher();
  let server: Server | undefined;

  afterEach(async () => {
    setGlobalDispatcher(original);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('builds an Agent with headersTimeout and bodyTimeout from the idle limit', () => {
    const create = vi.fn(() => ({}) as Dispatcher);
    const set = vi.fn();
    installIdleTimeoutDispatcher(120_000, { createAgent: create, setDispatcher: set });
    expect(create).toHaveBeenCalledWith({ headersTimeout: 120_000, bodyTimeout: 120_000 });
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('really lets a slow-header response through when the limit is raised', async () => {
    server = createServer((_req, res) => {
      setTimeout(() => res.end('ok'), 1500);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    setGlobalDispatcher(new Agent({ headersTimeout: 200, bodyTimeout: 200 }));
    const get = (): Promise<Response> => fetch(url);
    await expect(get()).rejects.toThrow();

    installIdleTimeoutDispatcher(5_000);
    const response = await get();
    expect(await response.text()).toBe('ok');
  });
});

describe('provider payload', () => {
  const base = {
    prompt: 'hi',
    systemPrompt: 's',
    mcpServers: {},
    cwd: '/tmp',
    timeoutMs: 10_000,
    model: 'm',
  };
  const make = (extra: Record<string, unknown>): Record<string, unknown> => {
    const provider = new OpenAiCompatibleProvider({
      enabled: true,
      command: 'node',
      contextWindowTokens: 8_000,
      options: { baseUrl: 'http://127.0.0.1:1/v1', defaultModel: 'm', ...extra },
    });
    const result = provider.prepareBackgroundInvocation(base);
    return JSON.parse(result._unsafeUnwrap().stdin) as Record<string, unknown>;
  };

  it('forwards requestIdleTimeoutSeconds and commandTimeoutSeconds', () => {
    const payload = make({ requestIdleTimeoutSeconds: 0, commandTimeoutSeconds: 600 });
    expect(payload.requestIdleTimeoutSeconds).toBe(0);
    expect(payload.commandTimeoutSeconds).toBe(600);
  });

  it('omits them when not configured', () => {
    const payload = make({});
    expect(payload).not.toHaveProperty('requestIdleTimeoutSeconds');
    expect(payload).not.toHaveProperty('commandTimeoutSeconds');
  });
});

describe('config schema for runtime limit options', () => {
  const parse = (options: Record<string, unknown>): boolean =>
    TalondConfigSchema.safeParse({
      agentRunner: {
        providers: {
          local: { enabled: true, type: 'openai-compatible', command: 'node', options },
        },
      },
    }).success;

  it('accepts valid values including idle 0', () => {
    expect(parse({ requestIdleTimeoutSeconds: 0, commandTimeoutSeconds: 120 })).toBe(true);
    expect(parse({ requestIdleTimeoutSeconds: 3600 })).toBe(true);
  });

  it('rejects out-of-range or non-integer values', () => {
    expect(parse({ requestIdleTimeoutSeconds: -1 })).toBe(false);
    expect(parse({ requestIdleTimeoutSeconds: 86_401 })).toBe(false);
    expect(parse({ requestIdleTimeoutSeconds: 'soon' })).toBe(false);
    expect(parse({ commandTimeoutSeconds: 0 })).toBe(false);
    expect(parse({ commandTimeoutSeconds: 1.5 })).toBe(false);
    expect(parse({ commandTimeoutSeconds: 90_000 })).toBe(false);
  });
});
