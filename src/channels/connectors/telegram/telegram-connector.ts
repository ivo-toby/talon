/**
 * Telegram channel connector.
 *
 * Implements the ChannelConnector interface using the Telegram Bot API with
 * long polling. Translates between the canonical InboundEvent / AgentOutput
 * types and Telegram Bot API payloads.
 */

import type pino from 'pino';
import type {
  ChannelConnector,
  InboundEvent,
  AgentOutput,
  InboundReplyContext,
  MessageTarget,
  SendReceipt,
} from '../../channel-types.js';
import { resolveReplyToTriggerMode, shouldSendAsReply } from '../../channel-types.js';
import type { Result } from '../../../core/types/result.js';
import { ok, err } from '../../../core/types/result.js';
import { ChannelError } from '../../../core/errors/error-types.js';
import type {
  TelegramConfig,
  TelegramUpdate,
  TelegramUser,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramMessageReactionUpdated,
  TelegramSendResult,
  TelegramBooleanResult,
  TelegramUpdatesResult,
  TelegramFileResult,
} from './telegram-types.js';
import {
  isTelegramGroupChatId,
  parseTelegramThreadId,
  telegramThreadIdForMessage,
} from './telegram-threads.js';
import {
  TELEGRAM_REACTION_EMOJI,
  addedReactionEmoji,
  normalizeTelegramReactionEmoji,
} from './telegram-reactions.js';
import { markdownToTelegram } from './telegram-format.js';
import type { InboundAttachment } from '../../channel-types.js';
import type { ImageSelectionSettings } from '../../../images/image-selection.js';
import {
  DEFAULT_TELEGRAM_IMAGE_SETTINGS,
  fetchTelegramMedia,
  planHasImageSlots,
  planTelegramMedia,
  type OpenedTelegramFile,
} from './telegram-media.js';
import {
  TELEGRAM_OUTBOUND_ATTACHMENTS,
  sendTelegramAttachment,
} from './telegram-outbound-media.js';
import type { AttachmentDeliveryReceipt, OutboundAttachmentSupport } from '../../channel-types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_POLLING_TIMEOUT_SEC = 30;
/** Initial backoff after a poll error, in milliseconds. */
const INITIAL_BACKOFF_MS = 1_000;
/** Maximum backoff after repeated poll errors, in milliseconds. */
const MAX_BACKOFF_MS = 60_000;
/** `/chatid` or `/chatid@botname`, alone in the message. */
const CHAT_ID_COMMAND = /^\/chatid(?:@([A-Za-z0-9_]+))?\s*$/i;
/** Upper bound on the group chats remembered for the once-per-chat warning. */
const MAX_WARNED_GROUP_CHATS = 1_000;
/** Timeout for the getMe identity resolution call, in milliseconds. */
const GET_ME_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Connector options
// ---------------------------------------------------------------------------

/**
 * Optional connector dependencies injected by the channel factory.
 * Kept optional so existing constructions keep working until the factory
 * wires the operator's `images` settings through.
 */
export interface TelegramConnectorOptions {
  /**
   * Image ingestion limits (`images.maxInputBytes` / `images.maxPerMessage`).
   * Partial: missing values fall back to the config-schema defaults mirrored
   * in `DEFAULT_TELEGRAM_IMAGE_SETTINGS`.
   */
  imageSettings?: Partial<ImageSelectionSettings>;
}

// ---------------------------------------------------------------------------
// TelegramConnector
// ---------------------------------------------------------------------------

/**
 * Channel connector for Telegram via Bot API long polling.
 *
 * Usage:
 * 1. Construct with a TelegramConfig and a channel name.
 * 2. Call `onMessage()` to register an inbound event handler.
 * 3. Call `start()` to begin polling.
 * 4. Call `stop()` to halt polling gracefully.
 */
export class TelegramConnector implements ChannelConnector {
  readonly type = 'telegram';
  readonly name: string;
  /** Photos via sendPhoto, other files via sendDocument (Bot API limits). */
  readonly outboundAttachments: OutboundAttachmentSupport = TELEGRAM_OUTBOUND_ATTACHMENTS;

  private _botUserId: string | undefined;
  private _botUsername: string | undefined;
  private siblingBotIds: Set<string> = new Set();

  private handler?: (event: InboundEvent) => void | Promise<void>;
  private running = false;
  /** Offset for getUpdates: last seen update_id + 1. */
  private offset = 0;
  private abortController?: AbortController;
  /** Promise tracking the active poll loop (used for clean shutdown). */
  private pollLoopPromise?: Promise<void>;

  private readonly imageSettings: ImageSelectionSettings;
  /**
   * Group chats already warned about while `allowGroupChats` is off. The drop
   * itself is routine, but a group that is silently ignored looks exactly
   * like Telegram not delivering, so each chat is reported once per process.
   */
  private readonly warnedGroupChats = new Set<string>();
  /** Threads whose typing indicator Telegram already refused once. */
  private readonly warnedTypingThreads = new Set<string>();

  constructor(
    private readonly config: TelegramConfig,
    private readonly channelName: string,
    private readonly logger: pino.Logger,
    options?: TelegramConnectorOptions,
  ) {
    this.name = channelName;
    this.imageSettings = {
      ...DEFAULT_TELEGRAM_IMAGE_SETTINGS,
      ...(options?.imageSettings ?? {}),
    };
  }

