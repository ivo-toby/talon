/**
 * `model.decide`: semantic judgments from a System One decision model (TypeSafe
 * Jev, or a server with the same API such as Ollaya), through the `jevais`
 * library. The daemon makes the request, so the script needs no network and
 * never sees the API key.
 *
 * The tool exists only when both `TYPESAFE_API_KEY` and `TYPESAFE_BASE_URL` are
 * set. `TYPESAFE_MODEL` is optional (default `jev-latest`). A failure of the
 * decision model is a `TOOL_FAILED` error, never a false or empty answer.
 */

import {
  askNoul,
  askScore,
  changedMeaning,
  findMeaning,
  ifjev,
  partitionMeaning,
  rankMeaning,
  type JevaisOptions,
} from 'jevais';
import { err, ok, type Result } from 'neverthrow';
import { z } from 'zod';
import { ScriptError } from '../types.js';
import type { ScriptToolInfo, ToolClass, ToolLister, ToolProvider } from '../types.js';

export const DECIDE_NAME = 'model.decide';

/** Where the decision model is and how to reach it. */
export interface DecisionModelConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** The decision model settings from the environment, or undefined when one is missing. */
export function decisionModelFromEnv(
  env: Record<string, string | undefined> = process.env,
): DecisionModelConfig | undefined {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  const baseUrl = env.TYPESAFE_BASE_URL?.trim();
  if (!apiKey || !baseUrl) return undefined;
  return { apiKey, baseUrl, model: env.TYPESAFE_MODEL?.trim() || 'jev-latest' };
}

/** The jevais functions that the provider calls. A seam for tests. */
export interface DecisionClient {
  ifjev: typeof ifjev;
  findMeaning: typeof findMeaning;
  partitionMeaning: typeof partitionMeaning;
  rankMeaning: typeof rankMeaning;
  changedMeaning: typeof changedMeaning;
  askNoul: typeof askNoul;
  askScore: typeof askScore;
}

export const jevaisClient: DecisionClient = {
  ifjev,
  findMeaning,
  partitionMeaning,
  rankMeaning,
  changedMeaning,
  askNoul,
  askScore,
};

const MAX_QUESTION_CHARS = 2_000;
const MAX_STATE_CHARS = 50_000;
const MAX_ITEMS = 100;
const MAX_LEVEL_CHARS = 500;
/** Per request, and one retry on 429/503/529, so a call stays inside the run timeout. */
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_RETRIES = 1;

function jsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const question = z.string().min(1).max(MAX_QUESTION_CHARS);
const state = z.unknown().refine((v) => v !== undefined && jsonLength(v) <= MAX_STATE_CHARS);
const items = z
  .array(z.unknown())
  .max(MAX_ITEMS)
  .refine((v) => jsonLength(v) <= MAX_STATE_CHARS);
const threshold = z.number().gt(0.5).lt(1).optional();
const levels = z.array(z.string().min(1).max(MAX_LEVEL_CHARS)).min(2).max(10);

const callSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ifjev'), question, state, threshold }).strict(),
  z.object({ op: z.literal('findMeaning'), items, question, threshold }).strict(),
  z.object({ op: z.literal('partitionMeaning'), items, question, threshold }).strict(),
  z.object({ op: z.literal('rankMeaning'), items, levels }).strict(),
  z
    .object({ op: z.literal('changedMeaning'), before: state, after: state, question, threshold })
    .strict(),
  z.object({ op: z.literal('askNoul'), question, state }).strict(),
  z.object({ op: z.literal('askScore'), question, levels, state }).strict(),
]);

type DecideCall = z.infer<typeof callSchema>;

/** What each op returns. In the input schema, because the tool list cuts descriptions. */
const RETURNS =
  'Pick the op by what you need back. ' +
  'partitionMeaning(items, question, threshold?) -> {yes: item[], no: item[], uncertain: item[]}: use this to sort a list. ' +
  'ifjev(question, state, threshold?) -> boolean. ' +
  'askNoul(question, state) -> number, P(yes) 0..1. ' +
  'findMeaning(items, question, threshold?) -> the first matching item only, or null if none. ' +
  'rankMeaning(items, levels) -> item[], highest level first. ' +
  'changedMeaning(before, after, question, threshold?) -> boolean. ' +
  'askScore(question, levels, state) -> {score, confidence, legend, probabilities}. ' +
  'Items come back unchanged. Stub these exact shapes in tests.json. Questions in literal English.';

