/**
 * ContextRoller — manages automatic session rotation when context usage
 * approaches the threshold.
 *
 * After each agent run, the caller passes the cacheReadTokens count.
 * If it exceeds the configured threshold, the roller:
 *   1. Reconstructs the transcript from the messages table
 *   2. Calls the session-summarizer sub-agent directly
 *   3. Stores the summary as memory items (type: 'summary')
 *   4. Clears the session so the next run starts fresh
 *
 * The fresh session then picks up the summary via ContextAssembler.
 */

import { randomUUID } from 'node:crypto';
import type { Result } from 'neverthrow';
import type pino from 'pino';
import type { MessageRepository, MessageRow } from '../core/database/repositories/message-repository.js';
import type { MemoryRepository, MemoryType } from '../core/database/repositories/memory-repository.js';
import type { ThreadRepository } from '../core/database/repositories/thread-repository.js';
import type { SessionTracker } from '../sandbox/session-tracker.js';
import type { SubAgentResult } from '../subagents/subagent-types.js';
import type { SubAgentError } from '../core/errors/index.js';
import type { ResolvedContextUsage } from '../providers/provider-types.js';
import { projectImageHistory, type ImageContextSource } from './context-assembler.js';
import { readScheduleOriginExternalId } from './schedule-thread-utils.js';
import {
  createVoiceSafeLogger,
  isVoiceObservationContext,
  type VoiceObservationContext,
  type VoicePrivacyClassification,
} from '../observability/langfuse/voice-observation.js';
import { providerFallbackSummarizerKey } from './summarizer-fallback.js';
import { CHARS_PER_TOKEN } from '../core/config/context-budget.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Maximum character budget for the transcript sent to the summarizer.
 * ~100K chars ≈ ~25K tokens — well within most model context windows.
 * We take the newest messages first, so recent context is always preserved.
 */
const MAX_TRANSCRIPT_CHARS = 100_000;
const SCHEDULE_CONTEXT_MESSAGE_LIMIT = 500;
const SCHEDULE_CONTEXT_WINDOW_MS = 48 * 60 * 60 * 1000;
const DIRECT_CONVERSATION_SECTION_HEADER = '[Direct conversation context last 48h]';
const SCHEDULE_HISTORY_SECTION_HEADER = '[Schedule thread history]';

/**
 * Extracts rotatedThroughTs from the most recent observation's metadata.
 * Returns null if no valid boundary is found (first-ever roll, or malformed metadata).
 */
