import { describe, expect, it } from 'vitest';
import { describeShape } from '../../../src/scripts/value-shape.js';

describe('describeShape', () => {
  it('shows types and keys, never values', () => {
    const shape = describeShape({ result: 'Successfully listed 2 calendars', count: 2, ok: true });
    expect(shape).toBe('{result: string, count: number, ok: boolean}');
    expect(shape).not.toContain('calendars');
  });

  it('describes arrays by length and first element', () => {
    expect(describeShape([{ id: 1, summary: 'x' }, { id: 2 }])).toBe(
      'array(2) of {id: number, summary: string}',
    );
    expect(describeShape([])).toBe('array(0)');
    expect(describeShape({ content: [{ type: 'text', text: 'secret' }] })).toBe(
      '{content: array(1) of {type: string, text: string}}',
    );
  });

  it('limits depth, key count and length', () => {
    expect(describeShape({ a: { b: { c: { d: 1 } } } })).toBe('{a: {b: {c: object}}}');
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
    expect(describeShape(many)).toContain('… 5 more');
    const wide = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`${'x'.repeat(39)}${i}`, i]),
    );
    const shape = describeShape(wide);
    expect(shape.length).toBe(501);
    expect(shape.endsWith('…')).toBe(true);
  });

  it('handles scalars and null', () => {
    expect(describeShape(null)).toBe('null');
    expect(describeShape('text')).toBe('string');
    expect(describeShape({})).toBe('{}');
  });
});
