/**
 * Stopping in-flight runs: `/stop` (or `/cancel`) in a chat and
 * `talonctl run cancel` go through {@link RunStopService}.
 *
 * - A chat stop aborts the foreground runs of that conversation only. It is
 *   a hard stop: the runner also drops every message the user sent while the
 *   run was working (up to the newest inbound message at the time of the
 *   stop, read here as `sweepUntil`). Messages that waited before the run
 *   started, A2A runs delegated from it and background agents are left alone.
 * - A CLI stop by run ID aborts that run. An A2A run is stopped by canceling
 *   its A2A task, so the task lifecycle (terminal state, caller wake-up)
 *   stays in one place.
 *
 * Every request is audit-logged as `run.cancel`, including the ones that
 * found nothing to stop.
 */

import type pino from 'pino';
import type { AuditLogger } from '../core/logging/audit-logger.js';
import type { ChannelRegistry } from '../channels/channel-registry.js';
import type { A2ATaskMapper } from '../a2a/a2a-task-mapper.js';
import {
  parseStopCommand,
  type InboundCommandContext,
  type InboundCommandHandler,
  type InboundCommandOutcome,
} from '../pipeline/inbound-commands.js';
import type { ActiveRunInfo, RunRegistry } from './run-registry.js';

export const STOPPED_REPLY = 'Stopped.';
/** Stop commands remembered for redelivery dedup. */
const MAX_REMEMBERED_STOP_KEYS = 1_000;
export const NOTHING_RUNNING_REPLY = 'Nothing is running.';

export interface StopRequester {
  source: 'chat' | 'cli';
  /** Channel sender ID for a chat stop, `talonctl` for the CLI. */
  requestedBy: string;
  /** Channel name for a chat stop. */
  channelName?: string;
}

export interface StopRunResult {
  found: boolean;
  stopped: boolean;
  run: ActiveRunInfo | null;
  /** Why nothing was stopped, when `found` is true and `stopped` is false. */
  reason?: string;
}

export interface RunStopServiceDeps {
  registry: RunRegistry;
  auditLogger: AuditLogger;
  logger: pino.Logger;
  /** Read at stop time; null when A2A is not available. */
  getA2ATaskMapper: () => A2ATaskMapper | null;
  /**
   * `created_at` of the thread's newest inbound message, read at stop time
   * (the hard-stop cutoff). Null when unknown; then only messages steered
   * into the run are dropped. Optional for tests.
   */
  latestInboundMessageAt?: (threadId: string) => number | null;
}

export class RunStopService {
  constructor(private readonly deps: RunStopServiceDeps) {}

  listRuns(): ActiveRunInfo[] {
    return this.deps.registry.list();
  }

  /**
   * Aborts the foreground runs of one thread (null: a conversation without a
   * thread yet, which has nothing to stop). Returns the runs it stopped.
   */
  stopThread(threadId: string | null, requester: StopRequester): ActiveRunInfo[] {
    const stopped: ActiveRunInfo[] = [];
    const runs = threadId === null ? [] : this.deps.registry.forThread(threadId);
    for (const run of runs) {
      if (run.kind !== 'foreground') continue;
      if (
        this.deps.registry.abortRun(run.runId, {
          kind: 'stopped',
          source: requester.source,
          requestedBy: requester.requestedBy,
          sweepUntil: this.sweepUntil(run.threadId),
        })
      ) {
        stopped.push(run);
      }
    }
    this.audit(threadId ?? undefined, stopped, requester);
    return stopped;
  }

  /** Aborts one run by run ID. */
  stopRun(runId: string, requester: StopRequester): StopRunResult {
    const run = this.deps.registry.get(runId);
    if (!run) {
      this.audit(undefined, [], requester, { runId, found: false });
      return { found: false, stopped: false, run: null };
    }

    let stopped: boolean;
    let reason: string | undefined;
    if (run.a2aTaskId !== null) {
      const mapper = this.deps.getA2ATaskMapper();
      if (!mapper) {
        stopped = false;
        reason = 'A2A is not available in this daemon';
      } else {
        // Canceling the task aborts its run through the A2A abort hook.
        const result = mapper.cancelTask(run.a2aTaskId, `stopped via ${requester.source}`, {
          wakeCaller: true,
        });
        stopped = result.isOk() && result.value;
        if (result.isErr()) reason = result.error.message;
        else if (!result.value) reason = 'A2A task is already finished';
      }
    } else {
      stopped = this.deps.registry.abortRun(runId, {
        kind: 'stopped',
        source: requester.source,
        requestedBy: requester.requestedBy,
        sweepUntil: this.sweepUntil(run.threadId),
      });
      if (!stopped) reason = 'run is already stopping';
    }

    this.audit(run.threadId, stopped ? [run] : [], requester, { runId, found: true });
    return { found: true, stopped, run, ...(reason !== undefined ? { reason } : {}) };
  }