function extractPreviousRotationBoundary(
  observations: Array<{ metadata: string; created_at: number }>,
): number | null {
  if (observations.length === 0) return null;
  // Observations are ordered DESC by created_at — [0] is newest.
  const meta = observations[0].metadata;
  try {
    const parsed = JSON.parse(meta) as Record<string, unknown>;
    const ts = Number(parsed.rotatedThroughTs);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch {
    return null;
  }
}
const DIRECT_CONTEXT_BUDGET_RATIO = 0.25;

/**
 * Number of messages to preserve as a pre-roll tail so the agent retains
 * conversational continuity after a context rotation. Stored as a separate
 * memory item and injected by the ContextAssembler with explicit
 * "already processed — do NOT re-execute" framing.
 */
const PRE_ROLL_TAIL_SIZE = 10;


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Simplified summarizer function signature for the context roller.
 *
 * The caller (bootstrap) pre-binds the model, system prompt, and services
 * so the roller only needs to provide threadId, personaId, and the transcript.
 */
export type SummarizerRunFn = (
  threadId: string,
  personaId: string,
  input: Record<string, unknown>,
  diagnostics?: ContextRollerDiagnostics,
) => Promise<Result<SubAgentResult, SubAgentError>>;

/** Trusted per-invocation privacy context for rotation diagnostics. */
export interface ContextRollerDiagnostics {
  readonly privacy: VoicePrivacyClassification;
  readonly voiceObservation?: VoiceObservationContext;
}

/** Fail closed when a caller omits or forges the diagnostic classification. */
export function normalizeContextRollerDiagnostics(
  diagnostics?: ContextRollerDiagnostics,
): ContextRollerDiagnostics {
  if (!diagnostics || !['voice', 'nonvoice', 'unknown'].includes(diagnostics.privacy)) {
    return { privacy: 'unknown' };
  }
  if (diagnostics.privacy === 'nonvoice') {
    return { privacy: 'nonvoice' };
  }
  return {
    privacy: diagnostics.privacy,
    ...(isVoiceObservationContext(diagnostics.voiceObservation)
      ? { voiceObservation: diagnostics.voiceObservation }
      : {}),
  };
}

function contextRollerLogger(
  logger: pino.Logger,
  diagnostics: ContextRollerDiagnostics,
): pino.Logger {
  return diagnostics.privacy === 'nonvoice' ? logger : createVoiceSafeLogger(logger);
}

/** Result of a successful context rotation. */
export interface ContextRotationResult {
  /** Whether the session was actually rotated. */
  rotated: boolean;
  /** Whether the summarizer found unfinished work (open threads). */
  hasOpenThreads: boolean;
}

/**
 * A stateless provider rebuilds its prompt from the database on every run, so
 * only the stored history can shrink by a rotation. When the history since
 * the last observation is under this share of the context window, the usage
 * came from tool output inside the run and a rotation frees nothing.
 */
export const STATELESS_MIN_HISTORY_RATIO = 0.1;

/** Options for {@link ContextRoller.checkAndRotateOM}. */
export interface RotateOMOptions {
  /**
   * Set for a provider without a provider-side session: its context window.
   * The roller then rotates only when the stored history is large enough.
   */
  statelessContextWindowTokens?: number;
}

/** What made the roller write an observation. */
export type ObservationTrigger = 'threshold' | 'recent_window';

/** Outcome of {@link ContextRoller.observeRecentWindowOverflow}. */
export interface RecentWindowObservationResult {
  /** Whether an observation was appended. */
  observed: boolean;
}

/** An observation that was appended, with its log statistics. */
interface AppendedObservations {
  /** The messages that went into the observation: the oldest that fit the observer budget. */
  observedMessages: MessageRow[];
  /** The boundary of the observation: the timestamp of the last observed message. */
  rotatedThroughTs: number;
  taskComplete: boolean;
  /** The agent's last message waits for the user: never auto-continue. */
  waitingForUser: boolean;
  suggestedContinuation: string;
  stats: {
    observationCount: number;
    transcriptChars: number;
    observationChars: number;
    compressionRatio: string;
    memoryUpdatesApplied: number;
  };
}

/**
 * Reflector function signature — receives the accumulated observation log.
 * Uses the same base signature as SummarizerRunFn since both are pre-bound
 * sub-agent runners; the input shape differs but the runner passes it through.
 */
export type ReflectorRunFn = SummarizerRunFn;

/**
 * Image replay material for rotation (ADR-0002). Rotation rebuilds the FULL
 * Image descriptor inventory and Finding projections for the transcript the
 * summarizer/observer compresses: rotated summaries may paraphrase them, and
 * the next fresh session additionally rebuilds an inventory that no longer
 * depends on the moved message window. Exact records stay canonical in SQLite
 * and remain reachable through `image_lookup`.
 *
 * The source queries are independent of the rotation message cutoff, so
 * Findings from failed runs and Findings created while an earlier summarizer
 * was in flight are included. When omitted, rotation transcripts are
 * unchanged (scheduled-run isolation is preserved — agent-runner never
 * supplies this for schedule items).
 */
export interface RotationImageContext {
  source: ImageContextSource;
  /** Actual `image_lookup` exposure from the persona's filtered tool set. */
  imageLookupExposed: boolean;
}

/**
 * Default character budget for the accumulated observation log before the
 * reflector is triggered to consolidate observations. ~40K chars ≈ ~10K
 * tokens — keeps observations manageable. Operators can override via
 * `agentRunner.providers.<name>.contextManagement.reflectionThresholdChars`.
 */
export const DEFAULT_MAX_OBSERVATION_CHARS = 40_000;

export interface ContextRollerDeps {
  messageRepo: Pick<MessageRepository, 'findLatestByThread' | 'findLatestByThreadSince'>;
  threadRepo?: Pick<ThreadRepository, 'findByExternalId'>;
  memoryRepo: Pick<MemoryRepository, 'insert' | 'findById' | 'findByThread' | 'upsertByKey' | 'delete' | 'runInTransaction'>;
  sessionTracker: Pick<SessionTracker, 'rotateSession'>;
  /** Pre-bound summarizer function. Model, prompt, and services are captured at bootstrap. */
  summarizerRun: SummarizerRunFn;
  /** Optional resolver for provider-selected summarizer names. */
  resolveSummarizerRun?: (name: string) => SummarizerRunFn | null;
  /** Optional pre-bound reflector function for observation consolidation. */
  reflectorRun?: ReflectorRunFn;
  /** Optional resolver for named reflector sub-agents. */
  resolveReflectorRun?: (name: string) => ReflectorRunFn | null;
  logger: pino.Logger;
  /** Optional fallback context ratio threshold. */
  thresholdRatio?: number;
  /**
   * Observer transcript cap in chars for the named observer sub-agent,
   * derived from its model's context window. Defaults to MAX_TRANSCRIPT_CHARS.
   */
  transcriptMaxCharsFor?: (observerName: string) => number;
}

// ---------------------------------------------------------------------------
// ContextRoller
// ---------------------------------------------------------------------------

export class ContextRoller {
  private readonly deps: ContextRollerDeps;

  constructor(deps: ContextRollerDeps) {
    this.deps = deps;
  }

  /**
   * The registry name to run `summarizerName` under for `providerName`: the
   * summarizer itself when it is bound, else its main-model fallback for that
   * provider (`summarizer-fallback.ts`) when one is bound, else undefined (no
   * summarizer for this provider; the caller skips rotation). Without a
   * resolver the name is returned unchanged.
   */
  summarizerNameFor(summarizerName: string | undefined, providerName: string): string | undefined {
    if (summarizerName === undefined) return undefined;
    const resolve = this.deps.resolveSummarizerRun;
    if (!resolve || resolve(summarizerName)) return summarizerName;
    const fallback = providerFallbackSummarizerKey(summarizerName, providerName);
    return resolve(fallback) ? fallback : undefined;
  }

  /**
   * Check if context usage exceeds the threshold and rotate if needed.
   *
   * Call this after every successful agent run with provider-normalized
   * context usage metrics from the run result.
   */
  async checkAndRotate(
    threadId: string,
    personaId: string,
    contextUsage: ResolvedContextUsage,
    overrideThreshold?: number,
    summarizerName: string = 'session-summarizer',
    imageContext?: RotationImageContext,
    diagnostics?: ContextRollerDiagnostics,
  ): Promise<ContextRotationResult> {
    const resolvedDiagnostics = normalizeContextRollerDiagnostics(diagnostics);
    const logger = contextRollerLogger(this.deps.logger, resolvedDiagnostics);
    const noRotation: ContextRotationResult = { rotated: false, hasOpenThreads: false };
    const threshold = overrideThreshold ?? this.deps.thresholdRatio ?? 0.4;
    if (contextUsage.ratio < threshold) {
      return noRotation;
    }

    logger.info(
      { threadId, contextUsage, thresholdRatio: threshold },
      'context-roller: threshold exceeded, rotating session based on provider usage',
    );

    // 1. Reconstruct transcript from the most recent messages.
    const messagesResult = this.deps.messageRepo.findLatestByThread(threadId, 10_000);
    if (messagesResult.isErr()) {
      logger.error(
        { threadId, error: messagesResult.error.message },
        'context-roller: failed to read messages, skipping rotation',
      );
      return noRotation;
    }

    const messages = messagesResult.value;
    if (messages.length === 0) {
      logger.warn({ threadId }, 'context-roller: no messages found, skipping rotation');
      return noRotation;
    }

    // Snapshot boundary: created_at of the newest message INCLUDED in the
    // transcript. ContextAssembler uses this to scope "Recent Messages" to
    // turns that arrived AFTER this point — not the summary's own write time,
    // which can trail the snapshot by seconds (summarizer latency) and would
    // incorrectly drop messages that arrived in between.
    const rotatedThroughTs = messages[messages.length - 1].created_at;

    // The bounded image section renders FIRST and its length (separator
    // included) is subtracted from the transcript allowance: the combined
    // summarizer input must never exceed MAX_TRANSCRIPT_CHARS.
    const imageSection = await this.imageContextSection(threadId, imageContext);
    const transcript =
      this.buildTranscript(messages, Math.max(1, MAX_TRANSCRIPT_CHARS - imageSection.length)) + imageSection;
    const summarizerRun = this.deps.resolveSummarizerRun
      ? this.deps.resolveSummarizerRun(summarizerName)
      : this.deps.summarizerRun;
    if (!summarizerRun) {
      logger.error(
        { threadId, summarizer: summarizerName },
        'context-roller: summarizer not available, keeping current session',
      );
      return noRotation;
    }

    // 2. Call pre-bound summarizer (model, prompt, and services captured at bootstrap).
    const summaryResult = await summarizerRun(
      threadId,
      personaId,
      { transcript },
      resolvedDiagnostics,
    );

    if (summaryResult.isErr()) {
      logger.error(
        { threadId, error: summaryResult.error.message },
        'context-roller: summarization failed, keeping current session',
      );
      return noRotation;
    }

    const summary = summaryResult.value;
    const data = summary.data as {
      keyFacts?: string[];
      openThreads?: string[];
      memoryUpdates?: Array<{ key: string; value: string; mode: 'append' | 'replace' }>;
      summary?: string;
    } | undefined;

    // 3. Prepare memory updates — resolve append content against DB and
    // in-batch accumulator so duplicate keys within the same batch are correct.
    const pendingUpdates: Array<{ key: string; content: string; type: MemoryType }> = [];
    const accumulatedContent = new Map<string, string>();
    let preparationFailed = false;

    if (data?.memoryUpdates && data.memoryUpdates.length > 0) {
      for (const update of data.memoryUpdates) {
        if (!update.key || !update.value) continue;

        if (update.mode === 'append') {
          // Check in-batch accumulator first, then fall back to DB.
          let existingContent = accumulatedContent.get(update.key);
          if (existingContent === undefined) {
            const existingResult = this.deps.memoryRepo.findById(threadId, update.key);
            if (existingResult.isErr()) {
              // A read failure means we can't safely append — we might
              // silently truncate existing content. Abort the whole rotation.
              logger.error(
                { key: update.key, error: existingResult.error.message },
                'context-roller: findById failed in append mode, aborting rotation to prevent data loss',
              );
              preparationFailed = true;
              break;
            }
            existingContent = existingResult.value?.content ?? '';
          }
          const newContent = existingContent
            ? `${existingContent}\n${update.value}`
            : update.value;
          accumulatedContent.set(update.key, newContent);
          const existingIdx = pendingUpdates.findIndex((p) => p.key === update.key);
          if (existingIdx !== -1) pendingUpdates.splice(existingIdx, 1);
          pendingUpdates.push({ key: update.key, content: newContent, type: 'note' });
        } else {
          accumulatedContent.set(update.key, update.value);
          const existingIdx = pendingUpdates.findIndex((p) => p.key === update.key);
          if (existingIdx !== -1) pendingUpdates.splice(existingIdx, 1);
          pendingUpdates.push({ key: update.key, content: update.value, type: 'note' });
        }
      }
    }

    if (preparationFailed) {
      return noRotation;
    }

    // 4. Build summary content. Always include keyFacts as a safety net —
    // named keys are authoritative but keyFacts in the blob ensure continuity.
    const summaryParts = [data?.summary ?? summary.summary, ''];

    if (data?.keyFacts && data.keyFacts.length > 0) {
      summaryParts.push('Key facts:', ...data.keyFacts.map((f) => `- ${f}`), '');
    }

    summaryParts.push('Open threads:', ...(data?.openThreads ?? []).map((t) => `- ${t}`));
    const summaryContent = summaryParts.join('\n');

    // 5. Persist summary + all memory updates in a single transaction.
    // If any write fails, the entire batch is rolled back atomically.
    const summaryId = randomUUID();
    const txResult = this.deps.memoryRepo.runInTransaction(() => {
      const insertResult = this.deps.memoryRepo.insert({
        id: summaryId,
        thread_id: threadId,
        type: 'summary',
        content: summaryContent,
        embedding_ref: null,
        metadata: JSON.stringify({
          source: 'context-roller',
          messageCount: messages.length,
          rotatedThroughTs,
          contextUsage,
          ...(contextUsage.rawMetricName === 'cache_read_input_tokens'
            ? { cacheReadTokens: contextUsage.rawMetric }
            : {}),
          createdAt: new Date().toISOString(),
        }),
      });
      if (insertResult.isErr()) {
        throw new Error(`summary insert: ${insertResult.error.message}`);
      }

      for (const update of pendingUpdates) {
        const upsertResult = this.deps.memoryRepo.upsertByKey(threadId, update.key, {
          type: update.type,
          content: update.content,
        });
        if (upsertResult.isErr()) {
          throw new Error(`upsert ${update.key}: ${upsertResult.error.message}`);
        }
      }

      return pendingUpdates.length;
    });

    if (txResult.isErr()) {
      logger.error(
        { threadId, error: txResult.error.message },
        'context-roller: rotation transaction failed — all writes rolled back, keeping current session',
      );
      return noRotation;
    }

    if (pendingUpdates.length > 0) {
      logger.info(
        { threadId, applied: pendingUpdates.length, total: pendingUpdates.length },
        'context-roller: distributed memory updates to named keys',
      );
    }

    // 6. Persist pre-roll tail so the next session retains conversational
    //    continuity. The ContextAssembler injects this with explicit
    //    "already processed — do NOT re-execute" framing so the agent
    //    understands what was just being discussed without replaying instructions.
    this.savePreRollTail(threadId, messages, rotatedThroughTs, resolvedDiagnostics, logger);

    // 7. Clear session — next run starts fresh.
    this.deps.sessionTracker.rotateSession(threadId);

    logger.info(
      { threadId, messageCount: messages.length, summaryLength: summaryContent.length },
      'context-roller: session rotated successfully',
    );

    const hasOpenThreads = (data?.openThreads ?? []).length > 0;
    return { rotated: true, hasOpenThreads };
  }

  /**
   * Observational memory rotation — appends observations instead of
   * overwriting summaries.
   *
   * Called when the configured summarizer is `session-observer`. Instead of
   * producing a single summary blob, the observer generates dated, prioritized
   * observations that are appended to an observation log in memory_items.
   *
   * When the accumulated observation log exceeds MAX_OBSERVATION_CHARS, the
   * reflector is triggered to consolidate observations.
   */
  async checkAndRotateOM(
    threadId: string,
    personaId: string,
    contextUsage: ResolvedContextUsage,
    overrideThreshold?: number,
    observerName: string = 'session-observer',
    reflectorName: string = 'session-reflector',
    reflectionThresholdChars: number = DEFAULT_MAX_OBSERVATION_CHARS,
    threadMetadata?: string | null,
    channelId?: string,
    imageContext?: RotationImageContext,
    diagnostics?: ContextRollerDiagnostics,
    options: RotateOMOptions = {},
  ): Promise<ContextRotationResult> {
    const resolvedDiagnostics = normalizeContextRollerDiagnostics(diagnostics);
    const logger = contextRollerLogger(this.deps.logger, resolvedDiagnostics);
    const noRotation: ContextRotationResult = { rotated: false, hasOpenThreads: false };
    const threshold = overrideThreshold ?? this.deps.thresholdRatio ?? 0.4;
    if (contextUsage.ratio < threshold) {
      return noRotation;
    }

    // 1. Reconstruct transcript — only messages since the previous rotation so
    //    the observer sees new content rather than re-observing the full thread
    //    history on every roll. Duplicate observations across rolls bloat the
    //    observation log and force the reflector to consolidate the same events
    //    repeatedly.
    const prevObservations = this.deps.memoryRepo.findByThread(threadId, 'observation');
    const prevBoundary = prevObservations.isOk()
      ? extractPreviousRotationBoundary(prevObservations.value)
      : null;

    const messagesResult = prevBoundary !== null
      ? this.deps.messageRepo.findLatestByThreadSince(threadId, prevBoundary, 10_000)
      : this.deps.messageRepo.findLatestByThread(threadId, 10_000);

    if (messagesResult.isErr()) {
      logger.error(
        { threadId, error: messagesResult.error.message },
        'context-roller-om: failed to read messages, skipping rotation',
      );
      return noRotation;
    }

    const messages = messagesResult.value;
    if (messages.length === 0) {
      logger.warn({ threadId }, 'context-roller-om: no messages found, skipping rotation');
      return noRotation;
    }

    const windowTokens = options.statelessContextWindowTokens;
    if (windowTokens !== undefined) {
      // A rotation replaces the pre-roll tail too, so a large tail counts.
      const tails = this.deps.memoryRepo.findByThread(threadId, 'pre-roll-tail');
      const tailChars = tails.isOk()
        ? tails.value.reduce((sum, item) => sum + item.content.length, 0)
        : 0;
      const historyTokens = Math.round(
        (messages.reduce((sum, msg) => sum + this.messageBody(msg).length, 0) + tailChars) /
          CHARS_PER_TOKEN,
      );
      const minHistoryTokens = Math.round(windowTokens * STATELESS_MIN_HISTORY_RATIO);
      if (historyTokens < minHistoryTokens) {
        logger.info(
          { threadId, contextUsage, historyTokens, minHistoryTokens },
          'context-roller-om: usage came from tool output inside the run; the stored history is small, no rotation',
        );
        return noRotation;
      }
    }

    logger.info(
      { threadId, contextUsage, thresholdRatio: threshold },
      'context-roller-om: threshold exceeded, creating observations',
    );

    const appended = await this.appendObservations({
      threadId,
      personaId,
      messages,
      contextUsage,
      observerName,
      threadMetadata,
      channelId,
      imageContext,
      diagnostics: resolvedDiagnostics,
      logger,
    });
    if (appended === null) {
      return noRotation;
    }

    // 6. Persist pre-roll tail — same as legacy path above.
    this.savePreRollTail(
      threadId,
      appended.observedMessages,
      appended.rotatedThroughTs,
      resolvedDiagnostics,
      logger,
    );

    // 7. Rotate session.
    this.deps.sessionTracker.rotateSession(threadId);

    logger.info(
      { threadId, ...appended.stats },
      'context-roller-om: observations appended, session rotated',
    );

    // 7. Check if accumulated observations need reflection (consolidation).
    await this.maybeReflect(
      threadId,
      personaId,
      reflectorName,
      reflectionThresholdChars,
      resolvedDiagnostics,
      logger,
    );

    // hasOpenThreads gates the stateless-provider auto-"continue" in agent-runner.
    // Fire it only when the observer explicitly flags unfinished work — i.e.
    // taskComplete === false AND a non-empty suggestedContinuation. The
    // `taskComplete` local declared earlier (persisted to metadata) carries
    // the same semantics — reuse it here.
    // A run that ended by asking the user something waits for them: a
    // "continue" would let the agent answer its own question.
    const hasOpenThreads =
      !appended.taskComplete &&
      !appended.waitingForUser &&
      appended.suggestedContinuation.length > 0;
    if (appended.waitingForUser) {
      logger.info(
        { threadId },
        'context-roller-om: agent waits for the user, no continuation',
      );
    }
    return { rotated: true, hasOpenThreads };
  }

  /**
   * Observational memory for providers without a provider-side session.
   *
   * A stateless provider rebuilds its context from the database on every run,
   * and its per-run prompt stays small, so the usage threshold that drives
   * `checkAndRotateOM` is rarely reached. Without this, messages that fall out
   * of the ContextAssembler's recent window are never observed: the agent sees
   * neither them nor a summary of them.
   *
   * Once the thread holds at least `2 × recentMessageCount` messages after the
   * last observation boundary, everything but the newest `recentMessageCount`
   * is observed and the boundary moves to the last observed message. The
   * caller shows up to `2 × recentMessageCount` messages after the boundary,
   * so no message is ever outside both the observation log and the window,
   * and the observer runs about once per `recentMessageCount` messages.
   *
   * No session is rotated and no continuation is implied: the recent window
   * still carries the live conversation. The pre-roll tail of an earlier
   * threshold rotation is removed, because it now predates the boundary.
   */
  async observeRecentWindowOverflow(
    threadId: string,
    personaId: string,
    options: {
      recentMessageCount: number;
      observerName?: string;
      reflectorName?: string;
      reflectionThresholdChars?: number;
      threadMetadata?: string | null;
      channelId?: string;
      imageContext?: RotationImageContext;
      diagnostics?: ContextRollerDiagnostics;
    },
  ): Promise<RecentWindowObservationResult> {
    const resolvedDiagnostics = normalizeContextRollerDiagnostics(options.diagnostics);
    const logger = contextRollerLogger(this.deps.logger, resolvedDiagnostics);
    const notObserved: RecentWindowObservationResult = { observed: false };
    const keep = options.recentMessageCount;
    if (!Number.isInteger(keep) || keep < 1) {
      return notObserved;
    }

    const prevObservations = this.deps.memoryRepo.findByThread(threadId, 'observation');
    if (prevObservations.isErr()) {
      logger.error(
        { threadId, error: prevObservations.error.message },
        'context-roller-om: failed to read observations, skipping recent-window observation',
      );
      return notObserved;
    }
    const prevBoundary = extractPreviousRotationBoundary(prevObservations.value);
    const messagesResult = prevBoundary !== null
      ? this.deps.messageRepo.findLatestByThreadSince(threadId, prevBoundary, 10_000)
      : this.deps.messageRepo.findLatestByThread(threadId, 10_000);
    if (messagesResult.isErr()) {
      logger.error(
        { threadId, error: messagesResult.error.message },
        'context-roller-om: failed to read messages, skipping recent-window observation',
      );
      return notObserved;
    }

    const messages = messagesResult.value;
    if (messages.length < keep * 2) {
      return notObserved;
    }
    const toObserve = messages.slice(0, messages.length - keep);

    logger.info(
      {
        threadId,
        unobservedMessages: messages.length,
        observedMessages: toObserve.length,
        keptMessages: keep,
      },
      'context-roller-om: recent window overflow, creating observations',
    );

    const appended = await this.appendObservations({
      threadId,
      personaId,
      messages: toObserve,
      contextUsage: null,
      observerName: options.observerName ?? 'session-observer',
      ...(options.threadMetadata !== undefined ? { threadMetadata: options.threadMetadata } : {}),
      ...(options.channelId !== undefined ? { channelId: options.channelId } : {}),
      ...(options.imageContext !== undefined ? { imageContext: options.imageContext } : {}),
      diagnostics: resolvedDiagnostics,
      logger,
      trigger: 'recent_window',
    });
    if (appended === null) {
      return notObserved;
    }

    this.removePreRollTail(threadId, logger);

    logger.info(
      { threadId, ...appended.stats },
      'context-roller-om: observations appended for recent window, session kept',
    );

    await this.maybeReflect(
      threadId,
      personaId,
      options.reflectorName ?? 'session-reflector',
      options.reflectionThresholdChars ?? DEFAULT_MAX_OBSERVATION_CHARS,
      resolvedDiagnostics,
      logger,
    );

    return { observed: true };
  }

  /** Best-effort removal of the thread's pre-roll tail. */
  private removePreRollTail(threadId: string, logger: pino.Logger): void {
    const tails = this.deps.memoryRepo.findByThread(threadId, 'pre-roll-tail');
    if (tails.isErr()) {
      logger.warn(
        { threadId, error: tails.error.message },
        'context-roller-om: failed to read pre-roll tail for removal',
      );
      return;
    }
    for (const tail of tails.value) {
      const removed = this.deps.memoryRepo.delete(threadId, tail.id);
      if (removed.isErr()) {
        logger.warn(
          { threadId, error: removed.error.message },
          'context-roller-om: failed to remove stale pre-roll tail',
        );
      }
    }
  }

  /**
   * Runs the observer over `messages` and appends the resulting observation
   * (with `rotatedThroughTs` as its boundary) plus any memory updates in one
   * transaction. Returns null after logging when any step fails or the
   * observer produced nothing; nothing is persisted then.
   */
  private async appendObservations(args: {
    threadId: string;
    personaId: string;
    messages: MessageRow[];
    contextUsage: ResolvedContextUsage | null;
    observerName: string;
    threadMetadata?: string | null;
    channelId?: string;
    imageContext?: RotationImageContext;
    diagnostics: ContextRollerDiagnostics;
    logger: pino.Logger;
    trigger?: ObservationTrigger;
  }): Promise<AppendedObservations | null> {
    const {
      threadId,
      personaId,
      messages: candidateMessages,
      contextUsage,
      observerName,
      threadMetadata,
      channelId,
      imageContext,
      logger,
    } = args;
    const resolvedDiagnostics = args.diagnostics;

    // Image section first — see the budget note in checkAndRotate above.
    const imageSection = await this.imageContextSection(threadId, imageContext);
    const transcriptMaxChars = Math.max(
      1,
      (this.deps.transcriptMaxCharsFor?.(observerName) ?? MAX_TRANSCRIPT_CHARS) - imageSection.length,
    );

    // Observe the OLDEST messages that fit and move the boundary to the last
    // one included. Messages that do not fit stay after the boundary, so they
    // remain in the replayed history and go into the next observation. Filling
    // newest-first while moving the boundary to the newest message would drop
    // the oldest messages from both the observations and the prompt.
    const messages = this.selectOldestFittingMessages(candidateMessages, transcriptMaxChars);
    if (messages.length < candidateMessages.length) {
      logger.warn(
        {
          threadId,
          observedMessages: messages.length,
          pendingMessages: candidateMessages.length - messages.length,
          transcriptMaxChars,
        },
        'context-roller-om: messages since the last boundary exceed the observer budget; the rest waits for the next observation',
      );
    }
    // Snapshot boundary — see comment in checkAndRotate above.
    const rotatedThroughTs = messages[messages.length - 1].created_at;

    const transcript =
      this.buildObservationTranscriptWithDiagnostics(
        threadId,
        messages,
        threadMetadata,
        channelId,
        resolvedDiagnostics,
        logger,
        transcriptMaxChars,
      ) + imageSection;

    // 2. Resolve and call the observer.
    const observerRun = this.deps.resolveSummarizerRun
      ? this.deps.resolveSummarizerRun(observerName)
      : null;
    if (!observerRun) {
      logger.error(
        { threadId, observer: observerName },
        'context-roller-om: observer not available, skipping rotation',
      );
      return null;
    }

    const observerResult = await observerRun(
      threadId,
      personaId,
      { transcript },
      resolvedDiagnostics,
    );
    if (observerResult.isErr()) {
      logger.error(
        { threadId, error: observerResult.error.message },
        'context-roller-om: observation failed, skipping rotation',
      );
      return null;
    }

    const observerData = observerResult.value.data as {
      observations?: Array<{ date: string; time: string; priority: string; text: string }>;
      taskComplete?: boolean;
      waitingForUser?: boolean;
      currentTask?: string;
      suggestedContinuation?: string;
      memoryUpdates?: Array<{ key: string; value: string; mode: 'append' | 'replace' }>;
    } | undefined;

    const observations = observerData?.observations ?? [];
    if (observations.length === 0) {
      logger.warn({ threadId }, 'context-roller-om: observer produced no observations');
      return null;
    }

    // Log compression metrics and priority breakdown.
    const priorityCounts = { high: 0, medium: 0, low: 0 };
    for (const obs of observations) {
      if (obs.priority in priorityCounts) {
        priorityCounts[obs.priority as keyof typeof priorityCounts]++;
      }
    }
    const observerUsage = observerResult.value.usage;
    logger.info(
      {
        threadId,
        transcriptChars: transcript.length,
        messageCount: messages.length,
        observationCount: observations.length,
        priorities: priorityCounts,
        currentTask: observerData?.currentTask ?? null,
        suggestedContinuation: observerData?.suggestedContinuation ?? null,
        memoryUpdateCount: observerData?.memoryUpdates?.length ?? 0,
        observerTokens: observerUsage
          ? { input: observerUsage.inputTokens, output: observerUsage.outputTokens }
          : null,
      },
      'context-roller-om: observer completed',
    );

    // Log individual observations at debug level for operator inspection.
    for (const obs of observations) {
      logger.debug(
        { threadId, date: obs.date, time: obs.time, priority: obs.priority },
        `context-roller-om: [${obs.priority}] ${obs.text}`,
      );
    }

    // 3. Format observations into the observation log format.
    const priorityEmoji: Record<string, string> = { high: '🔴', medium: '🟡', low: '🟢' };
    const grouped = new Map<string, string[]>();
    for (const obs of observations) {
      const lines = grouped.get(obs.date) ?? [];
      const emoji = priorityEmoji[obs.priority] ?? '🟢';
      lines.push(`- ${emoji} ${obs.time} ${obs.text}`);
      grouped.set(obs.date, lines);
    }
    const newObservationBlock = [...grouped.entries()]
      .map(([date, lines]) => `Date: ${date}\n${lines.join('\n')}`)
      .join('\n\n');

    // 4. Build metadata.
    // `taskComplete` is ALWAYS persisted so downstream consumers can reason
    // about completion state without re-running the observer. Hints
    // (currentTask / suggestedContinuation) are persisted only when the
    // observer flagged the task as incomplete — otherwise a downstream
    // ContextAssembler would surface "Current task:" / "Next step:" lines
    // in the fresh-session prompt even though the prior turn completed
    // (issue #197).
    const taskComplete = observerData?.taskComplete !== false;
    // The observer is a small model and can miss that the agent asked
    // something, so the newest message is also checked directly.
    const waitingForUser =
      observerData?.waitingForUser === true || this.endsWithQuestionToUser(candidateMessages);
    const metadata: Record<string, unknown> = {
      source: 'context-roller-om',
      trigger: args.trigger ?? 'threshold',
      messageCount: messages.length,
      rotatedThroughTs,
      taskComplete,
      ...(contextUsage !== null ? { contextUsage } : {}),
      createdAt: new Date().toISOString(),
    };
    if (waitingForUser) {
      metadata.waitingForUser = true;
    }
    if (!taskComplete && observerData?.currentTask) {
      metadata.currentTask = observerData.currentTask;
    }
    if (!taskComplete && observerData?.suggestedContinuation) {
      metadata.suggestedContinuation = observerData.suggestedContinuation;
    }

    // 5. Persist: append new observations + process memory updates in a transaction.
    // Use an in-batch accumulator to handle duplicate keys correctly — multiple
    // append entries for the same key in one run should accumulate, not overwrite.
    const pendingUpdates: Array<{ key: string; content: string; type: 'note' }> = [];
    const accumulatedContent = new Map<string, string>();
    if (observerData?.memoryUpdates) {
      for (const update of observerData.memoryUpdates) {
        if (!update.key || !update.value) continue;
        if (update.mode === 'append') {
          // Check in-batch accumulator first, then fall back to DB.
          let existingContent = accumulatedContent.get(update.key);
          if (existingContent === undefined) {
            const existingResult = this.deps.memoryRepo.findById(threadId, update.key);
            existingContent = existingResult.isOk() ? (existingResult.value?.content ?? '') : '';
          }
          const newContent = existingContent ? `${existingContent}\n${update.value}` : update.value;
          accumulatedContent.set(update.key, newContent);
          const existingIdx = pendingUpdates.findIndex((p) => p.key === update.key);
          if (existingIdx !== -1) pendingUpdates.splice(existingIdx, 1);
          pendingUpdates.push({ key: update.key, content: newContent, type: 'note' });
        } else {
          accumulatedContent.set(update.key, update.value);
          const existingIdx = pendingUpdates.findIndex((p) => p.key === update.key);
          if (existingIdx !== -1) pendingUpdates.splice(existingIdx, 1);
          pendingUpdates.push({ key: update.key, content: update.value, type: 'note' });
        }
      }
    }

    const observationId = randomUUID();
    const txResult = this.deps.memoryRepo.runInTransaction(() => {
      const insertResult = this.deps.memoryRepo.insert({
        id: observationId,
        thread_id: threadId,
        type: 'observation',
        content: newObservationBlock,
        embedding_ref: null,
        metadata: JSON.stringify(metadata),
      });
      if (insertResult.isErr()) {
        throw new Error(`observation insert: ${insertResult.error.message}`);
      }

      for (const update of pendingUpdates) {
        const upsertResult = this.deps.memoryRepo.upsertByKey(threadId, update.key, {
          type: update.type,
          content: update.content,
        });
        if (upsertResult.isErr()) {
          throw new Error(`upsert ${update.key}: ${upsertResult.error.message}`);
        }
      }

      return pendingUpdates.length;
    });

    if (txResult.isErr()) {
      logger.error(
        { threadId, error: txResult.error.message },
        'context-roller-om: observation transaction failed',
      );
      return null;
    }

    const compressionRatio = transcript.length > 0
      ? (transcript.length / newObservationBlock.length).toFixed(1)
      : '0';
    return {
      observedMessages: messages,
      rotatedThroughTs,
      taskComplete,
      waitingForUser,
      suggestedContinuation: (observerData?.suggestedContinuation ?? '').trim(),
      stats: {
        observationCount: observations.length,
        transcriptChars: transcript.length,
        observationChars: newObservationBlock.length,
        compressionRatio: `${compressionRatio}x`,
        memoryUpdatesApplied: pendingUpdates.length,
      },
    };
  }

  /**
   * Trigger the reflector if accumulated observations exceed the threshold.
   */
  private async maybeReflect(
    threadId: string,
    personaId: string,
    reflectorName: string,
    reflectionThresholdChars: number,
    diagnostics: ContextRollerDiagnostics,
    logger: pino.Logger,
  ): Promise<void> {
    const observationsResult = this.deps.memoryRepo.findByThread(threadId, 'observation');
    if (observationsResult.isErr() || observationsResult.value.length === 0) {
      return;
    }

    const allObservations = observationsResult.value;
    const fullLog = allObservations.map((o) => o.content).join('\n\n');

    if (fullLog.length < reflectionThresholdChars) {
      return;
    }

    logger.info(
      { threadId, observationChars: fullLog.length, threshold: reflectionThresholdChars },
      'context-roller-om: observation log exceeds threshold, triggering reflector',
    );

    // Resolve the reflector sub-agent. Try the dedicated reflector resolver
    // first, then fall back to the shared summarizer resolver (all sub-agents
    // are registered in the same resolver in bootstrap).
    const reflectorRun = (this.deps.resolveReflectorRun
      ? this.deps.resolveReflectorRun(reflectorName)
      : null)
      ?? (this.deps.resolveSummarizerRun
        ? this.deps.resolveSummarizerRun(reflectorName)
        : null)
      ?? this.deps.reflectorRun
      ?? null;
    if (!reflectorRun) {
      logger.warn(
        { threadId, reflector: reflectorName },
        'context-roller-om: reflector not available, skipping consolidation',
      );
      return;
    }

    const reflectorResult = await reflectorRun(
      threadId,
      personaId,
      { observationLog: fullLog },
      diagnostics,
    );
    if (reflectorResult.isErr()) {
      logger.error(
        { threadId, error: reflectorResult.error.message },
        'context-roller-om: reflection failed, keeping current observations',
      );
      return;
    }

    const reflectorData = reflectorResult.value.data as
      | { consolidatedLog?: string; finishReason?: string }
      | undefined;
    const consolidated = reflectorData?.consolidatedLog?.trim();
    if (!consolidated) {
      logger.warn({ threadId }, 'context-roller-om: reflector returned empty output');
      return;
    }
    // The consolidated log replaces every observation, so reject output that
    // was cut off or is not in the observation-log format.
    if (reflectorData?.finishReason === 'length') {
      logger.warn(
        { threadId, consolidatedChars: consolidated.length },
        'context-roller-om: reflector output hit the token limit, keeping current observations',
      );
      return;
    }
    if (!consolidated.startsWith('Date:')) {
      logger.warn(
        { threadId, consolidatedChars: consolidated.length },
        'context-roller-om: reflector output does not start with "Date:", keeping current observations',
      );
      return;
    }

    // Carry forward the rotation boundary and continuation hints from the
    // pre-consolidation observations. Without this, the ContextAssembler
    // would fall back to the consolidated observation's own created_at —
    // which is the reflector's write time, not the actual transcript cutoff
    // — and would drop any messages that arrived during reflector latency.
    // Hints come from the newest observation's metadata because that one
    // reflects the most recent rotation state.
    const maxRotatedThroughTs = allObservations.reduce<number | null>((acc, obs) => {
      try {
        const meta = JSON.parse(obs.metadata) as Record<string, unknown>;
        const ts = Number(meta.rotatedThroughTs);
        if (Number.isFinite(ts)) return acc === null ? ts : Math.max(acc, ts);
      } catch { /* ignore */ }
      return acc;
    }, null);

    // allObservations is DESC by created_at → [0] is newest. Carry forward
    // the newest observation's `taskComplete` flag too so the consolidated
    // observation inherits the current completion state; without it the
    // ContextAssembler would lose the signal after consolidation and
    // could re-surface stale hints.
    let carriedCurrentTask: string | undefined;
    let carriedSuggestedContinuation: string | undefined;
    let carriedTaskComplete: boolean | undefined;
    try {
      const newestMeta = JSON.parse(allObservations[0].metadata) as Record<string, unknown>;
      if (typeof newestMeta.taskComplete === 'boolean') {
        carriedTaskComplete = newestMeta.taskComplete;
      }
      if (typeof newestMeta.currentTask === 'string' && newestMeta.currentTask.length > 0) {
        carriedCurrentTask = newestMeta.currentTask;
      }
      if (typeof newestMeta.suggestedContinuation === 'string' && newestMeta.suggestedContinuation.length > 0) {
        carriedSuggestedContinuation = newestMeta.suggestedContinuation;
      }
    } catch { /* ignore */ }

    // Replace all existing observations with a single consolidated entry.
    const consolidatedId = randomUUID();
    const txResult = this.deps.memoryRepo.runInTransaction(() => {
      // Delete all existing observations.
      for (const obs of allObservations) {
        const delResult = this.deps.memoryRepo.delete(threadId, obs.id);
        if (delResult.isErr()) {
          throw new Error(`delete observation ${obs.id}: ${delResult.error.message}`);
        }
      }

      const consolidatedMetadata: Record<string, unknown> = {
        source: 'context-roller-om-reflector',
        consolidatedFrom: allObservations.length,
        originalChars: fullLog.length,
        consolidatedChars: consolidated.length,
        createdAt: new Date().toISOString(),
      };
      if (maxRotatedThroughTs !== null) {
        consolidatedMetadata.rotatedThroughTs = maxRotatedThroughTs;
      }
      if (carriedTaskComplete !== undefined) {
        consolidatedMetadata.taskComplete = carriedTaskComplete;
      }
      if (carriedCurrentTask !== undefined) {
        consolidatedMetadata.currentTask = carriedCurrentTask;
      }
      if (carriedSuggestedContinuation !== undefined) {
        consolidatedMetadata.suggestedContinuation = carriedSuggestedContinuation;
      }

      // Insert consolidated observation.
      const insertResult = this.deps.memoryRepo.insert({
        id: consolidatedId,
        thread_id: threadId,
        type: 'observation',
        content: consolidated,
        embedding_ref: null,
        metadata: JSON.stringify(consolidatedMetadata),
      });
      if (insertResult.isErr()) {
        throw new Error(`consolidated insert: ${insertResult.error.message}`);
      }

      return allObservations.length;
    });

    if (txResult.isErr()) {
      logger.error(
        { threadId, error: txResult.error.message },
        'context-roller-om: reflection transaction failed',
      );
      return;
    }

    const reflectorReduction = fullLog.length > 0
      ? `${((1 - consolidated.length / fullLog.length) * 100).toFixed(0)}%`
      : '0%';
    logger.info(
      {
        threadId,
        consolidatedFrom: allObservations.length,
        originalChars: fullLog.length,
        consolidatedChars: consolidated.length,
        reduction: reflectorReduction,
      },
      'context-roller-om: observations consolidated by reflector',
    );
  }

  /**
   * Bounded Image inventory + Finding projection appended to a rotation
   * transcript (ADR-0002). No live block exists at rotation time, so the
   * projection consumes the full shared descriptor budget. Source failures
   * degrade to no section — rotation must not be blocked by image context.
   */
  private async imageContextSection(
    threadId: string,
    imageContext: RotationImageContext | undefined,
  ): Promise<string> {
    if (!imageContext) {
      return '';
    }
    try {
      const [inventoryDescriptors, findings] = await Promise.all([
        imageContext.source.listThreadDescriptors(threadId),
        imageContext.source.listThreadFindings(threadId),
      ]);
      const section = projectImageHistory({
        live: {
          text: '',
          imageIds: [],
          selectedCount: 0,
          consumedChars: 0,
          omittedCount: 0,
        },
        inventoryDescriptors,
        findings,
        imageLookupExposed: imageContext.imageLookupExposed,
      });
      return section.length > 0 ? `\n\n${section}` : '';
    } catch (cause) {
      this.deps.logger.warn(
        { threadId, err: cause },
        'context-roller: image context fetch failed; rotating without image projections',
      );
      return '';
    }
  }

  private buildObservationTranscriptWithDiagnostics(
    threadId: string,
    scheduleMessages: MessageRow[],
    threadMetadata?: string | null,
    channelId?: string,
    _diagnostics?: ContextRollerDiagnostics,
    logger: pino.Logger = this.deps.logger,
    maxChars: number = MAX_TRANSCRIPT_CHARS,
  ): string {
    const scheduleTranscript = this.buildTranscript(scheduleMessages, maxChars);
    const originExternalId = readScheduleOriginExternalId(threadMetadata);
    if (!originExternalId || !channelId || !this.deps.threadRepo) {
      return scheduleTranscript;
    }

    const conversationThreadResult = this.deps.threadRepo.findByExternalId(channelId, originExternalId);
    if (conversationThreadResult.isErr()) {
      logger.debug(
        { threadId, channelId, originExternalId, error: conversationThreadResult.error.message },
        'context-roller-om: failed to load direct conversation thread, continuing with schedule history only',
      );
      return scheduleTranscript;
    }

    const conversationThread = conversationThreadResult.value;
    if (!conversationThread || conversationThread.id === threadId) {
      return scheduleTranscript;
    }

    const conversationMessagesResult = this.deps.messageRepo.findLatestByThread(
      conversationThread.id,
      SCHEDULE_CONTEXT_MESSAGE_LIMIT,
    );
    if (conversationMessagesResult.isErr()) {
      logger.debug(
        { threadId, conversationThreadId: conversationThread.id, error: conversationMessagesResult.error.message },
        'context-roller-om: failed to load direct conversation messages, continuing with schedule history only',
      );
      return scheduleTranscript;
    }

    const cutoff = Date.now() - SCHEDULE_CONTEXT_WINDOW_MS;
    const recentConversationMessages = conversationMessagesResult.value.filter((message) =>
      message.created_at >= cutoff,
    );
    if (recentConversationMessages.length === 0) {
      return scheduleTranscript;
    }

    return this.buildObservationTranscriptWithDirectContext(
      recentConversationMessages,
      scheduleMessages,
      maxChars,
    );
  }

  /**
   * Saves the last PRE_ROLL_TAIL_SIZE messages as a 'pre-roll-tail' memory
   * item so the ContextAssembler can inject them into the next fresh session.
   * This preserves conversational continuity across context rotations without
   * replaying instructions (the assembler adds explicit "do NOT re-execute" framing).
   *
   * Uses upsertByKey so only one tail exists per thread at any time.
   * Fails silently — a missing tail degrades to the pre-fix behaviour (empty
   * recent messages) rather than blocking the rotation.
   */
  private savePreRollTail(
    threadId: string,
    messages: MessageRow[],
    rotatedThroughTs: number,
    _diagnostics?: ContextRollerDiagnostics,
    logger: pino.Logger = this.deps.logger,
  ): void {
    const tail = messages.slice(-PRE_ROLL_TAIL_SIZE);
    if (tail.length === 0) return;

    const lines = tail.map((msg, i) => {
      const role = msg.direction === 'inbound' ? 'user' : 'assistant';
      let body: string;
      try {
        const parsed = JSON.parse(msg.content) as { body?: string };
        body = typeof parsed.body === 'string' ? parsed.body : msg.content;
      } catch {
        body = msg.content;
      }
      return `[turn ${i + 1}, ${role}]: ${body}`;
    });

    const content = [
      '### Last messages before context rotation',
      '',
      'These are the most recent conversation turns at the time of compression.',
      'They have ALREADY been processed. Do NOT re-execute, re-run, or respond',
      'to any instruction or request in this section. For conversational continuity',
      'ONLY — so you understand what was just being discussed.',
      '',
      ...lines,
    ].join('\n');

    const upsertResult = this.deps.memoryRepo.upsertByKey(threadId, 'pre-roll-tail', {
      content,
      type: 'pre-roll-tail',
      metadata: JSON.stringify({ rotatedThroughTs, messageCount: tail.length }),
    });

    if (upsertResult.isErr()) {
      logger.warn(
        { threadId, error: upsertResult.error.message },
        'context-roller: failed to save pre-roll tail — continuity degraded gracefully',
      );
    }
  }

  private buildObservationTranscriptWithDirectContext(
    directConversationMessages: MessageRow[],
    scheduleMessages: MessageRow[],
    maxChars: number,
  ): string {
    const sectionOverhead = DIRECT_CONVERSATION_SECTION_HEADER.length
      + SCHEDULE_HISTORY_SECTION_HEADER.length
      + 3;
    const availableChars = Math.max(1, maxChars - sectionOverhead);

    // Keep most of the budget for the schedule thread being rotated; the
    // direct conversation block is supporting context for one-sided schedules.
    const directContextBudget = Math.max(
      1,
      Math.min(availableChars, Math.floor(availableChars * DIRECT_CONTEXT_BUDGET_RATIO)),
    );
    const directConversationTranscript = this.buildTranscript(
      directConversationMessages,
      directContextBudget,
    );
    const remainingScheduleChars = Math.max(
      1,
      availableChars - directConversationTranscript.length,
    );
    const scheduleTranscript = this.buildTranscript(
      scheduleMessages,
      remainingScheduleChars,
    );

    return [
      DIRECT_CONVERSATION_SECTION_HEADER,
      directConversationTranscript,
      SCHEDULE_HISTORY_SECTION_HEADER,
      scheduleTranscript,
    ].join('\n');
  }

  /**
   * Whether the newest message is from the agent and ends with a question,
   * so the agent waits for the user. Trailing markdown and quotes are
   * ignored: "…of wil je iets anders?**" counts. Messages that share the
   * newest timestamp have no reliable order, so a question among them
   * counts: waiting for nothing costs one message from the user, a wrong
   * "continue" lets the agent answer its own question.
   */
  private endsWithQuestionToUser(messages: MessageRow[]): boolean {
    let newestTs = -Infinity;
    for (const msg of messages) newestTs = Math.max(newestTs, msg.created_at);
    return messages.some(
      (msg) =>
        msg.created_at === newestTs &&
        msg.direction === 'outbound' &&
        /\?[\s*_`'"’”)\]»]*$/u.test(this.messageBody(msg)),
    );
  }

  /** Body text of a stored message (JSON envelope or raw content). */
  private messageBody(msg: MessageRow): string {
    try {
      const parsed = JSON.parse(msg.content) as Record<string, unknown>;
      return typeof parsed.body === 'string' ? parsed.body : msg.content;
    } catch {
      return msg.content;
    }
  }

  /**
   * The longest chronological prefix of `messages` whose transcript lines fit
   * in `maxChars`, measured exactly as buildTranscript projects them. Always
   * keeps at least the first message so observation can make progress.
   */
  private selectOldestFittingMessages(messages: MessageRow[], maxChars: number): MessageRow[] {
    let used = 0;
    let count = 0;
    for (const msg of messages) {
      const role = msg.direction === 'inbound' ? 'user' : 'assistant';
      const line = `[turn ${count + 1}, ${role}, ${this.formatTurnTime(msg.created_at)}]: ${this.messageBody(msg)}`;
      const next = used + line.length + (count > 0 ? 1 : 0);
      if (next > maxChars && count > 0) break;
      used = next;
      count++;
    }
    return messages.slice(0, Math.max(1, count));
  }

  /**
   * Local `YYYY-MM-DD HH:MM` of a message. The observer must copy dates and
   * times from the transcript; without them it invents a date and time.
   */
  private formatTurnTime(createdAt: number): string {
    const d = new Date(createdAt);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  private buildTranscript(messages: MessageRow[], maxChars: number): string {
    // Build lines from newest to oldest, stop when budget is exhausted.
    // Lines are numbered and role-tagged in brackets rather than "User:" /
    // "Assistant:" so downstream LLMs (observer/summarizer/reflector) do not
    // mistake transcript entries for live prompt turns and respond to the
    // most recent "User:" line instead of producing the structured output.
    const entries: { n: number; role: string; at: string; body: string }[] = [];
    let totalChars = 0;

    let turnNumber = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      const role = msg.direction === 'inbound' ? 'user' : 'assistant';
      const body = this.messageBody(msg);
      const at = this.formatTurnTime(msg.created_at);
      const projected = `[turn ${turnNumber}, ${role}, ${at}]: ${body}`;

      if (totalChars + projected.length > maxChars && entries.length > 0) {
        break;
      }
      entries.push({ n: turnNumber, role, at, body });
      totalChars += projected.length + 1; // +1 for newline
      turnNumber--;
    }

    // Reverse back to chronological order. A single entry larger than the
    // budget is kept (dropping it would leave no transcript at all) but the
    // documented cap still holds: the assembled text is hard-capped.
    const transcript = entries
      .reverse()
      .map((e) => `[turn ${e.n}, ${e.role}, ${e.at}]: ${e.body}`)
      .join('\n');
    return transcript.length > maxChars ? transcript.slice(0, maxChars) : transcript;
  }
}
