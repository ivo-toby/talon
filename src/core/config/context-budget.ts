/**
 * Context budget: values that context management derives from the configured
 * context windows instead of fixed constants.
 *
 * See docs/superpowers/specs/2026-12-05-context-budget-design.md.
 */

/** Conservative chars-per-token ratio for mixed natural-language text. */
export const CHARS_PER_TOKEN = 3;
/** Share of a compression model's window that its input may use. */
export const COMPRESSION_INPUT_SHARE = 0.75;
/** Observer transcript cap when no compression model declares a window. */
export const DEFAULT_TRANSCRIPT_MAX_CHARS = 100_000;
/** Lower bound for the observation replay budget in the prompt. */
export const MIN_OBSERVATION_REPLAY_CHARS = 20_000;
/** Above this rotation ratio one turn of tool calls can overflow the window. */
export const RISKY_THRESHOLD_RATIO = 0.85;
/** Observer budget catch-up factor before Talon warns. */
const OBSERVER_CATCH_UP_FACTOR = 4;

export const OBSERVER_SUBAGENT = 'session-observer';
export const REFLECTOR_SUBAGENT = 'session-reflector';

interface SubAgentModelEntry {
  contextWindowTokens?: number;
}

type SubAgentOverrides = Record<string, { model: SubAgentModelEntry[] } | undefined>;

/**
 * Input budget, in chars, of a sub-agent's model chain: the smallest declared
 * window, so every failover target can take the input. Undefined when no model
 * in the chain declares `contextWindowTokens`.
 */
export function compressionInputChars(
  subagents: SubAgentOverrides,
  subAgentName: string,
): number | undefined {
  const windows = (subagents[subAgentName]?.model ?? [])
    .map((entry) => entry.contextWindowTokens)
    .filter((value): value is number => typeof value === 'number' && value > 0);
  if (windows.length === 0) return undefined;
  return Math.floor(Math.min(...windows) * CHARS_PER_TOKEN * COMPRESSION_INPUT_SHARE);
}

/** Observer transcript cap in chars for the named observer sub-agent. */
export function observerTranscriptMaxChars(
  subagents: SubAgentOverrides,
  observerName: string,
): number {
  return compressionInputChars(subagents, observerName) ?? DEFAULT_TRANSCRIPT_MAX_CHARS;
}

/**
 * Chars of observations the prompt replays. Never below the reflection
 * threshold, so the prompt holds the whole log until the reflector
 * consolidates it.
 */
export function observationReplayBudgetChars(reflectionThresholdChars?: number): number {
  return Math.max(MIN_OBSERVATION_REPLAY_CHARS, reflectionThresholdChars ?? 0);
}

interface ContextManagementInput {
  enabled?: boolean;
  thresholdRatio?: number;
  summarizer?: string;
  reflectionThresholdChars?: number;
}

export interface ContextBudgetInput {
  agentRunner: {
    providers: Record<
      string,
      | {
          enabled?: boolean;
          contextWindowTokens?: number;
          contextManagement?: ContextManagementInput;
        }
      | undefined
    >;
  };
  subagents: SubAgentOverrides;
}

export interface ContextBudgetIssue {
  path: (string | number)[];
  message: string;
}

export interface ContextBudgetReport {
  errors: ContextBudgetIssue[];
  warnings: ContextBudgetIssue[];
}

/**
 * Check that the context-management values of every enabled agent-runner
 * provider fit together. Errors make the configuration unusable; warnings
 * flag risky combinations.
 */
export function checkContextBudget(config: ContextBudgetInput): ContextBudgetReport {
  const errors: ContextBudgetIssue[] = [];
  const warnings: ContextBudgetIssue[] = [];
  let missingWindowWarned = false;

  for (const [providerName, provider] of Object.entries(config.agentRunner.providers)) {
    const management = provider?.contextManagement;
    if (!provider || provider.enabled === false || !management?.enabled) continue;

    const basePath = ['agentRunner', 'providers', providerName, 'contextManagement'];
    const ratio = management.thresholdRatio;

    if (ratio !== undefined && ratio > RISKY_THRESHOLD_RATIO) {
      warnings.push({
        path: [...basePath, 'thresholdRatio'],
        message:
          `provider "${providerName}": thresholdRatio ${ratio} is above ${RISKY_THRESHOLD_RATIO}; ` +
          'one turn of tool calls can overflow the context window before rotation runs.',
      });
    }

    if (management.summarizer !== OBSERVER_SUBAGENT) continue;

    const observerBudget = compressionInputChars(config.subagents, OBSERVER_SUBAGENT);
    const reflectorBudget = compressionInputChars(config.subagents, REFLECTOR_SUBAGENT);

    if ((observerBudget === undefined || reflectorBudget === undefined) && !missingWindowWarned) {
      missingWindowWarned = true;
      warnings.push({
        path: ['subagents'],
        message:
          `no contextWindowTokens on the ${OBSERVER_SUBAGENT} or ${REFLECTOR_SUBAGENT} models; ` +
          `Talon falls back to a fixed ${DEFAULT_TRANSCRIPT_MAX_CHARS}-char observer transcript.`,
      });
    }

    const reflectionThreshold = management.reflectionThresholdChars;
    if (
      reflectorBudget !== undefined &&
      reflectionThreshold !== undefined &&
      reflectionThreshold > reflectorBudget
    ) {
      errors.push({
        path: [...basePath, 'reflectionThresholdChars'],
        message:
          `provider "${providerName}": reflectionThresholdChars ${reflectionThreshold} exceeds the ` +
          `${REFLECTOR_SUBAGENT} input budget of ${reflectorBudget} chars ` +
          `(smallest contextWindowTokens × ${CHARS_PER_TOKEN} × ${COMPRESSION_INPUT_SHARE}). ` +
          'Lower reflectionThresholdChars or use a reflector model with a larger window.',
      });
    }

    if (
      observerBudget !== undefined &&
      provider.contextWindowTokens !== undefined &&
      ratio !== undefined
    ) {
      const rotationChars = provider.contextWindowTokens * ratio * CHARS_PER_TOKEN;
      if (rotationChars > observerBudget * OBSERVER_CATCH_UP_FACTOR) {
        warnings.push({
          path: [...basePath, 'thresholdRatio'],
          message:
            `provider "${providerName}": the rotation point (~${Math.round(rotationChars)} chars) is more ` +
            `than ${OBSERVER_CATCH_UP_FACTOR}× the ${OBSERVER_SUBAGENT} input budget ` +
            `(${observerBudget} chars); the observer needs several rotations to catch up.`,
        });
      }
    }
  }

  return { errors, warnings };
}