  private sweepUntil(threadId: string): number | null {
    try {
      return this.deps.latestInboundMessageAt?.(threadId) ?? null;
    } catch (cause) {
      this.deps.logger.warn(
        { threadId, err: cause instanceof Error ? cause.message : String(cause) },
        'run-stop: could not read the hard-stop cutoff; only steered messages are dropped',
      );
      return null;
    }
  }

  private audit(
    threadId: string | undefined,
    stopped: readonly ActiveRunInfo[],
    requester: StopRequester,
    extra: Record<string, unknown> = {},
  ): void {
    try {
      this.deps.auditLogger.logRunCancel({
        action: 'run.cancel',
        ...(threadId !== undefined ? { threadId } : {}),
        ...(stopped.length === 1
          ? { runId: stopped[0].runId, personaId: stopped[0].personaId }
          : {}),
        details: {
          source: requester.source,
          requestedBy: requester.requestedBy,
          ...(requester.channelName !== undefined ? { channelName: requester.channelName } : {}),
          stoppedRunIds: stopped.map((run) => run.runId),
          outcome: stopped.length > 0 ? 'stopped' : 'nothing_running',
          ...extra,
        },
      });
    } catch (cause) {
      this.deps.logger.warn(
        { err: cause instanceof Error ? cause.message : String(cause) },
        'run-stop: failed to write audit entry',
      );
    }
  }
}

export interface StopCommandHandlerDeps {
  stopService: RunStopService;
  channelRegistry: ChannelRegistry;
  logger: pino.Logger;
}

/**
 * Answers `/stop` and `/cancel` in a chat: aborts the conversation's running
 * foreground run and replies "Stopped." or "Nothing is running.".
 *
 * Only plain text counts: a message with attachments is passed on, so a
 * photo captioned "/stop" is not swallowed.
 */
export class StopCommandHandler implements InboundCommandHandler {
  /**
   * Delivery keys of stop commands already handled. A stop is never stored,
   * so the pipeline's dedup cannot catch a redelivered update; without this a
   * redelivery could stop a later run.
   */
  private readonly handledKeys = new Set<string>();

  constructor(private readonly deps: StopCommandHandlerDeps) {}

  async handle(context: InboundCommandContext): Promise<InboundCommandOutcome> {
    const { event, threadId } = context;
    if ((event.attachments?.length ?? 0) > 0) return 'pass';
    const command = parseStopCommand(event.content);
    if (command === null) return 'pass';

    const deliveryKey = `${event.channelName}:${event.idempotencyKey}`;
    if (this.handledKeys.has(deliveryKey)) {
      this.deps.logger.debug({ channelName: event.channelName }, 'stop command: redelivered, ignored');
      return 'handled';
    }
    this.handledKeys.add(deliveryKey);
    if (this.handledKeys.size > MAX_REMEMBERED_STOP_KEYS) {
      const oldest = this.handledKeys.values().next().value;
      if (oldest !== undefined) this.handledKeys.delete(oldest);
    }

    // No thread yet means nothing ever ran here; the request is still audited.
    const stopped = this.deps.stopService.stopThread(threadId, {
      source: 'chat',
      requestedBy: event.senderId,
      channelName: event.channelName,
    });

    this.deps.logger.info(
      {
        channelName: event.channelName,
        threadId,
        command,
        stoppedRunIds: stopped.map((run) => run.runId),
      },
      stopped.length > 0 ? 'stop command: run stopped' : 'stop command: nothing running',
    );

    const connector = this.deps.channelRegistry.get(event.channelName);
    if (!connector) return 'handled';
    try {
      const sent = await connector.send(event.externalThreadId, {
        body: stopped.length > 0 ? STOPPED_REPLY : NOTHING_RUNNING_REPLY,
      });
      if (sent.isErr()) {
        this.deps.logger.warn(
          { channelName: event.channelName, err: sent.error.message },
          'stop command: confirmation could not be sent',
        );
      }
    } catch (cause) {
      this.deps.logger.warn(
        {
          channelName: event.channelName,
          err: cause instanceof Error ? cause.message : String(cause),
        },
        'stop command: confirmation could not be sent',
      );
    }
    return 'handled';
  }
}
