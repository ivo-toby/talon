/**
 * The specification file of a script (`spec.md`): five headings, in Dutch or
 * English. Talon checks only the size and the headings. The meaning of the
 * text is left to the agent and the user.
 */
import { err, ok, type Result } from 'neverthrow';

export type SpecKey = 'what' | 'where' | 'when' | 'not' | 'steps';

const MAX_SPEC_CHARS = 2000;

export const SPEC_HEADINGS: readonly { key: SpecKey; names: readonly string[] }[] = [
  { key: 'what', names: ['Wat', 'What'] },
  { key: 'where', names: ['Waar', 'Where'] },
  { key: 'when', names: ['Wanneer', 'When'] },
  { key: 'not', names: ['Wat niet', 'Not'] },
  { key: 'steps', names: ['Stappen', 'Steps'] },
];

/**
 * Each name maps to its key. A heading is the whole text before the colon, so
 * `Wat niet: …` is `Wat niet` and never `Wat`: the longest name wins by construction.
 */
const KEY_BY_NAME = new Map<string, SpecKey>(
  SPEC_HEADINGS.flatMap(({ key, names }) =>
    names.map((name) => [name.toLowerCase(), key] as const),
  ),
);

interface HeadingLine {
  key: SpecKey;
  /** The text after the colon on the heading line, trimmed. */
  rest: string;
}

/** A heading: optional `#` marks, a name in any case, then `:` or the end of the line. */
function headingOf(line: string): HeadingLine | undefined {
  const match = /^#*\s*([^:]+?)\s*(?::(.*))?$/.exec(line.trim());
  if (match === null) return undefined;
  const key = KEY_BY_NAME.get((match[1] ?? '').toLowerCase());
  return key === undefined ? undefined : { key, rest: (match[2] ?? '').trim() };
}

/** The lines under each heading. Lines before the first heading are dropped. */
export function splitSpec(text: string): Map<SpecKey, string[]> {
  const parts = new Map<SpecKey, string[]>();
  let current: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    const heading = headingOf(line);
    if (heading !== undefined) {
      current = parts.get(heading.key) ?? [];
      parts.set(heading.key, current);
      if (heading.rest !== '') current.push(heading.rest);
    } else if (current !== undefined) {
      current.push(line);
    }
  }
  return parts;
}

/** True when a non-blank line comes before the first heading. */
function textBeforeFirstHeading(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (headingOf(line) !== undefined) return false;
    if (line.trim() !== '') return true;
  }
  return false;
}

export function checkSpec(text: string): Result<void, string> {
  if (text.trim() === '') {
    return err('the text is empty');
  }
  if (text.length > MAX_SPEC_CHARS) {
    return err(`the text is longer than ${MAX_SPEC_CHARS} characters`);
  }
  if (textBeforeFirstHeading(text)) {
    return err('text before the first heading is not allowed');
  }
  const found = splitSpec(text);
  for (const { key, names } of SPEC_HEADINGS) {
    if (!found.has(key)) {
      return err(`the heading ${names[0]} is missing`);
    }
  }
  return ok(undefined);
}
