import { describe, expect, it } from 'vitest';
import { dropNullOptionalArgs } from '../../../src/tools/drop-null-args.js';

const schema = {
  properties: {
    action: { type: 'string' },
    prompt: { type: 'string' },
    count: { type: ['number', 'null'] },
    input: { description: 'any JSON value' },
  },
  required: ['action'],
};

describe('dropNullOptionalArgs', () => {
  it('drops a null optional argument with a non-null type', () => {
    expect(dropNullOptionalArgs(schema, { action: 'create', prompt: null })).toEqual({
      action: 'create',
    });
  });

  it('keeps null for a required argument, a nullable type and an untyped property', () => {
    const args = { action: null, count: null, input: null };
    expect(dropNullOptionalArgs(schema, args)).toBe(args);
  });

  it('keeps unknown keys and non-null values', () => {
    const args = { action: 'list', other: null, prompt: 'hi' };
    expect(dropNullOptionalArgs(schema, args)).toBe(args);
  });

  it('does not change the original object', () => {
    const args = { action: 'create', prompt: null };
    dropNullOptionalArgs(schema, args);
    expect(args).toEqual({ action: 'create', prompt: null });
  });

  it('passes through when there is no schema or no arguments', () => {
    expect(dropNullOptionalArgs(undefined, { a: null })).toEqual({ a: null });
    expect(dropNullOptionalArgs(schema, undefined)).toBeUndefined();
  });
});