  /** The bot's own Telegram user ID, resolved during start() via getMe. */
  get botUserId(): string | undefined {
    return this._botUserId;
  }

  /**
   * Register sibling bot user IDs to filter from inbound messages.
   * Called by channel-setup after all connectors have started.
   */
  setSiblingBotIds(ids: Set<string>): void {
    this.siblingBotIds = new Set(ids);
  }

  // ---------------------------------------------------------------------------
  // ChannelConnector lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Start long polling. Idempotent — no-op if already running.
   * Resolves the bot's own user ID via getMe before entering the poll loop.
   */
  async start(): Promise<void> {
    if (this.running) {
      this.logger.debug({ channelName: this.name }, 'telegram connector already running');
      return;
    }
    this.running = true;
    this._botUserId = undefined; // Clear stale value from previous start cycle.
    this.abortController = new AbortController();
    this.logger.info({ channelName: this.name }, 'telegram connector starting');

    if (
      this.config.allowGroupChats === true &&
      this.config.requireMention === false &&
      (this.config.allowedChatIds === undefined || this.config.allowedChatIds.length === 0)
    ) {
      this.logger.warn(
        { channelName: this.name },
        'telegram requireMention is false without allowedChatIds: the bot answers every message in every group it is added to',
      );
    }

    // Resolve bot identity so we can filter our own messages.
    try {
      const response = await fetch(this.apiUrl('getMe'), {
        signal: AbortSignal.any([
          this.abortController.signal,
          AbortSignal.timeout(GET_ME_TIMEOUT_MS),
        ]),
      });
      const data = (await response.json()) as { ok: boolean; result?: TelegramUser };
      if (data.ok && data.result) {
        this._botUserId = String(data.result.id);
        this._botUsername = data.result.username;
        this.logger.info(
          { channelName: this.name, botUserId: this._botUserId, botUsername: this._botUsername },
          'telegram bot identity resolved',
        );
      } else {
        this.logger.warn(
          { channelName: this.name },
          'telegram getMe returned ok=false, bot identity unknown',
        );
      }
    } catch (getMeErr) {
      this.logger.warn(
        { channelName: this.name, err: getMeErr },
        'telegram getMe failed, bot identity unknown',
      );
    }

    // Launch the poll loop in the background; store the promise for stop().
    this.pollLoopPromise = this.pollLoop();
  }

