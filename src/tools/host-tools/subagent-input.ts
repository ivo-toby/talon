/**
 * Normalizes the model-authored `input` of a `subagent.invoke` call.
 *
 * Models sometimes send `input` as a JSON string, or put the vision fields
 * next to `name` instead of inside `input`. Both used to reach the sub-agent
 * as an empty or unusable payload.
 */

import type { SubAgentInput } from '../../subagents/subagent-types.js';

/** The only fields accepted outside `input`; any other extra field is ignored. */
const TOP_LEVEL_FIELDS = ['question', 'imageIds'] as const;

/** Where the call carried its payload. Safe to log: it holds no payload text. */
export type SubAgentInputShape = 'object' | 'string' | 'toplevel' | 'empty' | 'invalid';

export type NormalizedSubAgentInput =
  | { ok: true; input: SubAgentInput; shape: SubAgentInputShape; normalized: boolean }
  | { ok: false; error: string; shape: SubAgentInputShape };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser message quotes the text, so it is dropped on purpose.
    return undefined;
  }
}

function pickTopLevelFields(args: Readonly<Record<string, unknown>>): SubAgentInput {
  return Object.fromEntries(
    TOP_LEVEL_FIELDS.filter((field) => args[field] !== undefined && args[field] !== null).map(
      (field) => [field, args[field]],
    ),
  );
}

export function normalizeSubAgentInput(
  args: Readonly<Record<string, unknown>>,
): NormalizedSubAgentInput {
  const raw = args.input;
  const isBlank = raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim());
  const isString = typeof raw === 'string' && !isBlank;
  const input = isBlank ? {} : isString ? parseJson(raw) : raw;

  if (!isPlainObject(input)) {
    return {
      ok: false,
      error: isString
        ? 'input must be a JSON object, but the string received is not one.'
        : 'input must be a JSON object.',
      shape: isString ? 'string' : 'invalid',
    };
  }

  if (Object.keys(input).length > 0) {
    return { ok: true, input, shape: isString ? 'string' : 'object', normalized: isString };
  }

  const topLevel = pickTopLevelFields(args);
  return Object.keys(topLevel).length > 0
    ? { ok: true, input: topLevel, shape: 'toplevel', normalized: true }
    : { ok: true, input: {}, shape: 'empty', normalized: false };
}
