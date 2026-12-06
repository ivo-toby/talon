/**
 * Unified line diff between two versions of a script file, for the
 * "what changed" views in chat and in `talonctl script diff`.
 *
 * Pure module. No I/O, no diff dependency: a longest-common-subsequence table
 * over lines, capped so a large file cannot allocate an unbounded table.
 */

/** Largest line count per side that gets a real diff. Above it the whole file is shown as replaced. */
const MAX_DIFF_LINES = 4000;
const DEFAULT_CONTEXT = 2;

type EditOp = ' ' | '-' | '+';

interface Edit {
  op: EditOp;
  text: string;
  /** 1-based line in the old text where this edit sits (the next old line for `+`). */
  oldLine: number;
  /** 1-based line in the new text where this edit sits (the next new line for `-`). */
  newLine: number;
}

/** Split into lines. A trailing newline does not start a new line. */
function toLines(text: string | undefined): string[] {
  if (text === undefined) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** One line of an ordered line diff: unchanged (' '), removed ('-') or added ('+'). */
export interface LineOp {
  op: EditOp;
  line: string;
}

/** Ordered line diff by longest common subsequence: one op per line, in order. */
export function diffLines(before: string[], after: string[]): LineOp[] {
  const n = before.length;
  const m = after.length;
  const width = m + 1;
  // suffix[i][j] = LCS length of before[i..] and after[j..]. Values never exceed MAX_DIFF_LINES, so Uint16 is enough.
  const suffix = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      suffix[i * width + j] =
        before[i] === after[j]
          ? suffix[(i + 1) * width + j + 1] + 1
          : Math.max(suffix[(i + 1) * width + j], suffix[i * width + j + 1]);
    }
  }

  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ op: ' ', line: before[i] });
      i++;
      j++;
    } else if (suffix[(i + 1) * width + j] >= suffix[i * width + j + 1]) {
      ops.push({ op: '-', line: before[i] });
      i++;
    } else {
      ops.push({ op: '+', line: after[j] });
      j++;
    }
  }
  while (i < n) ops.push({ op: '-', line: before[i++] });
  while (j < m) ops.push({ op: '+', line: after[j++] });
  return ops;
}

/** The ops of `diffLines`, with the 1-based line numbers of each side. */
function editScript(before: string[], after: string[]): Edit[] {
  let oldLine = 1;
  let newLine = 1;
  return diffLines(before, after).map(({ op, line }) => {
    const edit: Edit = { op, text: line, oldLine, newLine };
    if (op !== '+') oldLine++;
    if (op !== '-') newLine++;
    return edit;
  });
}

/** Inclusive edit-index ranges around each changed edit, merged where they overlap or touch. */
function hunkRanges(edits: Edit[], context: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  edits.forEach((edit, index) => {
    if (edit.op === ' ') return;
    const start = Math.max(0, index - context);
    const end = Math.min(edits.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last !== undefined && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  });
  return ranges;
}

/** Header for one hunk. A count of 0 uses start 0, as the spec requires. */
function hunkHeader(slice: Edit[]): string {
  const oldCount = slice.filter((edit) => edit.op !== '+').length;
  const newCount = slice.filter((edit) => edit.op !== '-').length;
  const oldStart = oldCount === 0 ? 0 : slice[0].oldLine;
  const newStart = newCount === 0 ? 0 : slice[0].newLine;
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

function renderHunk(slice: Edit[]): string[] {
  return [hunkHeader(slice), ...slice.map((edit) => `${edit.op}${edit.text}`)];
}

/**
 * Unified diff of `before` against `after`. Returns '' when the texts have the
 * same lines. `undefined` means the file is absent on that side.
 */
export function unifiedDiff(
  fileName: string,
  before: string | undefined,
  after: string | undefined,
  context: number = DEFAULT_CONTEXT,
): string {
  const oldLines = toLines(before);
  const newLines = toLines(after);
  if (
    oldLines.length === newLines.length &&
    oldLines.every((line, index) => line === newLines[index])
  ) {
    return '';
  }

  const header = [`--- a/${fileName}`, `+++ b/${fileName}`];

  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    const replaced: Edit[] = [
      ...oldLines.map((text, index) => ({
        op: '-' as const,
        text,
        oldLine: index + 1,
        newLine: 1,
      })),
      ...newLines.map((text, index) => ({
        op: '+' as const,
        text,
        oldLine: oldLines.length + 1,
        newLine: index + 1,
      })),
    ];
    return [...header, ...renderHunk(replaced)].join('\n');
  }

  const edits = editScript(oldLines, newLines);
  const hunks = hunkRanges(edits, context).map(([start, end]) =>
    renderHunk(edits.slice(start, end + 1)),
  );
  return [...header, ...hunks.flat()].join('\n');
}

/**
 * Display order of the files of a version: spec, manifest, code, tests, then
 * prompts and fixtures. Shared by `/code` and `talonctl script diff`.
 */
export function fileRank(path: string): number {
  const fixed = ['spec.md', 'manifest.json', 'script.ts', 'tests.json'].indexOf(path);
  if (fixed >= 0) return fixed;
  return path.startsWith('prompts/') ? 4 : 5;
}
