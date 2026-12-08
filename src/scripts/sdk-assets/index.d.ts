type ToolFunction = (input?: unknown) => Promise<unknown>;
/** `tools.server.tool(input)`, or `tools["server.tool"](input)` with the full name as one key. */
export const tools: Record<string, ToolFunction & Record<string, ToolFunction>>;
export function call(name: string, input?: unknown): Promise<unknown>;
export class TalonToolError extends Error {
  readonly code: string;
}
export const memory: {
  /** Reads one memory value. Returns the stored value. */
  read(key: string, namespace?: string): Promise<unknown>;
  /** Lists the memory entries of a namespace. */
  list(namespace?: string): Promise<unknown>;
  /** Writes one memory value. Does not run in a test or a dry run. */
  write(key: string, value: unknown, namespace?: string): Promise<unknown>;
  /** Deletes one memory value. Does not run in a test or a dry run. */
  delete(key: string, namespace?: string): Promise<unknown>;
};
/** Sends a message to a channel. Does not run in a test or a dry run. */
export function notify(
  channelId: string,
  content: string,
  externalChatId?: string,
): Promise<unknown>;
export const model: {
  /** Asks a model to judge the input against the prompt and returns an answer that fits the schema. */
  judge(request: { prompt: string; input: unknown; schema: object }): Promise<unknown>;
};
/**
 * Typed judgments from the decision model. List `model.decide` in the manifest
 * tools. Write literal English questions; keep dates, counts and math in code.
 * The threshold is in (0.5, 1), default 0.85. At most 100 items per call.
 */
export const decide: {
  /** True when P(yes) >= threshold. */
  ifjev(question: string, state: unknown, threshold?: number): Promise<boolean>;
  /** The first item (in order) whose P(yes) >= threshold, or null. */
  findMeaning<T>(items: T[], question: string, threshold?: number): Promise<T | null>;
  /** yes: P >= threshold, no: P <= 1 - threshold, uncertain: the rest. */
  partitionMeaning<T>(
    items: T[],
    question: string,
    threshold?: number,
  ): Promise<{ yes: T[]; no: T[]; uncertain: T[] }>;
  /** The items ordered by 2 to 10 levels, lowest first in `levels`; result highest first. */
  rankMeaning<T>(items: T[], levels: string[]): Promise<T[]>;
  /** True when `after` changed in the sense of the question, ignoring rewording. */
  changedMeaning(
    before: unknown,
    after: unknown,
    question: string,
    threshold?: number,
  ): Promise<boolean>;
  /** P(yes) in [0, 1]. */
  askNoul(question: string, state: unknown): Promise<number>;
  /** A Score answer over 2 to 10 ordered levels. */
  askScore(
    question: string,
    levels: string[],
    state: unknown,
  ): Promise<{
    score: number;
    confidence: number;
    legend: Record<string, unknown>;
    probabilities: Record<string, number>;
  }>;
};
