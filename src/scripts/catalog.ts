/**
 * The catalog of approved scripts: search, and the pinned block for the
 * system prompt.
 *
 * A persona can collect many scripts. The system prompt lists only the
 * scripts that the agent pinned, with a hard bound on their number and size,
 * so the prompt stays small and stable (a pin change is rare, so the prompt
 * prefix cache stays valid). The agent finds every other approved script with
 * `script_manage` action `search`.
 */

/** An approved script as the agent sees it in a search or the pinned block. */
export interface ScriptSummary {
  name: string;
  /** The description of the approved manifest. */
  description: string;
  /** Property names of the approved `inputSchema`; absent if the script accepts no input. */
  inputs?: string[];
  pinned: boolean;
}

/** At most this many scripts are pinned per persona. */
export const MAX_PINNED_SCRIPTS = 10;
/** A description is cut at this length in the pinned block. */
export const MAX_PINNED_DESCRIPTION_CHARS = 200;
/** A search returns at most this many scripts. */
export const MAX_SEARCH_RESULTS = 20;

/** Property names of an input schema, or undefined when there is none. */
export function inputNames(inputSchema: unknown): string[] | undefined {
  if (typeof inputSchema !== 'object' || inputSchema === null) return undefined;
  const properties = (inputSchema as { properties?: unknown }).properties;
  if (typeof properties !== 'object' || properties === null) return [];
  return Object.keys(properties);
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/**
 * Scripts that match the query, best first. A script scores one point for each
 * query word found in its name or description (as a prefix of a word). An empty
 * query returns every script, ordered by name.
 */
export function searchSummaries(
  summaries: ScriptSummary[],
  query: string | undefined,
): ScriptSummary[] {
  const queryWords = words(query ?? '');
  if (queryWords.length === 0) {
    return [...summaries].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_SEARCH_RESULTS);
  }
  return summaries
    .map((summary) => {
      const haystack = words(`${summary.name} ${summary.description}`);
      const score = queryWords.filter((q) => haystack.some((w) => w.startsWith(q))).length;
      return { summary, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.summary.name.localeCompare(b.summary.name))
    .slice(0, MAX_SEARCH_RESULTS)
    .map((entry) => entry.summary);
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= MAX_PINNED_DESCRIPTION_CHARS
    ? flat
    : `${flat.slice(0, MAX_PINNED_DESCRIPTION_CHARS)}…`;
}

/**
 * The system-prompt block of the pinned scripts, or '' when none is pinned.
 * Ordered by name so that the text, and the prompt prefix, stay stable.
 */
export function formatPinnedBlock(summaries: ScriptSummary[]): string {
  const pinned = summaries
    .filter((summary) => summary.pinned)
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_PINNED_SCRIPTS);
  if (pinned.length === 0) return '';
  const lines = pinned.map((summary) => {
    const input =
      summary.inputs === undefined
        ? 'no input'
        : summary.inputs.length === 0
          ? 'input: an object'
          : `input: ${summary.inputs.join(', ')}`;
    return `- \`${summary.name}\` (${input}): ${oneLine(summary.description)}`;
  });
  return [
    '### Pinned scripts',
    'These approved scripts do a routine without a model step. If a request matches one, call `script_run` with its name instead of doing the steps yourself.',
    ...lines,
  ].join('\n');
}
