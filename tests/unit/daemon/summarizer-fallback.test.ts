import { describe, it, expect, vi } from 'vitest';
import {
  describeNoFallback,
  fallbackMaxTokens,
  providerFallbackSummarizerKey,
  requiredSummarizers,
  resolveProviderFallbackModel,
} from '../../../src/daemon/summarizer-fallback.js';
import { ModelResolver } from '../../../src/subagents/model-resolver.js';
import { buildSubAgentModelChain } from '../../../src/subagents/subagent-model-chain.js';
import { wrapProviderOptions } from '../../../src/subagents/provider-options.js';
import { ContextRoller } from '../../../src/daemon/context-roller.js';

describe('resolveProviderFallbackModel', () => {
  const auth = {
    litellm: { apiKey: 'sk-litellm', baseURL: 'http://litellm:4000/v1' },
    'openai-compatible': { apiKey: 'sk-generic', baseURL: 'http://generic/v1' },
  };

  it('reads endpoint, credential, headers and providerOptions like the runtime', () => {
    const resolved = resolveProviderFallbackModel(
      'TalonMain',
      {
        type: 'openai-compatible',
        options: {
          providerId: 'litellm',
          defaultModel: 'glm-flash',
          headers: { 'X-Gateway': 'talon', ignored: 1 },
          providerOptions: { chat_template_kwargs: { enable_thinking: false } },
        },
      },
      auth,
    );

    expect(resolved).toEqual({
      ok: true,
      fallback: {
        providerName: 'TalonMain',
        endpoint: {
          baseURL: 'http://litellm:4000/v1',
          apiKey: 'sk-litellm',
          headers: { 'X-Gateway': 'talon' },
        },
        modelProvider: 'agent-provider:TalonMain',
        modelName: 'glm-flash',
        providerOptions: { chat_template_kwargs: { enable_thinking: false } },
        usesResponsesApi: false,
      },
    });
  });

  it('prefers options.baseUrl, uses the generic credential slot and keeps values untrimmed', () => {
    const resolved = resolveProviderFallbackModel(
      'openai-compatible',
      { options: { baseUrl: 'http://mac.local:11434/v1', defaultModel: 'qwen3 ' } },
      auth,
    );

    expect(resolved.ok && resolved.fallback.endpoint).toEqual({
      baseURL: 'http://mac.local:11434/v1',
      apiKey: 'sk-generic',
    });
    expect(resolved.ok && resolved.fallback.modelName).toBe('qwen3 ');
  });

  it('omits the API key when none is configured and flags a Responses API provider', () => {
    const resolved = resolveProviderFallbackModel(
      'local',
      {
        type: 'openai-compatible',
        options: { baseUrl: 'http://x/v1', defaultModel: 'm', apiMode: 'responses' },
      },
      {},
    );

    expect(resolved.ok && resolved.fallback.endpoint).toEqual({ baseURL: 'http://x/v1' });
    expect(resolved.ok && resolved.fallback.usesResponsesApi).toBe(true);
  });

  it('gives a reason when there is no fallback', () => {
    for (const type of ['claude-code', 'codex-cli', 'gemini-cli']) {
      expect(
        resolveProviderFallbackModel(
          type,
          { options: { defaultModel: 'm', baseUrl: 'http://x' } },
          auth,
        ),
      ).toEqual({ ok: false, reason: 'not_openai_compatible' });
    }
    expect(
      resolveProviderFallbackModel(
        'p',
        { type: 'openai-compatible', options: { baseUrl: 'http://x' } },
        auth,
      ),
    ).toEqual({ ok: false, reason: 'no_default_model' });
    expect(
      resolveProviderFallbackModel(
        'p',
        { type: 'openai-compatible', options: { defaultModel: 'm' } },
        {},
      ),
    ).toEqual({ ok: false, reason: 'no_base_url' });
    expect(describeNoFallback('no_default_model')).toContain('defaultModel');
  });

  it('names the summarizers a provider needs, their keys and the output budget', () => {
    expect(requiredSummarizers('session-observer')).toEqual([
      'session-observer',
      'session-reflector',
    ]);
    expect(requiredSummarizers('session-summarizer')).toEqual(['session-summarizer']);
    expect(providerFallbackSummarizerKey('session-observer', 'TalonMain')).toBe(
      'session-observer@TalonMain',
    );
    expect(fallbackMaxTokens(16384, 250_000)).toBe(16384);
    expect(fallbackMaxTokens(16384, 16_000)).toBe(4000);
    expect(fallbackMaxTokens(16384, 2_000)).toBe(1024);
  });
});

describe('agent-provider models', () => {
  it('resolves a registered provider endpoint and refuses an unknown one', async () => {
    const resolver = new ModelResolver({}, undefined, undefined, {
      TalonMain: {
        baseURL: 'http://litellm:4000/v1',
        apiKey: 'sk',
        headers: { 'X-Gateway': 'talon' },
      },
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
      model: [{ provider: 'agent-provider:TalonMain', name: 'glm-flash', maxTokens: 4000 }],
    });

    expect(chain.map((e) => `${e.provider}/${e.name}`)).toEqual([
      'agent-provider:TalonMain/glm-flash',
      'anthropic/claude-sonnet-5-5',
    ]);
    expect(chain[0]).toEqual(expect.objectContaining({ maxTokens: 4000, timeoutMs: 180000 }));
  });

  it('passes providerOptions under the provider name, as the openai-compatible model reads them', () => {
    const warn = vi.fn();
    expect(
      wrapProviderOptions('agent-provider:TalonMain', { enable_thinking: false }, { warn }, {}),
    ).toEqual({ TalonMain: { enable_thinking: false } });
    expect(warn).not.toHaveBeenCalled();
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

  it('keeps a bound summarizer, otherwise uses the provider fallback, otherwise none', () => {
    const r = roller(['session-observer', 'session-reflector@TalonMain']);

    expect(r.summarizerNameFor('session-observer', 'TalonMain')).toBe('session-observer');
    expect(r.summarizerNameFor('session-reflector', 'TalonMain')).toBe(
      'session-reflector@TalonMain',
    );
    expect(r.summarizerNameFor('session-reflector', 'claude-code')).toBeUndefined();
    expect(r.summarizerNameFor(undefined, 'TalonMain')).toBeUndefined();
  });
});