  /**
   * Stop polling gracefully. Idempotent — no-op if already stopped.
   * Waits for the current in-flight getUpdates request to be aborted before
   * returning.
   */
  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.logger.info({ channelName: this.name }, 'telegram connector stopping');
    // Abort any pending fetch so the poll loop unblocks immediately.
    this.abortController?.abort();
    // Wait for the loop to exit cleanly.
    await this.pollLoopPromise;
    this.pollLoopPromise = undefined;
    this.logger.info({ channelName: this.name }, 'telegram connector stopped');
  }

  /**
   * Register the inbound message handler.
   * A second call replaces the previous handler.
   */
  onMessage(handler: (event: InboundEvent) => void | Promise<void>): void {
    this.handler = handler;
  }

  // ---------------------------------------------------------------------------
  // Outbound
  // ---------------------------------------------------------------------------

  /**
   * Send an AgentOutput to a Telegram chat.
   *
   * A topic thread (`<chat_id>:<topic_id>`) is delivered into its topic. A
   * reply target becomes a native reply (`reply_parameters`) when the agent
   * asked for it explicitly, or when it is the implicit trigger message and
   * `replyToTrigger` allows it for this chat.
   *
   * @param externalThreadId - Telegram chat_id, or `<chat_id>:<topic_id>`.
   * @param output            - Agent output to deliver.
   * @returns The sent message's `message_id` as the receipt.
   */
  async send(
    externalThreadId: string,
    output: AgentOutput,
  ): Promise<Result<SendReceipt | void, ChannelError>> {
    const { chatId, topicId } = parseTelegramThreadId(externalThreadId);
    const replyMessageId = this.replyMessageId(output, chatId, externalThreadId);
    const attachments = output.attachments ?? [];
    if (attachments.length === 0) {
      return this.sendText(output.body, chatId, topicId, replyMessageId);
    }

    // Text first (carrying the native reply), then one message per
    // attachment. A failed text fails the whole send before any upload; a
    // failed attachment is reported in the receipt and the rest still go.
    let receiptId: string | undefined;
    let pendingReply = replyMessageId;
    if (output.body.trim() !== '') {
      const text = await this.sendText(output.body, chatId, topicId, pendingReply);
      if (text.isErr()) return text;
      receiptId = text.value?.externalMessageId;
      pendingReply = undefined;
    }

    const delivered: AttachmentDeliveryReceipt[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const sent = await sendTelegramAttachment((m) => this.apiUrl(m), attachment, {
        chatId,
        ...(topicId !== undefined ? { topicId } : {}),
        ...(pendingReply !== undefined ? { replyToMessageId: pendingReply } : {}),
      });
      if (sent.isErr()) {
        this.logger.warn(
          { channelName: this.name, index, mimeType: attachment.mimeType, size: attachment.size, err: sent.error.message },
          'telegram: attachment send failed',
        );
        delivered.push({ index, status: 'failed', error: sent.error.message });
        continue;
      }
      pendingReply = undefined;
      receiptId ??= sent.value;
      delivered.push({
        index,
        status: 'sent',
        ...(sent.value !== undefined ? { externalMessageId: sent.value } : {}),
      });
    }
    return ok({
      ...(receiptId !== undefined ? { externalMessageId: receiptId } : {}),
      attachments: delivered,
    });
  }

  /** Sends one text message (MarkdownV2) and returns its receipt. */
  private async sendText(
    body: string,
    chatId: string,
    topicId: number | undefined,
    replyMessageId: number | undefined,
  ): Promise<Result<SendReceipt | undefined, ChannelError>> {
    const text = this.format(body);
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: 'MarkdownV2',
    };
    if (topicId !== undefined) {
      payload.message_thread_id = topicId;
    }
    if (replyMessageId !== undefined) {
      // allow_sending_without_reply: the answer must still arrive when the
      // message it replies to was deleted in the meantime.
      payload.reply_parameters = {
        message_id: replyMessageId,
        allow_sending_without_reply: true,
      };
    }

    const url = this.apiUrl('sendMessage');
    const requestBody = JSON.stringify(payload);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });
    } catch (fetchErr) {
      const cause = fetchErr instanceof Error ? fetchErr : undefined;
      return err(
        new ChannelError(`Telegram sendMessage network error: ${String(fetchErr)}`, cause),
      );
    }

    let data: TelegramSendResult;
    try {
      data = (await response.json()) as TelegramSendResult;
    } catch {
      return err(
        new ChannelError(
          `Telegram sendMessage: could not parse response (HTTP ${response.status})`,
        ),
      );
    }

    if (!data.ok) {
      const description = data.description ?? 'unknown error';
      const code = data.error_code ?? response.status;
      return err(new ChannelError(`Telegram sendMessage failed (${code}): ${description}`));
    }

    const sentMessageId = data.result?.message_id;
    return typeof sentMessageId === 'number'
      ? ok({ externalMessageId: String(sentMessageId) })
      : ok(undefined);
  }

  /**
   * The `message_id` to reply to for this output, or undefined for a plain
   * send. Telegram message IDs are positive integers; anything else (an ID
   * from another channel, a hallucinated value) degrades to a plain send
   * rather than failing the delivery.
   */
  private replyMessageId(
    output: AgentOutput,
    chatId: string,
    externalThreadId: string,
  ): number | undefined {
    const mode = resolveReplyToTriggerMode(
      this.config.chats?.[externalThreadId]?.replyToTrigger ??
        this.config.chats?.[chatId]?.replyToTrigger ??
        this.config.replyToTrigger,
    );
    if (!shouldSendAsReply(output.replyTo, mode, isTelegramGroupChatId(chatId))) {
      return undefined;
    }
    return parseTelegramMessageId(output.replyTo.externalMessageId);
  }

  /**
   * Set or clear the bot's reaction on a message (`setMessageReaction`).
   *
   * Bots can only use Telegram's standard reaction set; an emoji outside it
   * is refused here with the allowed alternatives, so the agent can pick one
   * instead of receiving an opaque `REACTION_INVALID`.
   *
   * @param externalThreadId - Telegram chat_id, or `<chat_id>:<topic_id>`.
   * @param target           - The message to react to.
   * @param emoji            - A single emoji, or '' to clear the reaction.
   */
  async react(
    externalThreadId: string,
    target: MessageTarget,
    emoji: string,
  ): Promise<Result<void, ChannelError>> {
    const { chatId } = parseTelegramThreadId(externalThreadId);
    const messageId = parseTelegramMessageId(target.externalMessageId);
    if (messageId === undefined) {
      return err(
        new ChannelError(
          `Telegram setMessageReaction: "${target.externalMessageId}" is not a Telegram message id`,
        ),
      );
    }

    let reaction: Array<{ type: 'emoji'; emoji: string }> = [];
    if (emoji !== '') {
      const normalized = normalizeTelegramReactionEmoji(emoji);
      if (normalized === null) {
        return err(
          new ChannelError(
            `Telegram does not allow "${emoji}" as a reaction. Use one of: ${TELEGRAM_REACTION_EMOJI.join(' ')}`,
          ),
        );
      }
      reaction = [{ type: 'emoji', emoji: normalized }];
    }

    let response: Response;
    try {
      response = await fetch(this.apiUrl('setMessageReaction'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId, reaction }),
      });
    } catch (fetchErr) {
      const cause = fetchErr instanceof Error ? fetchErr : undefined;
      return err(
        new ChannelError(`Telegram setMessageReaction network error: ${String(fetchErr)}`, cause),
      );
    }

    let data: TelegramBooleanResult;
    try {
      data = (await response.json()) as TelegramBooleanResult;
    } catch {
      return err(
        new ChannelError(
          `Telegram setMessageReaction: could not parse response (HTTP ${response.status})`,
        ),
      );
    }
    if (!data.ok) {
      const description = data.description ?? 'unknown error';
      const code = data.error_code ?? response.status;
      return err(new ChannelError(`Telegram setMessageReaction failed (${code}): ${description}`));
    }
    return ok(undefined);
  }

  /**
   * Send a "typing" chat action to Telegram.
   * The indicator auto-expires after ~5 seconds on the client side.
   */
  async sendTyping(externalThreadId: string): Promise<void> {
    const { chatId, topicId } = parseTelegramThreadId(externalThreadId);
    try {
      const response = await fetch(this.apiUrl('sendChatAction'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          action: 'typing',
          ...(topicId !== undefined ? { message_thread_id: topicId } : {}),
        }),
      });
      // The indicator is best effort, but a refusal must not be invisible: a
      // rejected action looks to the user exactly like a bot that is not
      // working. Report it once per thread; repeats stay at debug.
      const data = (await response.json()) as TelegramBooleanResult;
      if (data.ok !== true) {
        const details = {
          channelName: this.name,
          chatId,
          ...(topicId !== undefined ? { topicId } : {}),
          errorCode: data.error_code ?? response.status,
          description: data.description ?? 'unknown error',
        };
        if (
          !this.warnedTypingThreads.has(externalThreadId) &&
          this.warnedTypingThreads.size < MAX_WARNED_GROUP_CHATS
        ) {
          this.warnedTypingThreads.add(externalThreadId);
          this.logger.warn(
            details,
            'telegram refused the typing indicator (reported once per thread)',
          );
        } else {
          this.logger.debug(details, 'telegram refused the typing indicator');
        }
      }
    } catch {
      // Non-critical — network or parse failures are swallowed.
    }
  }

  /**
   * Convert a Markdown string to Telegram MarkdownV2 format.
   */
  format(markdown: string): string {
    return markdownToTelegram(markdown);
  }

  // ---------------------------------------------------------------------------
  // Polling loop
  // ---------------------------------------------------------------------------

  /**
   * Long-poll loop. Runs until `running` is set to false.
   * Applies exponential backoff on errors with a maximum cap.
   */
  private async pollLoop(): Promise<void> {
    let backoffMs = INITIAL_BACKOFF_MS;

    while (this.running) {
      try {
        const updates = await this.getUpdates();
        // Reset backoff after a successful request.
        backoffMs = INITIAL_BACKOFF_MS;

        for (const update of updates) {
          // Always advance offset regardless of whether we handle the update,
          // to avoid re-processing updates that fail validation.
          this.offset = update.update_id + 1;
          await this.handleUpdate(update);
        }
      } catch (err) {
        if (!this.running) {
          // Aborted by stop() — exit the loop cleanly.
          break;
        }

        this.logger.warn(
          { channelName: this.name, err, backoffMs },
          'telegram poll error, backing off',
        );

        await this.sleep(backoffMs);
        // Exponential backoff capped at MAX_BACKOFF_MS.
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  }

  /**
   * Fetch the next batch of updates from the Telegram Bot API.
   * Uses AbortController so that stop() can cancel an in-flight request.
   */
  private async getUpdates(): Promise<TelegramUpdate[]> {
    const timeoutSec = this.config.pollingTimeoutSec ?? DEFAULT_POLLING_TIMEOUT_SEC;
    const url = this.apiUrl('getUpdates');
    const params = new URLSearchParams({
      offset: String(this.offset),
      timeout: String(timeoutSec),
      // Always explicit: Telegram remembers the previous list when the
      // parameter is omitted, and `message_reaction` is never delivered
      // unless it is named. Only these update types are handled anyway.
      allowed_updates: JSON.stringify(
        this.inboundReactionsEnabled() ? ['message', 'message_reaction'] : ['message'],
      ),
    });

    this.abortController = new AbortController();

    const response = await fetch(`${url}?${params}`, {
      signal: this.abortController.signal,
    });

    const data = (await response.json()) as TelegramUpdatesResult;

    if (!data.ok) {
      throw new ChannelError(
        `Telegram getUpdates failed (${data.error_code ?? response.status}): ${data.description ?? 'unknown error'}`,
      );
    }

    return data.result ?? [];
  }

  // ---------------------------------------------------------------------------
  // Update handling
  // ---------------------------------------------------------------------------

  /**
   * Normalise a TelegramUpdate into an InboundEvent and invoke the handler.
   *
   * Text messages and photo/document messages (with or without a caption)
   * are candidates; captions and caption_entities feed the SAME mention and
   * trigger rules as text. Every sender/chat/bot/group/trigger check runs
   * BEFORE any separate media request: a message denied here never triggers
   * a getFile or file download. Media handling produces at most one photo
   * Image candidate per message (album members are separate updates); see
   * `telegram-media.ts` for the selection/download contract.
   */
  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    // One line per delivered update, before any filter, so "Telegram never
    // sent it" and "the connector dropped it" can be told apart. Identifiers
    // only — never message text.
    const updateChat = update.message?.chat ?? update.message_reaction?.chat;
    this.logger.debug(
      {
        channelName: this.name,
        updateId: update.update_id,
        kind:
          update.message_reaction !== undefined
            ? 'message_reaction'
            : update.message !== undefined
              ? 'message'
              : 'other',
        ...(updateChat !== undefined
          ? { chatId: String(updateChat.id), chatType: updateChat.type }
          : {}),
        ...(update.message?.is_topic_message === true
          ? { topicId: update.message.message_thread_id }
          : {}),
      },
      'telegram update received',
    );

    if (update.message_reaction !== undefined) {
      await this.handleReactionUpdate(update, update.message_reaction);
      return;
    }

    const message = update.message;
    if (message === undefined) {
      this.logger.debug(
        { channelName: this.name, updateId: update.update_id },
        'telegram update has no message, skipping',
      );
      return;
    }

    // The /chatid setup command is answered by the connector itself and never
    // reaches the agent. It runs before the group gates on purpose: its job
    // is to reveal the IDs needed to configure a chat that is not allowed yet.
    if (await this.handleChatIdCommand(message)) {
      return;
    }

    // Effective text source: message.text, or the caption of a media message.
    const text = typeof message.text === 'string' ? message.text : undefined;
    const caption = typeof message.caption === 'string' ? message.caption : undefined;
    const sourceText = text ?? caption;
    const entities = text !== undefined ? message.entities : message.caption_entities;

    // Media planning is PURE (no requests): it decides whether the update has
    // slot-consuming image media (selected OR closed-rejected) via the shared
    // port. Media excluded WITHOUT a slot (stickers, documents with an absent
    // or non-image declared MIME) does NOT admit an empty message: an
    // uncaptioned PDF-only update stays dropped, matching the pre-media
    // behavior. Captioned messages are always retained.
    const mediaPlan = planTelegramMedia(message, this.imageSettings);
    const hasImageSlots = planHasImageSlots(mediaPlan);

    if (sourceText === undefined && !hasImageSlots) {
      this.logger.debug(
        { channelName: this.name, updateId: update.update_id },
        'telegram update has no text, caption, or image media, skipping',
      );
      return;
    }

    const chatId = String(message.chat.id);
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';

    // Drop group messages unless explicitly enabled.
    if (isGroup && !this.config.allowGroupChats) {
      if (
        !this.warnedGroupChats.has(chatId) &&
        this.warnedGroupChats.size < MAX_WARNED_GROUP_CHATS
      ) {
        this.warnedGroupChats.add(chatId);
        this.logger.warn(
          { channelName: this.name, chatId, chatType: message.chat.type },
          'telegram group chat is ignored because allowGroupChats is not enabled; set allowGroupChats: true on this channel to answer in groups (reported once per chat)',
        );
      } else {
        this.logger.debug(
          { channelName: this.name, chatId, chatType: message.chat.type },
          'telegram group message received but allowGroupChats is not enabled, dropping',
        );
      }
      return;
    }

    // Enforce allowedChatIds restriction if configured.
    if (
      this.config.allowedChatIds &&
      this.config.allowedChatIds.length > 0 &&
      !this.config.allowedChatIds.includes(chatId)
    ) {
      this.logger.warn(
        { channelName: this.name, chatId },
        'telegram message from disallowed chat, dropping',
      );
      return;
    }

    // Drop messages from bots to prevent feedback loops.
    if (message.from?.is_bot) {
      this.logger.debug(
        { channelName: this.name, fromId: message.from.id },
        'telegram message from bot, dropping',
      );
      return;
    }

    // Drop messages from sibling bot user IDs.
    const fromId = message.from ? String(message.from.id) : undefined;
    if (fromId && this.siblingBotIds.has(fromId)) {
      this.logger.debug(
        { channelName: this.name, fromId },
        'telegram message from sibling bot, dropping',
      );
      return;
    }

    // hasImageSlots (above) also enforces: a media message whose media is
    // entirely EXCLUDED (sticker, non-image document) must not rescue an
    // otherwise-empty stripped caption; it then behaves exactly like the old
    // text-only flow.
    // Apply mention/trigger filter and resolve final message text.
    let content = sourceText ?? '';
    const replyTo = this.extractReplyContext(message);

    if (isGroup) {
      // In groups the bot only responds when @mentioned by username, when a
      // triggerWord matches, or when the message is a native reply to one of
      // the bot's own messages (continuing that exchange needs no mention).
      // Strip the matched prefix before forwarding.
      let result = this.extractGroupContent(sourceText ?? '', entities ?? []);
      if (result === null && replyTo?.fromSelf === true) {
        result = sourceText ?? '';
      }
      // requireMention: false — every message in an allowed group addresses
      // the bot, except one that is explicitly addressed to a different bot.
      // A mention or trigger word that IS present was still stripped above.
      if (result === null && !this.requiresMention(chatId, telegramThreadIdForMessage(message))) {
        if (this.isAddressedToAnotherBot(message, sourceText ?? '', entities ?? [])) {
          this.logger.debug(
            { channelName: this.name, chatId },
            'telegram group message is addressed to another bot, dropping',
          );
          return;
        }
        result = sourceText ?? '';
      }
      if (result === null) {
        this.logger.debug(
          { channelName: this.name, chatId },
          'telegram group message has no @mention, trigger word, or reply to the bot, dropping',
        );
        return;
      }
      if (result === '' && !hasImageSlots) {
        // Mention/trigger-only text message with no image: nothing to run on.
        return;
      }
      content = result;
    } else {
      // In DMs, apply triggerWords filter if configured. A media message with
      // no caption cannot match a trigger word and is dropped BEFORE any
      // media download; without triggerWords, media-only messages pass.
      const triggerWords = this.config.triggerWords;
      if (triggerWords && triggerWords.length > 0) {
        const lower = (sourceText ?? '').toLowerCase();
        const matched = triggerWords.find((tw) => lower.startsWith(tw.toLowerCase()));
        if (!matched) {
          this.logger.debug(
            { channelName: this.name, chatId },
            'telegram DM message has no trigger word, dropping',
          );
          return;
        }
        content = (sourceText ?? '').slice(matched.length).trimStart();
        if (!content && !hasImageSlots) return;
      }
    }

    if (!this.handler) {
      this.logger.warn(
        { channelName: this.name },
        'telegram connector received message but no handler is registered',
      );
      return;
    }

    // Separate media downloads happen ONLY here, after every authorization
    // and trigger check above. Denied messages never reach this call.
    let attachments: InboundAttachment[] | undefined;
    if (hasImageSlots) {
      const fetched = await fetchTelegramMedia(mediaPlan, {
        openFile: (fileId, signal) => this.openTelegramFile(fileId, signal),
      });
      if (fetched.length > 0) {
        attachments = fetched;
      }
    }

    const senderId = message.from ? String(message.from.id) : chatId;

    const event: InboundEvent = {
      channelType: this.type,
      channelName: this.name,
      // A message inside a topic belongs to that topic's own thread.
      externalThreadId: telegramThreadIdForMessage(message),
      senderId,
      idempotencyKey: String(update.update_id),
      content,
      externalMessageId: String(message.message_id),
      ...(replyTo !== undefined ? { replyTo } : {}),
      timestamp: message.date * 1000, // Telegram sends seconds; we want ms
      raw: update,
      ...(attachments !== undefined ? { attachments } : {}),
    };

    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, err: handlerErr },
        'telegram connector handler threw an error',
      );
    }
  }

  /**
   * Whether a message this bot was not addressed in is explicitly addressed
   * to a different bot: it @mentions one, sends it a command
   * (`/cmd@other_bot`), or natively replies to one of its messages.
   *
   * Only consulted where `requireMention` is false, so that a bot answering
   * every message in a chat still stays out of an exchange aimed at another
   * bot in the same group. An @mention counts as a bot when the username ends
   * in "bot", which Telegram requires of every bot username; a mention of a
   * person does not silence the bot. Without knowing its own username the bot
   * cannot tell its own mention from another's, so it then never abstains.
   */
  private isAddressedToAnotherBot(
    message: TelegramMessage,
    text: string,
    entities: readonly TelegramMessageEntity[],
  ): boolean {
    const ownUsername = this._botUsername?.toLowerCase();
    if (ownUsername === undefined) {
      return false;
    }

    const replied = message.reply_to_message;
    if (
      replied?.from?.is_bot === true &&
      String(replied.from.id) !== this._botUserId &&
      !isTopicRootReply(message)
    ) {
      return true;
    }

    for (const entity of entities) {
      const value = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
      if (entity.type === 'mention') {
        const username = value.slice(1);
        if (username !== ownUsername && username.endsWith('bot')) return true;
      } else if (entity.type === 'text_mention') {
        if (entity.user?.is_bot === true && String(entity.user.id) !== this._botUserId) return true;
      } else if (entity.type === 'bot_command') {
        const at = value.indexOf('@');
        if (at !== -1 && value.slice(at + 1) !== ownUsername) return true;
      }
    }
    return false;
  }

  /**
   * The message this one natively replies to, or undefined.
   *
   * Inside a topic, a message that replies to nothing still carries
   * `reply_to_message` pointing at the topic's creation service message; that
   * is topic membership, not a reply, and is skipped. The quoted text is the
   * part the sender selected (`quote`) when there is one, otherwise the
   * replied-to message's text or caption.
   */
  private extractReplyContext(message: TelegramMessage): InboundReplyContext | undefined {
    const replied = message.reply_to_message;
    if (replied === undefined) {
      return undefined;
    }
    if (isTopicRootReply(message)) {
      return undefined;
    }
    const quoted =
      typeof message.quote?.text === 'string' && message.quote.text !== ''
        ? message.quote.text
        : (replied.text ?? replied.caption);
    const repliedFromId = replied.from ? String(replied.from.id) : undefined;
    return {
      externalMessageId: String(replied.message_id),
      ...(repliedFromId !== undefined ? { senderId: repliedFromId } : {}),
      fromSelf: repliedFromId !== undefined && repliedFromId === this._botUserId,
      ...(typeof quoted === 'string' && quoted !== '' ? { text: quoted } : {}),
    };
  }

  /**
   * Whether a group message must address the bot. The most specific setting
   * wins: the topic (`chats['<chat_id>:<topic_id>']`), then the chat
   * (`chats['<chat_id>']`), then the connector-wide one; the default is true.
   */
  private requiresMention(chatId: string, externalThreadId: string): boolean {
    return (
      (this.config.chats?.[externalThreadId]?.requireMention ??
        this.config.chats?.[chatId]?.requireMention ??
        this.config.requireMention) !== false
    );
  }

  /**
   * Answers the `/chatid` setup command with the chat's ID, the topic ID when
   * the command was sent inside a topic, and the Talon thread key built from
   * them — the values `allowedChatIds`, `chats` and a per-topic binding need.
   *
   * Authorization: when `allowedChatIds` is set, the SENDER must be listed in
   * it (a private chat's ID is the user's own ID, so the owner who can
   * already talk to the bot directly is recognised in any group), or the chat
   * itself must be. Without `allowedChatIds` the bot is open and anyone may
   * ask. A command addressed to another bot (`/chatid@other`) is ignored.
   *
   * @returns true when the message was the command and was consumed —
   *          including when the sender was not authorized, so an
   *          unauthorized `/chatid` is never forwarded to the agent.
   */
  private async handleChatIdCommand(message: TelegramMessage): Promise<boolean> {
    const match = CHAT_ID_COMMAND.exec(message.text ?? '');
    if (match === null) {
      return false;
    }
    const addressedTo = match[1];
    if (
      addressedTo !== undefined &&
      addressedTo.toLowerCase() !== this._botUsername?.toLowerCase()
    ) {
      return false;
    }
    if (message.from?.is_bot === true) {
      return true;
    }

    const chatId = String(message.chat.id);
    const senderId = message.from ? String(message.from.id) : undefined;
    const allowed = this.config.allowedChatIds;
    const authorized =
      allowed === undefined ||
      allowed.length === 0 ||
      allowed.includes(chatId) ||
      (senderId !== undefined && allowed.includes(senderId));
    if (!authorized) {
      this.logger.warn(
        { channelName: this.name, chatId, senderId },
        'telegram /chatid from a sender not in allowedChatIds, ignoring',
      );
      return true;
    }

    const topicId =
      message.is_topic_message === true && typeof message.message_thread_id === 'number'
        ? message.message_thread_id
        : undefined;
    const lines = [`Chat ID: ${chatId}`];
    if (topicId !== undefined) {
      lines.push(`Topic ID: ${topicId}`);
    }
    lines.push(`Talon thread: ${telegramThreadIdForMessage(message)}`);

    try {
      // Plain text on purpose: no parse_mode, so nothing needs escaping.
      await fetch(this.apiUrl('sendMessage'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: lines.join('\n'),
          ...(topicId !== undefined ? { message_thread_id: topicId } : {}),
        }),
      });
    } catch (sendErr) {
      this.logger.warn(
        { channelName: this.name, chatId, err: sendErr },
        'telegram /chatid reply could not be sent',
      );
    }
    this.logger.info(
      { channelName: this.name, chatId, ...(topicId !== undefined ? { topicId } : {}) },
      'telegram /chatid answered',
    );
    return true;
  }

  /** Whether user reactions are forwarded (`inboundReactions`, default true). */
  private inboundReactionsEnabled(): boolean {
    return this.config.inboundReactions !== false;
  }

  /**
   * Normalise a `message_reaction` update into a reaction InboundEvent.
   *
   * The same chat-level gates as messages apply (group opt-in, allowed
   * chats, bots and sibling bots). Only newly ADDED standard emoji are
   * forwarded; a removal, or a custom/paid reaction with no portable emoji,
   * produces nothing. The event names the chat only — the update does not
   * say which topic the message is in — and the pipeline resolves the exact
   * thread from the reacted-to message, dropping reactions on messages the
   * bot did not send.
   */
  private async handleReactionUpdate(
    update: TelegramUpdate,
    reaction: TelegramMessageReactionUpdated,
  ): Promise<void> {
    if (!this.inboundReactionsEnabled()) {
      return;
    }

    const chatId = String(reaction.chat.id);
    const isGroup = reaction.chat.type === 'group' || reaction.chat.type === 'supergroup';
    if (isGroup && !this.config.allowGroupChats) {
      return;
    }
    if (
      this.config.allowedChatIds &&
      this.config.allowedChatIds.length > 0 &&
      !this.config.allowedChatIds.includes(chatId)
    ) {
      this.logger.warn(
        { channelName: this.name, chatId },
        'telegram reaction from disallowed chat, dropping',
      );
      return;
    }
    if (reaction.user?.is_bot) {
      return;
    }
    const fromId = reaction.user ? String(reaction.user.id) : undefined;
    if (fromId && this.siblingBotIds.has(fromId)) {
      return;
    }

    const added = addedReactionEmoji(reaction.old_reaction, reaction.new_reaction);
    if (added.length === 0) {
      this.logger.debug(
        { channelName: this.name, chatId, updateId: update.update_id },
        'telegram reaction update adds no standard emoji, skipping',
      );
      return;
    }

    if (!this.handler) {
      this.logger.warn(
        { channelName: this.name },
        'telegram connector received reaction but no handler is registered',
      );
      return;
    }

    const event: InboundEvent = {
      channelType: this.type,
      channelName: this.name,
      externalThreadId: chatId,
      senderId: fromId ?? (reaction.actor_chat ? String(reaction.actor_chat.id) : chatId),
      idempotencyKey: String(update.update_id),
      content: '',
      reaction: { targetMessageId: String(reaction.message_id), emoji: added.join(' ') },
      timestamp: reaction.date * 1000,
      raw: update,
    };

    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, err: handlerErr },
        'telegram connector handler threw an error',
      );
    }
  }

  /**
   * For group messages: check if the text/caption contains the bot's @mention
   * (detected via Telegram entities for precision), starts with a command
   * addressed to this bot (`/cmd@own_bot`), or starts with a configured
   * trigger word.
   *
   * Returns the stripped content on a match — possibly the empty string when
   * the mention/trigger WAS the whole caption (an image-bearing message may
   * still proceed) — or null when neither condition matched.
   */
  private extractGroupContent(
    text: string,
    entities: readonly TelegramMessageEntity[],
  ): string | null {
    const botUsername = this._botUsername;

    // Use Telegram entities for exact @mention detection — avoids false
    // positives like "@talon" matching "@talon2".
    if (botUsername && entities.length > 0) {
      for (const entity of entities) {
        if (entity.type === 'mention') {
          const mentionText = text.slice(entity.offset, entity.offset + entity.length);
          if (mentionText.toLowerCase() === `@${botUsername.toLowerCase()}`) {
            // Strip the specific mention by position, then clean up surrounding whitespace.
            const stripped = (
              text.slice(0, entity.offset) + text.slice(entity.offset + entity.length)
            ).trim();
            return stripped;
          }
        }
      }
    }

    // A command addressed to this bot (`/approve@my_bot CODE`, `/stop@my_bot`)
    // starts the message and counts as addressing the bot. The text is kept
    // whole: the pipeline's command handlers parse the `@name` themselves. A
    // command for another bot, or one without `@`, does not match here.
    const first = entities[0];
    if (botUsername && first?.type === 'bot_command' && first.offset === 0) {
      const command = text.slice(first.offset, first.offset + first.length).toLowerCase();
      const at = command.indexOf('@');
      if (at !== -1 && command.slice(at + 1) === botUsername.toLowerCase()) {
        return text.trim();
      }
    }

    // Fall back to triggerWords prefix match.
    const triggerWords = this.config.triggerWords;
    if (triggerWords && triggerWords.length > 0) {
      const lower = text.toLowerCase();
      const matched = triggerWords.find((tw) => lower.startsWith(tw.toLowerCase()));
      if (matched) {
        return text.slice(matched.length).trimStart();
      }
    }

    return null;
  }

  /**
   * Public wrapper around handleUpdate for testing purposes.
   * Accepts an unknown payload and casts it to TelegramUpdate.
   */
  async handleUpdatePublic(update: unknown): Promise<void> {
    await this.handleUpdate(update as TelegramUpdate);
  }

  // ---------------------------------------------------------------------------
  // Internal utilities
  // ---------------------------------------------------------------------------

  /**
   * Build a Telegram Bot API URL for the given method.
   */
  private apiUrl(method: string): string {
    return `https://api.telegram.org/bot${this.config.botToken}/${method}`;
  }

  /**
   * Resolve a `file_id` via getFile (inventory E2 envelope) and open the raw
   * byte download at the returned `file_path`.
   *
   * The token lives only inside these URLs: every thrown error is FIXED text
   * with no URL, no `file_path`, and no cause object, so nothing token-bearing
   * can reach the transport's closed errors, durable results, or logs.
   */
  private async openTelegramFile(fileId: string, signal: AbortSignal): Promise<OpenedTelegramFile> {
    const params = new URLSearchParams({ file_id: fileId });
    const lookupResponse = await fetch(`${this.apiUrl('getFile')}?${params.toString()}`, {
      signal,
    });
    let lookup: TelegramFileResult;
    try {
      lookup = (await lookupResponse.json()) as TelegramFileResult;
    } catch {
      throw new Error('telegram getFile response could not be parsed');
    }
    const filePath = lookup.ok === true ? lookup.result?.file_path : undefined;
    if (typeof filePath !== 'string' || filePath.length === 0) {
      // Fixed text: the API `description` is server-controlled text and is
      // deliberately not echoed.
      throw new Error('telegram getFile returned no downloadable file path');
    }

    const downloadResponse = await fetch(
      `https://api.telegram.org/file/bot${this.config.botToken}/${filePath}`,
      { signal },
    );
    if (!downloadResponse.ok || downloadResponse.body === null) {
      throw new Error('telegram file download could not be opened');
    }
    // The global fetch body and the `node:stream/web` ReadableStream the
    // transport accepts are two structurally identical declarations of the
    // same runtime class; the transport performs the same cast at its own
    // boundary (see image-transport.ts `WebReadableInput`).
    return {
      stream: downloadResponse.body as unknown as OpenedTelegramFile['stream'],
      filePath,
    };
  }

  /**
   * Resolve after `ms` milliseconds. Respects abort during shutdown.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * True when `reply_to_message` is only the topic's creation service message.
 * Inside a topic, a message that replies to nothing still points at it; that
 * is topic membership, not a reply.
 */
function isTopicRootReply(message: TelegramMessage): boolean {
  const replied = message.reply_to_message;
  if (replied === undefined) {
    return false;
  }
  return (
    replied.forum_topic_created !== undefined ||
    (message.is_topic_message === true && replied.message_id === message.message_thread_id)
  );
}

/** Parses a Telegram `message_id` (a positive integer) from its string form. */
function parseTelegramMessageId(value: string): number | undefined {
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
