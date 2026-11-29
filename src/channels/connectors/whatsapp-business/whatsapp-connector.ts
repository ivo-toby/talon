/**
 * WhatsApp channel connector.
 *
 * Implements the ChannelConnector interface using the WhatsApp Cloud API.
 * Translates between the canonical InboundEvent / AgentOutput types and
 * WhatsApp Cloud API payloads.
 *
 * Two inbound modes are supported:
 * - **Webhook server mode** (default when `appSecret` is configured): an
 *   embedded HTTP server receives and validates POST requests from the Meta
 *   Cloud API and routes them to `feedWebhook()` automatically.
 * - **External proxy mode** (when `appSecret` is absent): no server is
 *   started; the caller is expected to proxy inbound webhook payloads to
 *   `feedWebhook()` directly.
 *
 * Outbound messages are always sent via the WhatsApp Cloud API graph endpoint.
 */

import type pino from 'pino';
import type {
  ChannelConnector,
  InboundAttachment,
  InboundEvent,
  AgentOutput,
  MessageTarget,
  SendReceipt,
  AttachmentDeliveryReceipt,
  OutboundAttachment,
  OutboundAttachmentSupport,
} from '../../channel-types.js';
import {
  WHATSAPP_OUTBOUND_ATTACHMENTS,
  whatsappCaption,
  whatsappDocumentMime,
  whatsappMessageType,
} from './whatsapp-outbound-media.js';
import { resolveReplyToTriggerMode, shouldSendAsReply } from '../../channel-types.js';
import type { Result } from '../../../core/types/result.js';
import { ok, err } from '../../../core/types/result.js';
import { ChannelError } from '../../../core/errors/error-types.js';
import type {
  WhatsAppConfig,
  WhatsAppMediaEnvelope,
  WhatsAppWebhookPayload,
  WhatsAppSendResult,
} from './whatsapp-types.js';
import { markdownToWhatsApp } from './whatsapp-format.js';
import { WhatsAppWebhookServer } from './whatsapp-webhook-server.js';
import { KeyedSerialQueue } from '../../keyed-serial-queue.js';
import type { ImageSelectionSettings } from '../../../images/image-selection.js';
import type { MediaStream } from '../../../images/image-transport.js';
import {
  DEFAULT_WHATSAPP_IMAGE_SETTINGS,
  fetchWhatsAppMedia,
  planHasImageSlots,
  planWhatsAppMedia,
  whatsappMediaCaption,
  type OpenedWhatsAppMedia,
  type WhatsAppMediaMetadata,
} from './whatsapp-media.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_API_VERSION = 'v18.0';
const GRAPH_API_BASE = 'https://graph.facebook.com';

/**
 * Fixed-text failure messages for the two verified media steps.
 *
 * Both media URLs are request-bearing (a media URL is pre-signed) and an
 * error message can reach logs, so nothing here ever interpolates the access
 * token, a URL, a media ID, or a server-provided error body, and no error
 * carries a `cause`. The mapper collapses these to the closed vocabulary.
 */
const MEDIA_LOOKUP_FAILED = 'whatsapp media lookup failed';
const MEDIA_DOWNLOAD_FAILED = 'whatsapp media download failed';

// ---------------------------------------------------------------------------
// WhatsAppConnector
// ---------------------------------------------------------------------------

/**
 * Channel connector for WhatsApp via the Cloud API.
 *
 * Usage:
 * 1. Construct with a WhatsAppConfig and a channel name.
 * 2. Call `onMessage()` to register an inbound event handler.
 * 3. Call `start()` to mark the connector as active.
 * 4. Route incoming webhook payloads via `feedWebhook()`.
 * 5. Call `stop()` to mark the connector as inactive.
 */
export class WhatsAppConnector implements ChannelConnector {
  readonly type = 'whatsappBusiness';
  readonly name: string;
  /** Uploaded to /media first; JPEG/PNG ≤ 5 MB as images, else documents. */
  readonly outboundAttachments: OutboundAttachmentSupport = WHATSAPP_OUTBOUND_ATTACHMENTS;

  private handler?: (event: InboundEvent) => void | Promise<void>;
  /** Per-sender ordering: webhook requests are handled concurrently. */
  private readonly chatQueue = new KeyedSerialQueue();
  private running = false;
  private webhookServer: WhatsAppWebhookServer | null = null;

