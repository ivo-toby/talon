/**
 * Script approvals (`/approve CODE`, `/reject CODE`) as an inbound command
 * handler of the pipeline's `InboundCommandChain`.
 *
 * The script runtime starts after the pipeline, so bootstrap appends this
 * handler to the chain once the runtime is ready. `matches` is synchronous:
 * a message without an approval code costs the pipeline no await.
 *
 * The handler works without a thread (`threadId` null): the approval service
 * finds the request by its code and checks the chat itself. A claimed message
 * is never stored or queued, so a code never reaches an agent. It is also
 * not recorded in the pipeline's idempotency store: a connector redelivery
 * reaches the service again, which is responsible for one-time use.
 */

import type { Logger } from 'pino';
import type { ChannelRegistry } from '../channels/channel-registry.js';
import type {
  InboundCommandContext,
  InboundCommandHandler,
  InboundCommandOutcome,
} from '../pipeline/inbound-commands.js';
import { createChannelSender } from './daemon-wiring.js';
import type { ScriptService } from './service.js';

export interface ScriptApprovalCommandHandlerDeps {
  service: Pick<ScriptService, 'matchesInbound' | 'handleInbound'>;
  channelRegistry: Pick<ChannelRegistry, 'get'>;
  logger: Logger;
}

export class ScriptApprovalCommandHandler implements InboundCommandHandler {
  private readonly send: ReturnType<typeof createChannelSender>;

  constructor(private readonly deps: ScriptApprovalCommandHandlerDeps) {
    this.send = createChannelSender(deps.channelRegistry);
  }

  /**
   * Offered every non-reaction event, also a long one or one with
   * attachments, because each can hold an approval code. Never logs content.
   */
  matches({ event }: InboundCommandContext): boolean {
    try {
      return this.deps.service.matchesInbound(event);
    } catch (cause) {
      this.deps.logger.error(
        {
          errName: cause instanceof Error ? cause.name : 'unknown',
          channelName: event.channelName,
        },
        'script approval command: matcher failed; continuing as a normal message',
      );
      return false;
    }
  }

  /**
   * `handled` when the service consumed the event (reply sent, attempted, or
   * none to send). A service failure or `undefined` passes the event on as a
   * normal message. Never rejects.
   */
  async handle({ event }: InboundCommandContext): Promise<InboundCommandOutcome> {
    let handled: { reply?: string } | undefined;
    try {
      handled = await this.deps.service.handleInbound(event);
    } catch (cause) {
      this.deps.logger.error(
        {
          errName: cause instanceof Error ? cause.name : 'unknown',
          channelName: event.channelName,
        },
        'script approval command: handler failed; continuing as a normal message',
      );
      return 'pass';
    }
    if (handled === undefined || handled === null) return 'pass';
    if (typeof handled.reply !== 'string') return 'handled';

    // createChannelSender never throws.
    const sent = await this.send(event.channelName, event.externalThreadId, handled.reply);
    if (sent.isErr()) {
      this.deps.logger.warn(
        { channelName: event.channelName },
        'script approval command: reply could not be sent',
      );
    }
    return 'handled';
  }
}
