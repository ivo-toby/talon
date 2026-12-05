import { describe, expect, it } from 'vitest';
import { diffLines, unifiedDiff } from '../../../src/scripts/line-diff.js';

const numbered = (count: number): string =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');

describe('unifiedDiff', () => {
  it('returns an empty string when the texts are equal', () => {
    expect(unifiedDiff('a.ts', 'x\ny', 'x\ny')).toBe('');
  });

  it('treats a trailing newline as no extra line', () => {
    expect(unifiedDiff('a.ts', 'a\n', 'a')).toBe('');
  });

  it('shows one changed line with two lines of context on each side', () => {
    const before = numbered(10);
    const after = before.replace('line 5', 'changed 5');
    expect(unifiedDiff('notes.txt', before, after)).toBe(
      [
        '--- a/notes.txt',
        '+++ b/notes.txt',
        '@@ -3,5 +3,5 @@',
        ' line 3',
        ' line 4',
        '-line 5',
        '+changed 5',
        ' line 6',
        ' line 7',
      ].join('\n'),
    );
  });

  it('prints every line as added when the file is new', () => {
    expect(unifiedDiff('new.txt', undefined, 'one\ntwo')).toBe(
      ['--- a/new.txt', '+++ b/new.txt', '@@ -0,0 +1,2 @@', '+one', '+two'].join('\n'),
    );
  });

  it('prints every line as removed when the file is gone', () => {
    expect(unifiedDiff('old.txt', 'one\ntwo', undefined)).toBe(
      ['--- a/old.txt', '+++ b/old.txt', '@@ -1,2 +0,0 @@', '-one', '-two'].join('\n'),
    );
  });

  it('splits two changes ten lines apart into two hunks', () => {
    const before = numbered(20);
    const after = before.replace('line 2', 'changed 2').replace('line 12', 'changed 12');
    const output = unifiedDiff('f.txt', before, after).split('\n');
    expect(output.filter((line) => line.startsWith('@@'))).toEqual([
      '@@ -1,4 +1,4 @@',
      '@@ -10,5 +10,5 @@',
    ]);
  });

  it('merges hunks whose context touches', () => {
    const before = numbered(20);
    const after = before.replace('line 5', 'changed 5').replace('line 10', 'changed 10');
    const output = unifiedDiff('f.txt', before, after).split('\n');
    expect(output.filter((line) => line.startsWith('@@'))).toEqual(['@@ -3,10 +3,10 @@']);
  });

  it('honours a custom context size', () => {
    const before = numbered(10);
    const after = before.replace('line 5', 'changed 5');
    expect(unifiedDiff('f.txt', before, after, 0).split('\n')).toEqual([
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -5,1 +5,1 @@',
      '-line 5',
      '+changed 5',
    ]);
  });

  it('emits the whole file as removed and added above the 4,000-line cap', () => {
    const before = numbered(4001);
    const after = before.replace('line 1', 'changed 1');
    const output = unifiedDiff('big.txt', before, after).split('\n');
    const body = output.slice(2);
    expect(body[0]).toBe('@@ -1,4001 +1,4001 @@');
    expect(body.filter((line) => line.startsWith('-'))).toHaveLength(4001);
    expect(body.filter((line) => line.startsWith('+'))).toHaveLength(4001);
    expect(body.filter((line) => line.startsWith(' '))).toHaveLength(0);
  });
});

describe('diffLines', () => {
  it('is ordered: a swap is a change, and equal lists have only unchanged ops', () => {
    expect(diffLines(['a', 'b'], ['a', 'b']).every((e) => e.op === ' ')).toBe(true);
    const ops = diffLines(['a', 'b'], ['b', 'a']);
    expect(ops.filter((e) => e.op !== ' ')).toHaveLength(2);
    expect(diffLines(['a'], ['a', 'c'])).toEqual([
      { op: ' ', line: 'a' },
      { op: '+', line: 'c' },
    ]);
  });
});