  /**
   * Image selection settings (the shared `images` config block): the
   * per-message slot cap and the per-image byte cap. The defaults mirror the
   * config-schema `images` defaults, so a connector constructed without them
   * still enforces bounds. There is deliberately no channel-specific byte cap.
   */
  private readonly imageSettings: ImageSelectionSettings;

  constructor(
    private readonly config: WhatsAppConfig,
    private readonly channelName: string,
    private readonly logger: pino.Logger,
    options?: { imageSettings?: Partial<ImageSelectionSettings> },
  ) {
    this.name = channelName;
    this.imageSettings = {
      ...DEFAULT_WHATSAPP_IMAGE_SETTINGS,
      ...(options?.imageSettings ?? {}),
    };
  }

  // ---------------------------------------------------------------------------
  // ChannelConnector lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Mark the connector as started and, if configured, start the inbound
   * webhook HTTP server.
   *
   * The webhook server is started when both `appSecret` and `webhookPort` (or
   * a default port) are present in the config. When `appSecret` is absent the
   * connector operates in send-only mode and no server is started.
   *
   * Idempotent — no-op if already running.
   */
  async start(): Promise<void> {
    if (this.running) {
      this.logger.debug({ channelName: this.name }, 'whatsapp-business connector already running');
      return;
    }

    if (this.config.appSecret) {
      const srv = new WhatsAppWebhookServer(
        {
          verifyToken: this.config.verifyToken,
          appSecret: this.config.appSecret,
          webhookPath: this.config.webhookPath,
        },
        this.logger,
      );
      srv.onPayload((payload) => this.feedWebhook(payload));
      const host = this.config.webhookHost ?? '0.0.0.0';
      const port = this.config.webhookPort ?? 3000;
      // Only mark as running after the server successfully binds — if start()
      // rejects (e.g. port in use) the connector stays in a stopped state and
      // can be retried or reconstructed cleanly.
      const boundPort = await srv.start(host, port);
      this.running = true;
      this.webhookServer = srv;
      this.logger.info(
        { channelName: this.name, host, port: boundPort },
        'whatsapp-business connector started with webhook server',
      );
    } else {
      this.running = true;
      this.logger.info(
        { channelName: this.name },
        'whatsapp-business connector started (send-only; no appSecret configured)',
      );
    }
  }

