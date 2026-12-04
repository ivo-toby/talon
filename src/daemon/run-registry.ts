/**
 * RunRegistry — the in-flight runs of this daemon and their abort switches.
 *
 * Every agent run that the AgentRunner executes registers here when it
 * starts and unregisters when it ends. The registry is shared across
 * AgentRunner rebuilds (hot reload) so a stop request always finds the run.
 *
 * Aborting a run fires its AbortSignal. The runner races the provider query
 * against that signal, passes it to the provider (SDK `abortController`, or a
 * kill of the CLI child process), and aborts in-flight host-tool calls of the
 * run. An abort requested before the provider started is remembered on the
 * entry, so the run stops as soon as it reaches the provider call.
 *
 * Two kinds of abort exist:
 * - `a2a-canceled`: the run's A2A task was canceled (`persona_task_cancel`,
 *   `talonctl a2a cancel`). The A2A task already holds the terminal state.
 * - `stopped`: a human stopped the run (`/stop` in the chat, `talonctl run
 *   cancel`). The run is recorded as `cancelled` and its queue item completes
 *   without a retry.
 */

import type { SteeringOffer } from '../pipeline/steering.js';
import type { SteeringInbox } from './run-steering.js';

/** What kind of work a registered run is doing. */
export type RunKind = 'foreground' | 'schedule' | 'a2a';

/** Why a run was aborted. */
export type RunAbortReason =
  | { kind: 'a2a-canceled' }
  | {
      kind: 'stopped';
      /** `chat` for `/stop`, `cli` for `talonctl run cancel`. */
      source: 'chat' | 'cli';
      /** Who asked: a channel sender ID, or `talonctl`. */
      requestedBy: string;
      /**
       * Hard-stop cutoff on the repository clock: the `created_at` of the
       * newest inbound message of the thread when the stop was requested.
       * Messages after it were sent after the stop and still run. Null when
       * it could not be read; then only messages steered into the run are
       * dropped.
       */
      sweepUntil?: number | null;
    };

export interface ActiveRunInfo {
  runId: string;
  threadId: string;
  queueItemId: string;
  personaId: string;
  personaName: string;
  provider: string;
  kind: RunKind;
  /** Set for A2A runs. */
  a2aTaskId: string | null;
  startedAt: number;
}

/** Error the runner uses when a human stopped a run. */
export class RunStoppedError extends Error {
  constructor(message = 'Run stopped') {
    super(message);
    this.name = 'RunStoppedError';
  }
}

interface RunEntry {
  info: ActiveRunInfo;
  controller: AbortController;
  reason: RunAbortReason | null;
  /** Set while the run's provider takes steering messages. */
  steering: SteeringInbox | null;
}

/** Handle the runner holds for its own registration. */
export interface RunRegistration {
  readonly info: ActiveRunInfo;
  /** Fires when the run is aborted for any reason. */
  readonly signal: AbortSignal;
  /** The abort reason, or null while the run has not been aborted. */
  reason(): RunAbortReason | null;
  /** Makes the run a steering target (foreground runs whose provider can steer). */
  setSteering(inbox: SteeringInbox): void;
  /** Removes the run from the registry. Idempotent. */
  unregister(): void;
}

export class RunRegistry {
  private readonly runs = new Map<string, RunEntry>();

  register(info: ActiveRunInfo): RunRegistration {
    const entry: RunEntry = {
      info,
      controller: new AbortController(),
      reason: null,
      steering: null,
    };
    this.runs.set(info.runId, entry);
    return {
      info,
      signal: entry.controller.signal,
      reason: () => entry.reason,
      setSteering: (inbox: SteeringInbox): void => {
        entry.steering = inbox;
      },
      unregister: (): void => {
        if (this.runs.get(info.runId) === entry) this.runs.delete(info.runId);
      },
    };
  }

  /** In-flight runs, oldest first. */
  list(): ActiveRunInfo[] {
    return [...this.runs.values()]
      .map((entry) => entry.info)
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  get(runId: string): ActiveRunInfo | null {
    return this.runs.get(runId)?.info ?? null;
  }

  /** In-flight runs of one thread, oldest first. */
  forThread(threadId: string): ActiveRunInfo[] {
    return this.list().filter((info) => info.threadId === threadId);
  }

  /**
   * Aborts one run. Returns false when the run is not registered or was
   * already aborted (the first reason wins).
   */
  abortRun(runId: string, reason: RunAbortReason): boolean {
    const entry = this.runs.get(runId);
    if (!entry || entry.reason !== null) return false;
    entry.reason = reason;
    entry.controller.abort(reason);
    return true;
  }

  /** Aborts the in-flight run of an A2A task. */
  abortA2ATask(taskId: string): boolean {
    for (const entry of this.runs.values()) {
      if (entry.info.a2aTaskId === taskId) {
        return this.abortRun(entry.info.runId, { kind: 'a2a-canceled' });
      }
    }
    return false;
  }

  /**
   * Offers a chat message to the newest foreground run of its thread that
   * runs the same persona and takes steering messages. Returns true when the
   * run's provider accepted it. A stopped run never takes messages.
   */
  offerSteering(
    offer: SteeringOffer,
    isBlocked: (heldQueueItemIds: Set<string>) => boolean = () => false,
  ): boolean {
    const candidates = this.forThread(offer.threadId)
      .filter((info) => info.kind === 'foreground' && info.personaId === offer.personaId)
      .reverse();
    for (const info of candidates) {
      const entry = this.runs.get(info.runId);
      if (!entry || entry.reason !== null || !entry.steering?.isOpen) continue;
      if (isBlocked(entry.steering.heldQueueItemIds())) return false;
      if (entry.steering.offer(offer)) return true;
    }
    return false;
  }

  /** True when the A2A task has a registered run. */
  hasA2ATask(taskId: string): boolean {
    for (const entry of this.runs.values()) {
      if (entry.info.a2aTaskId === taskId) return true;
    }
    return false;
  }
}