async function dispatch(
  client: DecisionClient,
  call: DecideCall,
  options: JevaisOptions,
): Promise<unknown> {
  switch (call.op) {
    case 'ifjev':
      return client.ifjev(call.question, call.state, call.threshold, options);
    case 'findMeaning': {
      const found = await client.findMeaning(call.items, call.question, {
        ...options,
        ...(call.threshold !== undefined ? { threshold: call.threshold } : {}),
      });
      // undefined does not survive JSON; null means "no item matched".
      return found === undefined ? null : found;
    }
    case 'partitionMeaning':
      return client.partitionMeaning(call.items, call.question, {
        ...options,
        ...(call.threshold !== undefined ? { threshold: call.threshold } : {}),
      });
    case 'rankMeaning':
      return client.rankMeaning(call.items, call.levels, options);
    case 'changedMeaning':
      return client.changedMeaning(call.before, call.after, call.question, {
        ...options,
        ...(call.threshold !== undefined ? { threshold: call.threshold } : {}),
      });
    case 'askNoul':
      return client.askNoul(call.question, call.state, options);
    case 'askScore':
      return client.askScore(call.question, call.levels, call.state, options);
  }
}

/** Offers `model.decide`. Build it only when the decision model is configured. */
export function createDecideProvider(options: {
  config: DecisionModelConfig;
  timeoutMs: number;
  client?: DecisionClient;
}): ToolProvider & ToolLister {
  const client = options.client ?? jevaisClient;
  const requestOptions: JevaisOptions = {
    apiKey: options.config.apiKey,
    baseUrl: options.config.baseUrl,
    model: options.config.model,
    timeoutMs: Math.min(REQUEST_TIMEOUT_MS, options.timeoutMs),
    retries: REQUEST_RETRIES,
  };
  // The cause can hold the response body of the API. It travels in `cause` only.
  const failed = (cause?: unknown): ScriptError =>
    new ScriptError(
      'TOOL_FAILED',
      'the decision model request failed',
      cause instanceof Error ? cause : undefined,
    );

  return {
    describe(name): { toolClass: ToolClass } | undefined {
      return name === DECIDE_NAME ? { toolClass: 'model' } : undefined;
    },

    list(): ScriptToolInfo[] {
      return [
        {
          name: DECIDE_NAME,
          toolClass: 'model',
          description:
            'Typed judgments from a decision model: yes/no, sort a list, rank. Ask with name "model.decide" for the input schema and what each op returns.',
        },
      ];
    },

    inputSchema(name): unknown {
      if (name !== DECIDE_NAME) return undefined;
      try {
        return { ...z.toJSONSchema(callSchema), description: RETURNS };
      } catch {
        return undefined;
      }
    },

    async call(name, input, signal): Promise<Result<unknown, ScriptError>> {
      if (name !== DECIDE_NAME)
        return err(new ScriptError('UNKNOWN_TOOL', 'tool is not available'));
      const parsed = callSchema.safeParse(input);
      if (!parsed.success) {
        return err(new ScriptError('INVALID_ARGUMENT', 'decide input does not match the schema'));
      }
      if (signal.aborted) return err(failed());

      // jevais takes no abort signal. The race ends the call; a late answer is dropped.
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const stopped = new Promise<'stopped'>((resolve) => {
        timer = setTimeout(() => resolve('stopped'), options.timeoutMs);
        onAbort = (): void => resolve('stopped');
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        const running = Promise.resolve()
          .then(() => dispatch(client, parsed.data, requestOptions))
          .then(
            (value) => ok<unknown, ScriptError>(value),
            (cause: unknown) => err<unknown, ScriptError>(failed(cause)),
          );
        const outcome = await Promise.race([running, stopped]);
        return outcome === 'stopped' ? err(failed()) : outcome;
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    },
  };
}
