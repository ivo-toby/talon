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
  /**
   * Optional synchronous claim. When present, the chain calls `handle` only
   * if it returns true, so a message the handler does not claim costs no
   * await. Must be cheap. A throw counts as false.
   */
  matches?(context: InboundCommandContext): boolean;
  /**
   * Answers the command. With `matches`, called only after `matches`
   * returned true for the same context. Must not reject: a handler that can
   * fail returns `pass`, and the message continues as a normal message.
   */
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

/**
 * Runs handlers in order; the first one that handles the event wins.
 *
 * Handlers can be added after construction with `append`: the script runtime
 * starts after the pipeline, so its approval handler (`/approve`, `/reject`)
 * joins the chain later in bootstrap. A handler whose `matches` returns false
 * (or throws) is skipped without an await.
 */
export class InboundCommandChain implements InboundCommandHandler {
  private readonly handlers: InboundCommandHandler[];

  constructor(handlers: readonly InboundCommandHandler[] = []) {
    this.handlers = [...handlers];
  }

  /** Adds a handler after the existing ones. */
  append(handler: InboundCommandHandler): void {
    this.handlers.push(handler);
  }

  async handle(context: InboundCommandContext): Promise<InboundCommandOutcome> {
    for (const handler of this.handlers) {
      if (handler.matches !== undefined && !safeMatches(handler, context)) continue;
      if ((await handler.handle(context)) === 'handled') return 'handled';
    }
    return 'pass';
  }
}

function safeMatches(handler: InboundCommandHandler, context: InboundCommandContext): boolean {
  try {
    return handler.matches?.(context) === true;
  } catch {
    return false;
  }
}
