/**
 * Says where a script file is not valid: the path of the first problem and its
 * kind, for example `cases[0].expect.writes[0].input is required`.
 *
 * Without the place, an agent that wrote a wrong file can only guess, and a
 * small model then saves again and again. The detail holds only field names
 * and the kind of problem, never a value from the file. A field name comes
 * from the file of the agent itself, so it is cut and cleaned, not hidden.
 */

import type { z } from 'zod';

const MAX_SEGMENT_CHARS = 40;
const MAX_PATH_SEGMENTS = 8;
const MAX_DETAIL_CHARS = 200;

function segment(key: PropertyKey): string {
  const text = String(key).replace(/[^A-Za-z0-9_.$-]/g, '?');
  return text.length > MAX_SEGMENT_CHARS ? `${text.slice(0, MAX_SEGMENT_CHARS)}…` : text;
}

/** `cases[0].expect.writes[0].input`, or '' for the root. */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const key of path.slice(0, MAX_PATH_SEGMENTS)) {
    out += typeof key === 'number' ? `[${key}]` : `${out === '' ? '' : '.'}${segment(key)}`;
  }
  if (path.length > MAX_PATH_SEGMENTS) out += '…';
  return out;
}

function problem(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type':
      return issue.message.includes('received undefined')
        ? 'is required'
        : `must be ${String(issue.expected)}`;
    case 'unrecognized_keys':
      return `has an unknown field: ${issue.keys.slice(0, 3).map(segment).join(', ')}`;
    case 'too_small':
      return `is too small or too short (minimum ${String(issue.minimum)})`;
    case 'too_big':
      return `is too big or too long (maximum ${String(issue.maximum)})`;
    case 'invalid_format':
      return 'has the wrong format';
    case 'invalid_value':
      return 'has a value that is not allowed';
    default:
      return 'is not valid';
  }
}

/** The first problem of a failed parse, as `<path> <problem>`. */
export function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'is not valid';
  const path = formatPath(issue.path);
  const text = path === '' ? `the file ${problem(issue)}` : `${path} ${problem(issue)}`;
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text;
}