  /**
   * Stop the connector and shut down the webhook server if one is running.
   * Idempotent — no-op if already stopped.
   */
  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    if (this.webhookServer) {
      await this.webhookServer.stop();
      this.webhookServer = null;
    }
    this.logger.info({ channelName: this.name }, 'whatsapp-business connector stopped');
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
   * Send an AgentOutput to a WhatsApp conversation.
   *
   * A reply target is sent as a contextual reply (`context.message_id`) when
   * the agent asked for it explicitly, or when it is the implicit trigger
   * message and `replyToTrigger` is `always`.
   *
   * @param externalThreadId - WhatsApp phone number (the recipient's `wa_id`).
   * @param output            - Agent output to deliver.
   * @returns The sent message's `wamid` as the receipt.
   */
  async send(
    externalThreadId: string,
    output: AgentOutput,
  ): Promise<Result<SendReceipt | void, ChannelError>> {
    const text = this.format(output.body);
    const mode = resolveReplyToTriggerMode(this.config.replyToTrigger);
    // The Cloud API has no group chats, so `groups` never applies here.
    const replyTarget = shouldSendAsReply(output.replyTo, mode, false) ? output.replyTo : undefined;

    const context = (target: MessageTarget | undefined): Record<string, unknown> =>
      target !== undefined ? { context: { message_id: target.externalMessageId } } : {};
    const sendText = async (target: MessageTarget | undefined): Promise<Result<string | undefined, ChannelError>> => {
      const result = await this.postMessage('send', {
        messaging_product: 'whatsapp',
        to: externalThreadId,
        type: 'text',
        text: { body: text },
        ...context(target),
      });
      return result.map((data) => sentMessageId(data));
    };

    const attachments = output.attachments ?? [];
    if (attachments.length === 0) {
      const sent = await sendText(replyTarget);
      if (sent.isErr()) return err(sent.error);
      return sent.value !== undefined ? ok({ externalMessageId: sent.value }) : ok(undefined);
    }

    // Text first (carrying the reply context), then upload each file and
    // send it as an image or document message. A failed text uploads nothing.
    let receiptId: string | undefined;
    let pendingReply = replyTarget;
    if (output.body.trim() !== '') {
      const sent = await sendText(pendingReply);
      if (sent.isErr()) return err(sent.error);
      receiptId = sent.value;
      pendingReply = undefined;
    }
    const delivered: AttachmentDeliveryReceipt[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const sent = await this.sendAttachment(externalThreadId, attachment, context(pendingReply));
      if (sent.isErr()) {
        this.logger.warn(
          { channelName: this.name, index, mimeType: attachment.mimeType, size: attachment.size, err: sent.error.message },
          'whatsapp: attachment send failed',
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

  /**
   * Uploads one file to `/{phone-number-id}/media` and sends it as an image
   * or document message. Returns the sent message's `wamid`.
   */
  private async sendAttachment(
    to: string,
    attachment: OutboundAttachment,
    context: Record<string, unknown>,
  ): Promise<Result<string | undefined, ChannelError>> {
    const type = whatsappMessageType(attachment);
    const uploadMime = type === 'image' ? attachment.mimeType : whatsappDocumentMime(attachment.mimeType);
    const mediaId = await this.uploadMedia(attachment, uploadMime);
    if (mediaId.isErr()) return err(mediaId.error);

    const caption = whatsappCaption(attachment);
    const media: Record<string, unknown> = {
      id: mediaId.value,
      ...(caption !== undefined ? { caption } : {}),
      ...(type === 'document' ? { filename: attachment.filename } : {}),
    };
    const result = await this.postMessage('send', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type,
      [type]: media,
      ...context,
    });
    return result.map((data) => sentMessageId(data));
  }

  /** Uploads bytes to the Cloud API media endpoint and returns the media ID. */
  private async uploadMedia(
    attachment: OutboundAttachment,
    mimeType: string,
  ): Promise<Result<string, ChannelError>> {
    const apiVersion = this.config.apiVersion ?? DEFAULT_API_VERSION;
    const url = `${GRAPH_API_BASE}/${apiVersion}/${this.config.phoneNumberId}/media`;
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append('file', new Blob([new Uint8Array(attachment.data)], { type: mimeType }), attachment.filename);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.accessToken}` },
        body: form,
      });
    } catch (fetchErr) {
      return err(new ChannelError(`WhatsApp media upload network error: ${String(fetchErr)}`));
    }
    let data: { id?: unknown; error?: { code?: number; message?: string } };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      return err(new ChannelError(`WhatsApp media upload: could not parse response (HTTP ${response.status})`));
    }
    if (data.error) {
      return err(new ChannelError(`WhatsApp media upload failed (${data.error.code ?? response.status}): ${data.error.message ?? 'unknown error'}`));
    }
    if (!response.ok || typeof data.id !== 'string' || data.id === '') {
      return err(new ChannelError(`WhatsApp media upload failed with HTTP ${response.status}`));
    }
    return ok(data.id);
  }

  /**
   * Place an emoji reaction on a message, or clear the business number's
   * reaction when `emoji` is empty (the Cloud API removes a reaction by
   * sending an empty emoji for the same message).
   *
   * @param externalThreadId - WhatsApp phone number (the recipient's `wa_id`).
   * @param target           - The message to react to (its `wamid`).
   * @param emoji            - A single emoji, or '' to clear the reaction.
   */
  async react(
    externalThreadId: string,
    target: MessageTarget,
    emoji: string,
  ): Promise<Result<void, ChannelError>> {
    const result = await this.postMessage('reaction', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: externalThreadId,
      type: 'reaction',
      reaction: { message_id: target.externalMessageId, emoji },
    });
    return result.isErr() ? err(result.error) : ok(undefined);
  }

  /**
   * POST one payload to the Cloud API `/messages` endpoint and return the
   * parsed envelope. `operation` only names the action in error messages.
   */
  private async postMessage(
    operation: 'send' | 'reaction',
    payload: Record<string, unknown>,
  ): Promise<Result<WhatsAppSendResult, ChannelError>> {
    const apiVersion = this.config.apiVersion ?? DEFAULT_API_VERSION;
    const url = `${GRAPH_API_BASE}/${apiVersion}/${this.config.phoneNumberId}/messages`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.accessToken}`,
        },
        body: JSON.stringify(payload),
      });
    } catch (fetchErr) {
      const cause = fetchErr instanceof Error ? fetchErr : undefined;
      return err(
        new ChannelError(`WhatsApp ${operation} network error: ${String(fetchErr)}`, cause),
      );
    }

