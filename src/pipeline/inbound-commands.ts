/**
 * Inbound chat commands that the pipeline answers itself, before a message
 * is persisted or queued.
 *
 * A command handler runs after the connector's gates (allowed chats and
 * senders, group rules), so only a sender who could talk to the agent can
 * use a command. A handled command is never persisted as a message and never
 * reaches the agent; in particular `/stop` is never queued behind the run it
 * should stop.
 */

import type { InboundEvent } from '../channels/channel-types.js';

export interface InboundCommandContext {
  event: InboundEvent;
  /** Internal channel ID. */
  channelId: string;
  /** Internal thread ID, or null when the conversation has no thread yet. */
  threadId: string | null;
}

/** `handled`: the pipeline stops here. `pass`: the message continues as usual. */
export type InboundCommandOutcome = 'handled' | 'pass';

export interface InboundCommandHandler {
  handle(context: InboundCommandContext): Promise<InboundCommandOutcome>;
}

/** Commands that stop the running agent run of a conversation. */
export const STOP_COMMAND_NAMES = ['stop', 'cancel'] as const;
export type StopCommandName = (typeof STOP_COMMAND_NAMES)[number];

/**
 * `/stop` or `/cancel`, alone in the message, optionally addressed to a bot
 * (`/stop@my_bot`). Connectors already drop commands addressed to another
 * bot where the platform has them (Telegram).
 */
const STOP_COMMAND = /^\/(stop|cancel)(?:@[A-Za-z0-9_.-]+)?\s*$/i;

/**
 * Leading mentions a connector passes through unchanged: Slack and Discord
 * `<@U123>` / `<@U123|name>` / `<@!123>`, and plain `@name`. Any leading
 * mention is stripped, not only the bot's: the sender already passed the
 * connector's gates and could send a bare `/stop` anyway. In a Slack channel a message only
 * reaches Talon when it mentions the bot, so `/stop` arrives as
 * `<@U123> /stop`.
 */
const LEADING_MENTIONS = /^(?:\s*(?:<@!?[A-Za-z0-9]+(?:\|[^>]*)?>|@[A-Za-z0-9_.-]+)[\s,:]*)+/;

/** Returns the stop command in `content`, or null when it is not one. */
export function parseStopCommand(content: string): StopCommandName | null {
  const match = STOP_COMMAND.exec(content.replace(LEADING_MENTIONS, '').trim());
  if (!match) return null;
  return match[1].toLowerCase() as StopCommandName;
}

/** Runs handlers in order; the first one that handles the event wins. */
export class InboundCommandChain implements InboundCommandHandler {
  constructor(private readonly handlers: readonly InboundCommandHandler[]) {}

  async handle(context: InboundCommandContext): Promise<InboundCommandOutcome> {
    for (const handler of this.handlers) {
      if ((await handler.handle(context)) === 'handled') return 'handled';
    }
    return 'pass';
  }
}
