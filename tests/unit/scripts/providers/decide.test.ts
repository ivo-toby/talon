import { describe, expect, it, vi } from 'vitest';
import {
  createDecideProvider,
  decisionModelFromEnv,
  type DecisionClient,
} from '../../../../src/scripts/providers/decide.js';

const config = { apiKey: 'tk', baseUrl: 'https://jev.test', model: 'jev-latest' };
const live = new AbortController().signal;

function fakeClient(over: Partial<DecisionClient> = {}): DecisionClient {
  return {
    ifjev: vi.fn(() => Promise.resolve(true)),
    findMeaning: vi.fn(() => Promise.resolve(undefined)),
    partitionMeaning: vi.fn(() => Promise.resolve({ yes: ['a'], no: [], uncertain: ['b'] })),
    rankMeaning: vi.fn((items: readonly unknown[]) => Promise.resolve([...items].reverse())),
    changedMeaning: vi.fn(() => Promise.resolve(false)),
    askNoul: vi.fn(() => Promise.resolve(0.42)),
    askScore: vi.fn(() =>
      Promise.resolve({
        type: 'score',
        score: 1.2,
        legend: {},
        probabilities: {},
        confidence: 0.8,
      }),
    ),
    ...over,
  } as DecisionClient;
}

describe('decisionModelFromEnv', () => {
  it('needs both the key and the base URL', () => {
    expect(decisionModelFromEnv({})).toBeUndefined();
    expect(decisionModelFromEnv({ TYPESAFE_API_KEY: 'k' })).toBeUndefined();
    expect(decisionModelFromEnv({ TYPESAFE_BASE_URL: 'https://x' })).toBeUndefined();
    expect(
      decisionModelFromEnv({ TYPESAFE_API_KEY: ' ', TYPESAFE_BASE_URL: 'https://x' }),
    ).toBeUndefined();
    expect(decisionModelFromEnv({ TYPESAFE_API_KEY: 'k', TYPESAFE_BASE_URL: 'https://x' })).toEqual(
      {
        apiKey: 'k',
        baseUrl: 'https://x',
        model: 'jev-latest',
      },
    );
    expect(
      decisionModelFromEnv({
        TYPESAFE_API_KEY: 'k',
        TYPESAFE_BASE_URL: 'https://x',
        TYPESAFE_MODEL: 'winnow:e4b',
      })?.model,
    ).toBe('winnow:e4b');
  });
});

describe('createDecideProvider', () => {
  it('describes and lists only model.decide, as a model tool', () => {
    const p = createDecideProvider({ config, timeoutMs: 5000, client: fakeClient() });
    expect(p.describe('model.decide')).toEqual({ toolClass: 'model' });
    expect(p.describe('model.judge')).toBeUndefined();
    expect(p.list().map((t) => t.name)).toEqual(['model.decide']);
    const schema = p.inputSchema!('model.decide') as { description: string };
    expect(schema.description).toContain('partitionMeaning(items, question, threshold?) -> {yes');
    expect(schema.description).toContain('-> the first matching item only, or null');
    expect(p.list()[0]!.description!.length).toBeLessThanOrEqual(200);
  });

  it('passes the configured key, URL and model to each jevais call', async () => {
    const client = fakeClient();
    const p = createDecideProvider({ config, timeoutMs: 60_000, client });
    const r = await p.call(
      'model.decide',
      { op: 'ifjev', question: 'asks for action', state: { s: 1 } },
      live,
    );
    expect(r._unsafeUnwrap()).toBe(true);
    expect(client.ifjev).toHaveBeenCalledWith('asks for action', { s: 1 }, undefined, {
      apiKey: 'tk',
      baseUrl: 'https://jev.test',
      model: 'jev-latest',
      timeoutMs: 20_000,
      retries: 1,
    });
  });

  it('maps each op to its jevais function', async () => {
    const client = fakeClient();
    const p = createDecideProvider({ config, timeoutMs: 5000, client });
    const call = (input: unknown): Promise<unknown> =>
      p.call('model.decide', input, live).then((r) => r._unsafeUnwrap());
    expect(
      await call({ op: 'findMeaning', items: [1, 2], question: 'q', threshold: 0.9 }),
    ).toBeNull();
    expect(client.findMeaning).toHaveBeenCalledWith(
      [1, 2],
      'q',
      expect.objectContaining({ threshold: 0.9 }),
    );
    expect(await call({ op: 'partitionMeaning', items: ['a', 'b'], question: 'q' })).toEqual({
      yes: ['a'],
      no: [],
      uncertain: ['b'],
    });
    expect(await call({ op: 'rankMeaning', items: [1, 2], levels: ['low', 'high'] })).toEqual([
      2, 1,
    ]);
    expect(await call({ op: 'changedMeaning', before: 'a', after: 'b', question: 'q' })).toBe(
      false,
    );
    expect(await call({ op: 'askNoul', question: 'q', state: 'x' })).toBe(0.42);
    expect(
      await call({ op: 'askScore', question: 'q', levels: ['a', 'b'], state: 'x' }),
    ).toMatchObject({
      score: 1.2,
    });
  });

  it('refuses input outside the bounds', async () => {
    const p = createDecideProvider({ config, timeoutMs: 5000, client: fakeClient() });
    for (const input of [
      { op: 'nope' },
      { op: 'ifjev', question: '', state: 1 },
      { op: 'ifjev', question: 'q', state: 1, threshold: 0.3 },
      { op: 'ifjev', question: 'q' },
      { op: 'rankMeaning', items: [1], levels: ['only'] },
      { op: 'findMeaning', items: Array.from({ length: 101 }, () => 1), question: 'q' },
      { op: 'askNoul', question: 'q', state: 'x'.repeat(50_001) },
      { op: 'askNoul', question: 'q', state: 1, extra: true },
    ]) {
      const r = await p.call('model.decide', input, live);
      expect(r._unsafeUnwrapErr().scriptCode).toBe('INVALID_ARGUMENT');
    }
  });

  it('turns a jevais failure into TOOL_FAILED, never a false answer', async () => {
    const client = fakeClient({
      ifjev: vi.fn(() => Promise.reject(new Error('401 body: secret'))),
    });
    const p = createDecideProvider({ config, timeoutMs: 5000, client });
    const r = await p.call('model.decide', { op: 'ifjev', question: 'q', state: 1 }, live);
    const e = r._unsafeUnwrapErr();
    expect(e.scriptCode).toBe('TOOL_FAILED');
    expect(e.message).not.toContain('secret');
  });

  it('stops at the timeout and on abort', async () => {
    const client = fakeClient({ askNoul: vi.fn(() => new Promise<number>(() => {})) });
    const p = createDecideProvider({ config, timeoutMs: 20, client });
    const r = await p.call('model.decide', { op: 'askNoul', question: 'q', state: 1 }, live);
    expect(r._unsafeUnwrapErr().scriptCode).toBe('TOOL_FAILED');

    const slow = createDecideProvider({ config, timeoutMs: 60_000, client });
    const controller = new AbortController();
    const pending = slow.call(
      'model.decide',
      { op: 'askNoul', question: 'q', state: 1 },
      controller.signal,
    );
    controller.abort();
    expect((await pending)._unsafeUnwrapErr().scriptCode).toBe('TOOL_FAILED');
  });
});
