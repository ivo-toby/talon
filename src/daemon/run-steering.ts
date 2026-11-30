/**
 * Steering: a chat message that arrives while a foreground run of the same
 * conversation is working is handed to that run, so the agent can take it
 * into account mid-turn instead of after it ("put 5 milk on the list… oh
 * wait, make that 2").
 *
 * The queue stays the source of truth. The pipeline persists and enqueues the
 * message as usual and then offers it here. The run's provider delivers it to
 * the model and reports when the model has seen it (`consumed`). The queue
 * items are settled by the runner when the run ends, never earlier:
 *
 * - the run succeeds: the consumed messages are completed
 *   (`QueueRepository.completeSteered`); the others run next on their own;
 * - the run is stopped: `/stop` is a hard stop, so every message the user
 *   sent while the run was working is completed, steered or not
 *   (`QueueRepository.completeMessagesSentDuring`);
 * - the run fails: only messages whose answer was already delivered (a
 *   Claude turn that ended and reached the chat) are completed; the others
 *   stay queued and run on their own. That can be before the failed item's
 *   retry: the queue skips a failed item during its backoff. A daemon crash
 *   leaves them queued as well.
 *
 * Steering therefore makes a message arrive earlier; it never loses one.
 * Order is kept: a message is not steered while an older message of the
 * thread still waits in the queue (a photo, a reaction, an earlier message
 * that arrived before the provider started).
 */

import type pino from 'pino';
import type { RunSteering, SteeringMessage } from '../providers/provider.js';
import type { SteeringOffer, SteeringTarget } from '../pipeline/steering.js';
import type { RunRegistry } from './run-registry.js';

export type { SteeringOffer, SteeringTarget };

/** Upper bound on messages steered into one run; later ones queue. */
export const MAX_STEERED_MESSAGES_PER_RUN = 10;

/** Framing the model sees around a steered message. */
export function frameSteeringMessage(content: string): string {
  return [
    '[New message from the user, sent while you were still working on the previous one.',
    'Take it into account: it may add to, change or cancel what you are doing.]',
    content,
  ].join('\n');
}

/** Daemon side of {@link RunSteering} for one provider attempt. */
export class SteeringInbox implements RunSteering {
  private deliver: ((message: SteeringMessage) => void) | null = null;
  private closed = false;
  /** Offers handed to the provider, in order, keyed by message ID. */
  private readonly delivered = new Map<string, SteeringOffer>();
  private readonly consumedIds = new Set<string>();
  /** Consumed messages whose answer reached the chat (a delivered turn). */
  private readonly answeredIds = new Set<string>();

  attach(deliver: (message: SteeringMessage) => void): void {
    if (this.closed) return;
    this.deliver = deliver;
  }

  consumed(id: string): void {
    if (this.delivered.has(id)) this.consumedIds.add(id);
  }

  close(): void {
    this.closed = true;
    this.deliver = null;
  }

  /** True while the provider takes messages. */
  get isOpen(): boolean {
    return !this.closed && this.deliver !== null;
  }

  /** Every offer handed to the provider, consumed or not. */
  deliveredOffers(): SteeringOffer[] {
    return [...this.delivered.values()];
  }

  /**
   * A turn's answer was delivered: every message consumed so far has been
   * answered, so a later failure of the run must not run it again.
   */
  markAnswered(): void {
    for (const id of this.consumedIds) this.answeredIds.add(id);
  }

  /** Offers whose answer was delivered (see {@link markAnswered}). */
  answeredOffers(): SteeringOffer[] {
    return [...this.delivered.values()].filter((offer) => this.answeredIds.has(offer.messageId));
  }

  /** The offers the provider reported the model has seen. */
  consumedOffers(): SteeringOffer[] {
    return [...this.delivered.values()].filter((offer) => this.consumedIds.has(offer.messageId));
  }

  /** Queue item IDs this inbox holds; they do not block later messages. */
  heldQueueItemIds(): Set<string> {
    return new Set([...this.delivered.values()].map((offer) => offer.queueItemId));
  }

  /**
   * Hands a message to the provider. Returns false when the inbox is closed,
   * the provider has not attached yet, or the per-run cap is reached; the
   * message then stays in the queue.
   */
  offer(offer: SteeringOffer): boolean {
    if (!this.isOpen || this.delivered.size >= MAX_STEERED_MESSAGES_PER_RUN) return false;
    if (this.delivered.has(offer.messageId)) return true;
    const message: SteeringMessage = {
      id: offer.messageId,
      content: frameSteeringMessage(offer.content),
    };
    try {
      this.deliver!(message);
    } catch {
      return false;
    }
    this.delivered.set(offer.messageId, offer);
    return true;
  }
}

/**
 * Queue lookup for steering order: IDs of the thread's queue items that wait
 * to run and are older than the offered one.
 */
export type OlderWaitingItems = (threadId: string, queueItemId: string) => string[] | null;

export class RunSteeringService implements SteeringTarget {
  constructor(
    private readonly deps: {
      registry: RunRegistry;
      logger: pino.Logger;
      /** Read per offer so a hot reload of `agentRunner.steering` applies. */
      isEnabled: () => boolean;
      /** Without it, order is not checked (tests). */
      olderWaitingItems?: OlderWaitingItems;
    },
  ) {}

  offer(offer: SteeringOffer): boolean {
    if (!this.deps.isEnabled()) return false;
    const accepted = this.deps.registry.offerSteering(offer, (held) => {
      // Keep order: an older message still waiting (not one this run already
      // holds) must be answered first, so this one waits behind it.
      // A failed lookup (null) refuses: the message then simply queues. Once
      // one message of a run could not be steered, later ones queue behind it
      // too, because it cannot clear while the run holds the thread.
      if (!this.deps.olderWaitingItems) return false;
      const older = this.deps.olderWaitingItems(offer.threadId, offer.queueItemId);
      if (older === null) return true;
      return older.some((id) => !held.has(id));
    });
    if (accepted) {
      this.deps.logger.info(
        { threadId: offer.threadId, queueItemId: offer.queueItemId, messageId: offer.messageId },
        'run-steering: message handed to the running run',
      );
    }
    return accepted;
  }
}