    let data: WhatsAppSendResult;
    try {
      data = (await response.json()) as WhatsAppSendResult;
    } catch {
      return err(
        new ChannelError(
          `WhatsApp ${operation}: could not parse response (HTTP ${response.status})`,
        ),
      );
    }

    if (data.error) {
      const { code, message } = data.error;
      return err(new ChannelError(`WhatsApp ${operation} failed (${code}): ${message}`));
    }

    if (!response.ok) {
      return err(new ChannelError(`WhatsApp ${operation} failed with HTTP ${response.status}`));
    }

    return ok(data);
  }

  /**
   * Convert a Markdown string to WhatsApp's native format.
   */
  format(markdown: string): string {
    return markdownToWhatsApp(markdown);
  }

  // ---------------------------------------------------------------------------
  // Inbound webhook ingestion
  // ---------------------------------------------------------------------------

  /**
   * Accept a raw WhatsApp Cloud API webhook payload, normalise each message
   * into an InboundEvent, and invoke the registered handler.
   *
   * This method is the integration point for the daemon's HTTP endpoint. The
   * payload `object` check here and the `field === 'messages'` check below are
   * admission gates: they resolve BEFORE any media work, so a payload that is
   * rejected here performs zero Graph API requests. (Signature verification of
   * the raw POST lives in {@link WhatsAppWebhookServer}.)
   *
   * Messages that carry neither text/caption nor slot-consuming image media
   * (audio, video, stickers, non-image documents) are logged and skipped,
   * preserving the pre-media behavior.
   *
   * @param payload - Raw webhook payload from the WhatsApp Cloud API.
   */
  async feedWebhook(payload: WhatsAppWebhookPayload): Promise<void> {
    if (payload.object !== 'whatsapp_business_account') {
      this.logger.debug(
        { channelName: this.name, object: payload.object },
        'whatsapp webhook: ignoring non-whatsapp_business_account payload',
      );
      return;
    }

    for (const entry of payload.entry) {
      for (const change of entry.changes) {
        if (change.field !== 'messages') {
          continue;
        }

        const value = change.value;
        const messages = value.messages ?? [];

        for (const message of messages) {
          // Serialize per sender across concurrent webhook requests, so a text
          // sent after a photo waits until the photo has been handed off.
          await this.chatQueue.run(message.from, () =>
            this.handleMessage(message, value.contacts ?? []),
          );
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal message handling
  // ---------------------------------------------------------------------------

  /**
   * Normalise a single WhatsApp message into an InboundEvent and invoke the
   * registered handler. Non-text messages are logged and skipped.
   */
  private async handleMessage(
    message: import('./whatsapp-types.js').WhatsAppMessage,
    contacts: import('./whatsapp-types.js').WhatsAppContact[],
  ): Promise<void> {
    // A reaction is not a message: it carries no text and no media, and is
    // forwarded as a reaction event. The pipeline keeps it only when it
    // targets a message Talon sent.
    if (message.type === 'reaction' || message.reaction !== undefined) {
      await this.handleReaction(message, contacts);
      return;
    }

    // Effective text source: a text body, or the caption carried INSIDE the
    // media object (WhatsApp puts a photo's caption on `image.caption`). An
    // empty string is not content, matching the pre-media behavior.
    const textBody = message.text?.body;
    const caption = whatsappMediaCaption(message);
    const sourceText = typeof textBody === 'string' && textBody !== '' ? textBody : (caption ?? '');

    // Pure planning — no request happens here. It decides whether the message
    // carries slot-consuming image media (selected OR closed-rejected). Media
    // excluded without a slot (sticker, non-image document) admits nothing on
    // its own, exactly like the pre-media path.
    const mediaPlan = planWhatsAppMedia(message, this.imageSettings);
    const hasImageSlots = planHasImageSlots(mediaPlan);

    if (sourceText === '' && !hasImageSlots) {
      this.logger.info(
        { channelName: this.name, messageId: message.id, type: message.type },
        'whatsapp message type not supported, skipping',
      );
      return;
    }

    if (!this.handler) {
      this.logger.warn(
        { channelName: this.name },
        'whatsapp-business connector received message but no handler is registered',
      );
      return;
    }

    // Media ingestion runs ONLY after every gate above has admitted the event.
    // One shared message fetch budget covers the metadata lookup and the byte
    // download of every item in this message; it is disposed inside
    // `fetchWhatsAppMedia`.
    const attachments: InboundAttachment[] = hasImageSlots
      ? await fetchWhatsAppMedia(mediaPlan, {
          lookupMedia: (mediaId, signal) => this.lookupWhatsAppMedia(mediaId, signal),
          openMedia: (metadata, signal) => this.openWhatsAppMedia(metadata, signal),
        })
      : [];

    // Resolve sender display name from contacts list if available.
    const contact = contacts.find((c) => c.wa_id === message.from);
    const senderId = message.from;

    // WhatsApp thread identity is the sender's phone number (wa_id).
    // For group messaging this would be different, but Cloud API v1 targets
    // individual conversations.
    const externalThreadId = message.from;

    const event: InboundEvent = {
      channelType: this.type,
      channelName: this.name,
      externalThreadId,
      senderId,
      idempotencyKey: message.id,
      content: sourceText,
      externalMessageId: message.id,
      // A contextual reply names the replied-to message by ID only; the
      // pipeline fills in its author and text from the message ledger.
      ...(typeof message.context?.id === 'string' && message.context.id !== ''
        ? {
            replyTo: {
              externalMessageId: message.context.id,
              ...(typeof message.context.from === 'string' && message.context.from !== ''
                ? { senderId: message.context.from }
                : {}),
            },
          }
        : {}),
      timestamp: Number(message.timestamp) * 1000, // WhatsApp sends seconds; we want ms
      raw: { message, contact: contact ?? null },
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, err: handlerErr },
        'whatsapp-business connector handler threw an error',
      );
    }
  }

  /**
   * Normalise a `type: 'reaction'` webhook message into a reaction event.
   * A reaction without an emoji is a removal and is dropped.
   */
  private async handleReaction(
    message: import('./whatsapp-types.js').WhatsAppMessage,
    contacts: import('./whatsapp-types.js').WhatsAppContact[],
  ): Promise<void> {
    const targetMessageId = message.reaction?.message_id;
    const emoji = message.reaction?.emoji;
    if (
      this.config.inboundReactions === false ||
      typeof targetMessageId !== 'string' ||
      targetMessageId === '' ||
      typeof emoji !== 'string' ||
      emoji === ''
    ) {
      this.logger.debug(
        { channelName: this.name, messageId: message.id },
        'whatsapp reaction skipped (disabled, removed, or without a target)',
      );
      return;
    }
    if (!this.handler) {
      this.logger.warn(
        { channelName: this.name },
        'whatsapp-business connector received reaction but no handler is registered',
      );
      return;
    }

    const contact = contacts.find((c) => c.wa_id === message.from);
    const event: InboundEvent = {
      channelType: this.type,
      channelName: this.name,
      externalThreadId: message.from,
      senderId: message.from,
      idempotencyKey: message.id,
      content: '',
      reaction: { targetMessageId, emoji },
      timestamp: Number(message.timestamp) * 1000,
      raw: { message, contact: contact ?? null },
    };

    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, err: handlerErr },
        'whatsapp-business connector handler threw an error',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Verified media contract (TASK-008)
  // ---------------------------------------------------------------------------

  /**
   * Step 1 of the verified media contract: the media-ID lookup.
   *
   * `GET {GRAPH_API_BASE}/{configured apiVersion}/{media-id}
   * ?phone_number_id={phoneNumberId}` with `Authorization: Bearer {existing
   * connector token}` — the connector's own configured version and existing
   * credential, never a hardcoded version literal or a new auth scheme. The
   * DIRECT response envelope (`{ messaging_product, url, mime_type, sha256,
   * file_size, id }`, no `data` wrapper) is verified HERE, before any download
   * URL is selected: `messaging_product` must be `whatsapp` and `url` must be a
   * non-empty `https:` URL, because the next step re-attaches this same token
   * to whatever URL this response supplied.
   *
   * `mime_type` and `file_size` are carried forward so eligibility and sizing
   * are decided without transferring a single byte. `sha256` and `id` are not
   * consumed.
   *
   * Every failure path throws the same fixed text: no token, no URL, no media
   * ID, no server error body, and no cause.
   */
  private async lookupWhatsAppMedia(
    mediaId: string,
    signal: AbortSignal,
  ): Promise<WhatsAppMediaMetadata> {
    const apiVersion = this.config.apiVersion ?? DEFAULT_API_VERSION;
    const url =
      `${GRAPH_API_BASE}/${apiVersion}/${encodeURIComponent(mediaId)}` +
      `?phone_number_id=${encodeURIComponent(this.config.phoneNumberId)}`;

    let response: Response;
    let envelope: WhatsAppMediaEnvelope;
    try {
      response = await fetch(url, {
        method: 'GET',
        signal,
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
        },
      });
      if (!response.ok) {
        throw new Error(MEDIA_LOOKUP_FAILED);
      }
      envelope = (await response.json()) as WhatsAppMediaEnvelope;
    } catch {
      throw new Error(MEDIA_LOOKUP_FAILED);
    }

    if (envelope === null || typeof envelope !== 'object') {
      throw new Error(MEDIA_LOOKUP_FAILED);
    }
    // Envelope verification BEFORE selecting a download URL.
    if (envelope.messaging_product !== 'whatsapp') {
      throw new Error(MEDIA_LOOKUP_FAILED);
    }
    const mediaUrl = envelope.url;
    if (typeof mediaUrl !== 'string' || mediaUrl.length === 0 || !mediaUrl.startsWith('https://')) {
      throw new Error(MEDIA_LOOKUP_FAILED);
    }

    const metadata: WhatsAppMediaMetadata = { url: mediaUrl };
    if (typeof envelope.mime_type === 'string' && envelope.mime_type.length > 0) {
      metadata.mimeType = envelope.mime_type;
    }
    const fileSize = parseFileSize(envelope.file_size);
    if (fileSize !== undefined) {
      metadata.fileSize = fileSize;
    }
    return metadata;
  }

  /**
   * Step 2 of the verified media contract: the byte download, authenticated
   * SEPARATELY from the lookup. Meta documents that the access token must be
   * re-attached to the media URL — "If you omit your token, the request will
   * fail" — and that a successful response is the RAW binary asset with a
   * `content-type` response header, not JSON.
   *
   * The response `content-type` is returned as MIME metadata only; it never
   * widens eligibility, which was already decided from the verified envelope.
   * A transport error, a non-OK status (Meta returns `404 Not Found`), or an
   * absent body all throw the same fixed text.
   */
  private async openWhatsAppMedia(
    metadata: WhatsAppMediaMetadata,
    signal: AbortSignal,
  ): Promise<OpenedWhatsAppMedia> {
    let response: Response;
    try {
      response = await fetch(metadata.url, {
        method: 'GET',
        signal,
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
        },
      });
    } catch {
      throw new Error(MEDIA_DOWNLOAD_FAILED);
    }
    if (!response.ok || response.body === null) {
      throw new Error(MEDIA_DOWNLOAD_FAILED);
    }

    const contentType =
      typeof response.headers?.get === 'function' ? response.headers.get('content-type') : undefined;
    return {
      stream: response.body as unknown as MediaStream,
      ...(typeof contentType === 'string' && contentType.length > 0 ? { contentType } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parse the envelope's `file_size`, which Meta documents as a string
 * (`"9517907"`) but which tolerates a number. Anything that is not a finite
 * non-negative number counts as UNDECLARED, so an unparseable size can never
 * manufacture a `size_limit` rejection nor block an otherwise valid download.
 */
function parseFileSize(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** The `wamid` of the message a Cloud API send created, if reported. */
function sentMessageId(data: WhatsAppSendResult): string | undefined {
  const id = data.messages?.[0]?.id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}
