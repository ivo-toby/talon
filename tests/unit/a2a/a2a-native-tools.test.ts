import { describe, it, expect } from 'vitest';
import { ok, err } from 'neverthrow';
import { a2aChainDisablesNativeTools } from '../../../src/a2a/a2a-native-tools.js';

type Row = { source_persona: string; parent_task_id: string | null };

function deps(rows: Record<string, Row>, nativeTools: Record<string, boolean | undefined>) {
  return {
    findTask: (id: string) => ok(rows[id] ?? null),
    personaNativeTools: (name: string) => nativeTools[name],
  };
}

describe('a2aChainDisablesNativeTools', () => {
  it('allows native tools when every delegating persona allows them', () => {
    const rows = {
      b: { source_persona: 'mid', parent_task_id: 'a' },
      a: { source_persona: 'root', parent_task_id: null },
    };
    expect(a2aChainDisablesNativeTools('b', deps(rows, { mid: true, root: true }))).toBe(false);
  });

  it('disables them when any persona up the chain opted out', () => {
    const rows = {
      b: { source_persona: 'mid', parent_task_id: 'a' },
      a: { source_persona: 'public', parent_task_id: null },
    };
    expect(a2aChainDisablesNativeTools('b', deps(rows, { mid: true, public: false }))).toBe(true);
  });

  it('fails closed on a missing task, an unknown persona, a lookup error or a cycle', () => {
    expect(a2aChainDisablesNativeTools('missing', deps({}, {}))).toBe(true);
    expect(
      a2aChainDisablesNativeTools(
        'a',
        deps({ a: { source_persona: 'gone', parent_task_id: null } }, {}),
      ),
    ).toBe(true);
    expect(
      a2aChainDisablesNativeTools('a', {
        findTask: () => err(new Error('db locked')),
        personaNativeTools: () => true,
      }),
    ).toBe(true);
    const cycle = {
      a: { source_persona: 'x', parent_task_id: 'b' },
      b: { source_persona: 'x', parent_task_id: 'a' },
    };
    expect(a2aChainDisablesNativeTools('a', deps(cycle, { x: true }))).toBe(true);
  });
});
