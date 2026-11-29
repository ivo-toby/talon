/**
 * Steering: a chat message that arrives while a foreground run of the same
 * conversation is working is handed to that run, so the agent can take it
 * into account mid-turn instead of after it ("put 5 milk on the list… oh
 * wait, make that 2").
 *
 * The queue stays the source of truth. The pipeline persists and enqueues the
 * message as usual and then offers it here. The run's provider delivers it to
 * the model; only when the provider reports the model has seen it is its
 * queue item completed (`QueueRepository.completeSteered`). A message the
 * provider never consumes, because the run ended first, was rejected, or the
 * provider cannot steer, simply runs next from the queue: steering can make a
 * message arrive earlier, never get lost.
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

interface PendingSteer {
  offer: SteeringOffer;
  message: SteeringMessage;
}

/** Daemon side of {@link RunSteering} for one run. */
export class SteeringInbox implements RunSteering {
  private deliver: ((message: SteeringMessage) => void) | null = null;
  private closed = false;
  private accepted = 0;
  private readonly pending = new Map<string, PendingSteer>();

  constructor(private readonly onConsumed: (offer: SteeringOffer) => void) {}

  attach(deliver: (message: SteeringMessage) => void): void {
    if (this.closed) return;
    this.deliver = deliver;
  }

  consumed(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.onConsumed(pending.offer);
  }

  close(): void {
    this.closed = true;
    this.deliver = null;
  }

  /** True while the provider takes messages. */
  get isOpen(): boolean {
    return !this.closed && this.deliver !== null;
  }

  /**
   * Hands a message to the provider. Returns false when the inbox is closed,
   * the provider has not attached yet, or the per-run cap is reached; the
   * message then stays in the queue.
   */
  offer(offer: SteeringOffer): boolean {
    if (!this.isOpen || this.accepted >= MAX_STEERED_MESSAGES_PER_RUN) return false;
    const message: SteeringMessage = {
      id: offer.messageId,
      content: frameSteeringMessage(offer.content),
    };
    this.pending.set(message.id, { offer, message });
    this.accepted++;
    try {
      this.deliver!(message);
    } catch {
      this.pending.delete(message.id);
      this.accepted--;
      return false;
    }
    return true;
  }
}

export class RunSteeringService implements SteeringTarget {
  constructor(
    private readonly deps: {
      registry: RunRegistry;
      logger: pino.Logger;
      /** Read per offer so a hot reload of `agentRunner.steering` applies. */
      isEnabled: () => boolean;
    },
  ) {}

  offer(offer: SteeringOffer): boolean {
    if (!this.deps.isEnabled()) return false;
    const accepted = this.deps.registry.offerSteering(offer);
    if (accepted) {
      this.deps.logger.info(
        { threadId: offer.threadId, queueItemId: offer.queueItemId, messageId: offer.messageId },
        'run-steering: message handed to the running run',
      );
    }
    return accepted;
  }
}
