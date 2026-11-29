import { describe, it, expect, vi } from 'vitest';
import {
  providerFallbackSummarizerKey,
  requiredSummarizers,
  resolveProviderFallbackModel,
} from '../../../src/daemon/summarizer-fallback.js';
import { ModelResolver } from '../../../src/subagents/model-resolver.js';
import { buildSubAgentModelChain } from '../../../src/subagents/subagent-model-chain.js';
import { ContextRoller } from '../../../src/daemon/context-roller.js';

describe('resolveProviderFallbackModel', () => {
  const auth = {
    litellm: { apiKey: 'sk-litellm', baseURL: 'http://litellm:4000/v1' },
    'openai-compatible': { apiKey: 'sk-generic', baseURL: 'http://generic/v1' },
  };

  it('uses the provider endpoint and defaultModel, with credentials from options.providerId', () => {
    const fallback = resolveProviderFallbackModel(
      'TalonMain',
      { type: 'openai-compatible', options: { providerId: 'litellm', defaultModel: 'glm-flash' } },
      auth,
    );

    expect(fallback).toEqual({
      providerName: 'TalonMain',
      endpoint: { baseURL: 'http://litellm:4000/v1', apiKey: 'sk-litellm' },
      modelProvider: 'agent-provider:TalonMain',
      modelName: 'glm-flash',
    });
  });

  it('prefers options.baseUrl and falls back to the openai-compatible credential slot', () => {
    const fallback = resolveProviderFallbackModel(
      'openai-compatible',
      { options: { baseUrl: 'http://mac.local:11434/v1', defaultModel: 'qwen3' } },
      auth,
    );

    expect(fallback?.endpoint).toEqual({
      baseURL: 'http://mac.local:11434/v1',
      apiKey: 'sk-generic',
    });
  });

  it('returns null for Claude, Codex and Gemini, and without an endpoint or defaultModel', () => {
    for (const type of ['claude-code', 'codex-cli', 'gemini-cli']) {
      expect(
        resolveProviderFallbackModel(
          type,
          { options: { defaultModel: 'm', baseUrl: 'http://x' } },
          auth,
        ),
      ).toBeNull();
    }
    expect(
      resolveProviderFallbackModel(
        'p',
        { type: 'openai-compatible', options: { baseUrl: 'http://x' } },
        auth,
      ),
    ).toBeNull();
    expect(
      resolveProviderFallbackModel(
        'p',
        { type: 'openai-compatible', options: { defaultModel: 'm' } },
        {},
      ),
    ).toBeNull();
  });

  it('names the summarizers a provider needs and their fallback keys', () => {
    expect(requiredSummarizers('session-observer')).toEqual([
      'session-observer',
      'session-reflector',
    ]);
    expect(requiredSummarizers('session-summarizer')).toEqual(['session-summarizer']);
    expect(providerFallbackSummarizerKey('session-observer', 'TalonMain')).toBe(
      'session-observer@TalonMain',
    );
  });
});

describe('agent-provider models', () => {
  it('resolves a registered provider endpoint and refuses an unknown one', async () => {
    const resolver = new ModelResolver({}, undefined, undefined, {
      TalonMain: { baseURL: 'http://litellm:4000/v1', apiKey: 'sk' },
    });

    const model = await resolver.resolve({
      provider: 'agent-provider:TalonMain',
      name: 'glm-flash',
    });
    expect(model.isOk()).toBe(true);
    expect((model._unsafeUnwrap() as { modelId: string }).modelId).toBe('glm-flash');

    const unknown = await resolver.resolve({ provider: 'agent-provider:Other', name: 'm' });
    expect(unknown.isErr()).toBe(true);
  });

  it('puts the fallback entry ahead of the unresolvable manifest model', () => {
    const agent = {
      manifest: {
        model: { provider: 'anthropic', name: 'claude-sonnet-5-5', maxTokens: 16384 },
        timeoutMs: 180000,
      },
    } as any;

    const chain = buildSubAgentModelChain(agent, {
      model: [{ provider: 'agent-provider:TalonMain', name: 'glm-flash' }],
    });

    expect(chain.map((e) => `${e.provider}/${e.name}`)).toEqual([
      'agent-provider:TalonMain/glm-flash',
      'anthropic/claude-sonnet-5-5',
    ]);
    expect(chain[0]).toEqual(expect.objectContaining({ maxTokens: 16384, timeoutMs: 180000 }));
  });
});

describe('ContextRoller.summarizerNameFor', () => {
  function roller(bound: string[]): ContextRoller {
    return new ContextRoller({
      messageRepo: {} as any,
      memoryRepo: {} as any,
      sessionTracker: { rotateSession: vi.fn() },
      summarizerRun: vi.fn(),
      resolveSummarizerRun: (name) => (bound.includes(name) ? (vi.fn() as any) : null),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
    });
  }

  it('keeps a bound summarizer, otherwise uses the provider fallback', () => {
    const r = roller(['session-observer', 'session-reflector@TalonMain']);

    expect(r.summarizerNameFor('session-observer', 'TalonMain')).toBe('session-observer');
    expect(r.summarizerNameFor('session-reflector', 'TalonMain')).toBe(
      'session-reflector@TalonMain',
    );
    // No fallback for another provider: the plain name stays (and misses at run time).
    expect(r.summarizerNameFor('session-reflector', 'claude-code')).toBe('session-reflector');
    expect(r.summarizerNameFor(undefined, 'TalonMain')).toBeUndefined();
  });
});
