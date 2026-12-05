/**
 * Pipeline side of steering (see `src/daemon/run-steering.ts`): after a text
 * message is persisted and enqueued, the pipeline offers it to the running
 * run of its thread. The offer is best effort: whatever the outcome, the
 * message is already durable and queued.
 */

export interface SteeringOffer {
  threadId: string;
  personaId: string;
  queueItemId: string;
  messageId: string;
  content: string;
}

export interface SteeringTarget {
  /** Returns true when a running run took the message. */
  offer(offer: SteeringOffer): boolean;
}
