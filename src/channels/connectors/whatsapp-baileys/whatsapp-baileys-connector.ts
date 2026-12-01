/**
 * WhatsApp Baileys connector.
 *
 * Connects to WhatsApp Web via the Baileys library (@whiskeysockets/baileys)
 * as an alternative to the WhatsApp Cloud API. Works with any regular WhatsApp
 * number — no Meta Business account required.
 *
 * Authentication:
 * - Run `talonctl whatsapp-auth` before starting the daemon. It prints a QR
 *   code to the terminal — scan it with the WhatsApp app under Linked Devices.
 * - Credentials are persisted to `authDir` and reused on subsequent starts.
 * - The daemon itself never prints QR codes; it logs a warning if not authenticated.
 *
 * Inbound messages:
 * - Text messages from individual chats are normalised to InboundEvent and
 *   forwarded to the registered handler.
 * - Group messages and non-text messages are logged and ignored in v1.
 *
 * Outbound messages:
 * - `send()` accepts a standard WhatsApp JID, e.g. `447700900000@s.whatsapp.net`
 *   for individual chats or `<groupId>@g.us` for groups.
 *
 * Replies and reactions:
 * - An inbound quoted reply carries its target as `replyTo`; an inbound emoji
 *   reaction is forwarded as a reaction event (`inboundReactions`).
 * - `send()` quotes its reply target per `replyToTrigger`, and `react()`
 *   places or clears a reaction. Both rebuild the WhatsApp message key from
 *   the message ledger (see `whatsapp-baileys-replies.ts`).
 *
 * Reconnection:
 * - On `connectionUpdate` with `DisconnectReason.loggedOut`, the session is
 *   cleared and the connector stops (re-authenticate required).
 * - On other disconnect reasons the connector reconnects automatically.
 */

import type pino from 'pino';
import type { WASocket } from '@whiskeysockets/baileys';
import type {
  ChannelConnector,
  InboundEvent,
  AgentOutput,
  InboundAttachment,
  InboundReaction,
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
} from '../whatsapp-business/whatsapp-outbound-media.js';
import { resolveReplyToTriggerMode, shouldSendAsReply } from '../../channel-types.js';
import type { Result } from '../../../core/types/result.js';
import { ok, err } from '../../../core/types/result.js';
import { ChannelError } from '../../../core/errors/error-types.js';
import { markdownToWhatsApp } from '../whatsapp-business/whatsapp-format.js';
import { registerSafeRejectionMatcher } from '../../../daemon/unhandled-rejection-shield.js';
import { selectImages } from '../../../images/image-selection.js';
import { KeyedSerialQueue } from '../../keyed-serial-queue.js';
import {
  resolveBaileysImageSettings,
  unwrapMessageContent,
  extractTextAndMediaCandidates,
  fetchSelectedImageAttachments,
  createBaileysMediaTransfer,
  type BaileysImageIngestOptions,
  type ResolvedBaileysImageSettings,
} from './whatsapp-baileys-images.js';
import type { WhatsAppBaileysConfig } from './whatsapp-baileys-types.js';
import {
  buildMessageKey,
  buildQuotedMessage,
  extractQuotedContext,
  extractReaction,
} from './whatsapp-baileys-replies.js';
import { isBaileysInternalRejection } from './whatsapp-baileys-rejection-matcher.js';
import {
  extractMentionedJids,
  matchTriggerWord,
  resolveGroupContent,
} from './whatsapp-baileys-addressing.js';

/**
 * Baileys socket type. Type-only import: erased at compile time, so Baileys
 * stays an optional runtime dependency (loaded via dynamic import in start()).
 */
type BaileysSocket = WASocket;

/** Loose representation of a Baileys WAMessage for the inbound handler. */
interface InboundWAMessage {
  key: {
    fromMe?: boolean | null;
    remoteJid?: string | null;
    id?: string | null;
    /** Set on group messages — the individual sender's JID. */
    participant?: string | null;
  };
  message?: Record<string, unknown> | null;
  messageTimestamp?: number | { low: number; high: number; unsigned: boolean } | null;
}

type WaVersion = [number, number, number];

interface WaVersionFetchResult {
  version: WaVersion;
  isLatest?: boolean;
  error?: unknown;
}

/** Upper bound per version lookup; a hung fetch must not stall (re)connect. */
export const WA_VERSION_FETCH_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Pick the WhatsApp Web version to advertise. Prefers the live revision from
 * web.whatsapp.com, then the one Baileys publishes on GitHub, then Baileys'
 * bundled default (`undefined`). Both Baileys helpers report failure by
 * returning the bundled version with `error` set rather than throwing, so a
 * result only counts when it has no `error`.
 */
export async function resolveWaWebVersion(
  fetchLive: (options: { signal?: AbortSignal }) => Promise<WaVersionFetchResult>,
  fetchPublished: () => Promise<WaVersionFetchResult>,
  logger: pino.Logger,
  channelName: string,
  timeoutMs: number = WA_VERSION_FETCH_TIMEOUT_MS,
): Promise<WaVersion | undefined> {
  const attempts: Array<{ source: string; fetch: () => Promise<WaVersionFetchResult> }> = [
    {
      source: 'web.whatsapp.com',
      fetch: () => fetchLive({ signal: AbortSignal.timeout(timeoutMs) }),
    },
    { source: 'baileys-github', fetch: fetchPublished },
  ];
  for (const { source, fetch } of attempts) {
    try {
      const result = await withTimeout(fetch(), timeoutMs, `${source} version fetch`);
      if (!result.error && result.isLatest !== false) {
        logger.info(
          { channelName, version: result.version, source },
          'whatsapp-baileys: fetched latest WA web version',
        );
        return result.version;
      }
      logger.warn(
        { channelName, source, err: result.error },
        'whatsapp-baileys: WA web version lookup failed',
      );
    } catch (err) {
      logger.warn({ channelName, source, err }, 'whatsapp-baileys: WA web version lookup failed');
    }
  }
  logger.warn({ channelName }, 'whatsapp-baileys: using bundled default WA web version');
  return undefined;
}

export class WhatsAppBaileysConnector implements ChannelConnector {
  readonly type = 'whatsappBaileys';
  readonly name: string;
  /** JPEG/PNG as image messages, everything else as documents (100 MB). */
  readonly outboundAttachments: OutboundAttachmentSupport = WHATSAPP_OUTBOUND_ATTACHMENTS;

  private handler?: (event: InboundEvent) => void | Promise<void>;
  /** Per-chat ordering for concurrently fired upsert handlers. */
  private readonly chatQueue = new KeyedSerialQueue();
  /**
   * Resolved bounded image-ingestion settings (TASK-007). The channel
   * factory will pass the global `images` config block here; until then the
   * documented schema defaults apply. `openMedia` defaults to the Baileys
   * stream-mode download below.
   */
  private readonly imageMedia: ResolvedBaileysImageSettings;
  private running = false;
  private sock: BaileysSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Deregister fn for the rejection shield matcher we install on first start.
   * Null when no matcher is currently registered. Baileys can leak unhandled
   * promise rejections from its internal WebSocket teardown; without this
   * shield they would crash the daemon via the global unhandledRejection
   * handler.
   */
  private deregisterShield: (() => void) | null = null;
  /**
   * Latched once stop() has been called. Suppresses any pending or future
   * reconnect attempts and aborts an in-flight start() if it crosses an
   * await boundary while shutdown is in progress.
   */
  private stopRequested = false;
  /**
   * Grace window (ms) between socket teardown and shield deregistration.
   * Baileys can leak a rejection from its noise-handler / WebSocket decode
   * pipeline AFTER `sock.end()` returns — the in-flight frame may still
   * settle into a rejected promise. Keeping the shield registered for a few
   * seconds past stop() covers that window.
   *
   * Mutable so unit tests can shorten it. unref() on the timer keeps the
   * daemon process from being held open by the grace timer alone.
   */
  protected shieldTeardownGraceMs = 5000;
  /**
   * Set of bare self-identifiers (stripped of @domain and :device).
   * Baileys exposes the phone-number JID via sock.user.id but self-chat
   * messages may arrive under the LID JID. We store both so the self-chat
   * comparison matches either format.
   */
  private selfIds = new Set<string>();

  constructor(
    private readonly config: WhatsAppBaileysConfig,
    private readonly channelName: string,
    private readonly logger: pino.Logger,
    imageMedia?: BaileysImageIngestOptions,
  ) {
    this.name = channelName;
    this.imageMedia = resolveBaileysImageSettings(imageMedia, (message, signal) =>
      this.openMediaWithBaileys(message, signal),
    );
  }

  async start(): Promise<void> {
    if (this.stopRequested) {
      this.logger.debug(
        { channelName: this.name },
        'whatsapp-baileys: start() ignored — connector has been stopped',
      );
      return;
    }
    if (this.running) {
      this.logger.debug({ channelName: this.name }, 'whatsapp-baileys: already running');
      return;
    }

    // Register the rejection shield once per instance. Reconnects re-enter
    // start() but the guard inside registerRejectionShield keeps it idempotent.
    this.registerRejectionShield();

    if (
      this.config.allowGroupChats === true &&
      this.config.requireMention === false &&
      (this.config.allowedSenders === undefined || this.config.allowedSenders.length === 0)
    ) {
      this.logger.warn(
        { channelName: this.name },
        'whatsapp-baileys requireMention is false without allowedSenders: the bot answers every message from anyone in every group it is in',
      );
    }
    const triggerMatch: unknown = this.config.triggerMatch;
    if (triggerMatch !== undefined && triggerMatch !== 'start' && triggerMatch !== 'anywhere') {
      this.logger.warn(
        { channelName: this.name, triggerMatch },
        "whatsapp-baileys triggerMatch must be 'start' or 'anywhere'; using 'start'",
      );
    }

    try {
      const baileys = await import('@whiskeysockets/baileys').catch(() => {
        throw new Error(
          'whatsapp-baileys requires @whiskeysockets/baileys. Run: npm install @whiskeysockets/baileys',
        );
      });
      if (this.stopRequested) return;

      const {
        makeWASocket,
        useMultiFileAuthState,
        fetchLatestBaileysVersion,
        fetchLatestWaWebVersion,
        DisconnectReason,
        Browsers,
      } = baileys;

      const authDir = this.config.authDir ?? './baileys-auth';
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      if (this.stopRequested) return;

      // Advertise a current WhatsApp Web version: WhatsApp rejects clients
      // below its cutoff with 405 on every connect, and both Baileys' bundled
      // default and the version it publishes on GitHub can lag behind
      // (2026-12-01). See resolveWaWebVersion for the fallback order.
      const version = await resolveWaWebVersion(
        fetchLatestWaWebVersion,
        fetchLatestBaileysVersion,
        this.logger,
        this.name,
      );
      if (this.stopRequested) return;

      const sock = makeWASocket({
        auth: state,
        version,
        browser: this.config.browser ?? Browsers.appropriate('Talon'),
        logger: this.logger.child({ component: 'baileys' }),
        markOnlineOnConnect: this.config.markOnlineOnConnect ?? false,
      });

      this.sock = sock;

      // If stop() interleaved between makeWASocket and now, tear the socket
      // down and bail before wiring up handlers that would keep it alive.
      if (this.stopRequested) {
        this.endSocket(sock);
        this.sock = null;
        return;
      }

      sock.ev.on('creds.update', () => {
        // saveCreds is async; a failed write must not become an unhandled rejection.
        Promise.resolve(saveCreds()).catch((saveErr: unknown) => {
          this.logger.warn(
            { channelName: this.name, err: saveErr },
            'whatsapp-baileys: failed to save credentials',
          );
        });
      });

      return await new Promise<void>((resolve, reject) => {
        let settled = false;

        sock.ev.on('connection.update', (update) => {
          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            this.logger.warn(
              { channelName: this.name },
              'whatsapp-baileys: not authenticated. Run "talonctl whatsapp-auth" to scan a QR code and link this device.',
            );
          }

          if (connection === 'open') {
            this.running = true;
            // Capture own identifiers for self-chat mode.
            // sock.user.id is the phone-number JID (e.g. "31612345678:49@s.whatsapp.net").
            // sock.user.lid is the LID JID (e.g. "96490886312027:49@lid").
            // Self-chat messages may arrive under either format, so store both.
            this.selfIds.clear();
            const userPn = sock.user?.id;
            const userLid = sock.user?.lid;
            if (userPn) this.selfIds.add(userPn.replace(/@.*$/, '').replace(/:\d+$/, ''));
            if (userLid) this.selfIds.add(userLid.replace(/@.*$/, '').replace(/:\d+$/, ''));
            const allowedSenders = this.config.allowedSenders;
            this.logger.info(
              {
                channelName: this.name,
                authDir,
                selfIds: [...this.selfIds],
                selfChat: this.config.selfChat ?? false,
                triggerWords: this.config.triggerWords?.length ? this.config.triggerWords : 'none',
                allowedSenders: allowedSenders?.length ? allowedSenders : 'none (open to all)',
              },
              'whatsapp-baileys connector connected',
            );
            if (!settled) {
              settled = true;
              resolve();
            }
          }

          if (connection === 'close') {
            const statusCode = (
              lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
            )?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            this.running = false;
            this.sock = null;

            if (loggedOut) {
              this.logger.warn(
                { channelName: this.name },
                'whatsapp-baileys: logged out — re-authentication required. Delete authDir and restart.',
              );
              // Logged-out is terminal: no reconnect, ever. Latch the stop
              // flag and schedule shield teardown so a dead connector does
              // not keep claiming rejections process-wide. The grace window
              // covers any final frame still settling in Baileys.
              this.stopRequested = true;
              this.scheduleShieldTeardown();
              if (!settled) {
                settled = true;
                reject(new Error('WhatsApp Baileys: logged out, re-authentication required'));
              }
            } else {
              this.logger.info(
                { channelName: this.name, statusCode },
                'whatsapp-baileys: disconnected, reconnecting in 5s...',
              );
              if (!settled) {
                settled = true;
                resolve();
              }
              this.scheduleReconnect();
            }
          }
        });

        sock.ev.on('messages.upsert', ({ messages, type }) => {
          if (type !== 'notify') return;
          for (const msg of messages) {
            const inbound = msg as unknown as InboundWAMessage;
            // Serialize per chat: a text sent after a photo must not reach the
            // pipeline while the photo is still downloading/normalizing.
            this.chatQueue
              .run(inbound.key.remoteJid ?? '', () => this.handleInboundMessage(inbound))
              .catch((handlerErr: unknown) => {
                this.logger.error(
                  { err: handlerErr, channelName: this.name },
                  'whatsapp-baileys: handler error',
                );
              });
          }
        });
      });
    } catch (startErr) {
      // start() failed before reaching the running state (e.g. baileys
      // package missing, auth state unreadable, or the close handler
      // rejected with loggedOut before connection ever opened). Schedule
      // shield teardown so a dead connector doesn't keep claiming rejections
      // for the rest of the daemon's lifetime — but defer the deregister
      // through the same grace window we use elsewhere so any in-flight
      // Baileys async work is still covered.
      if (!this.running) {
        this.scheduleShieldTeardown();
      }
      throw startErr;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- shutdown deliberately does not wait on Baileys' async end()
  async stop(): Promise<void> {
    if (this.stopRequested) {
      // Already stopped. The grace timer scheduled by the original stop()
      // is responsible for the actual deregister; nothing to do here.
      return;
    }
    this.stopRequested = true;

    // Cancel any pending reconnect *first*. Without this, a close event
    // that fired moments before stop() will leave a timer alive that
    // re-enters start() after the daemon thinks the connector is gone.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.running = false;
    if (this.sock) {
      this.endSocket(this.sock);
      this.sock = null;
    }

    // Defer shield deregistration so Baileys' async teardown work — frame
    // decoders settling in-flight promises after the WebSocket is closed —
    // is still covered. Without this grace, a late rejection during
    // shutdown can still hit the daemon's global unhandledRejection handler.
    this.scheduleShieldTeardown();

    this.logger.info({ channelName: this.name }, 'whatsapp-baileys connector stopped');
  }

  /**
   * Tear a socket down without blocking on it. `end()` is async in current
   * Baileys; sync throws and rejections during shutdown are ignored (late
   * rejections are covered by the rejection shield).
   */
  private endSocket(sock: BaileysSocket): void {
    try {
      Promise.resolve(sock.end(undefined)).catch(() => {
        // ignore errors during shutdown
      });
    } catch {
      // ignore errors during shutdown
    }
  }

  onMessage(handler: (event: InboundEvent) => void | Promise<void>): void {
    this.handler = handler;
  }

  async send(
    externalThreadId: string,
    output: AgentOutput,
  ): Promise<Result<SendReceipt | void, ChannelError>> {
    if (!this.running || !this.sock) {
      return err(new ChannelError('whatsapp-baileys connector is not running'));
    }
    const mode = resolveReplyToTriggerMode(this.config.replyToTrigger);
    const quoteTarget = shouldSendAsReply(output.replyTo, mode, externalThreadId.endsWith('@g.us'))
      ? output.replyTo
      : undefined;
    const attachments = output.attachments ?? [];
    if (attachments.length === 0) {
      const sent = await this.sendContent(
        externalThreadId,
        { text: this.format(output.body) },
        quoteTarget,
      );
      if (sent.isErr()) return err(sent.error);
      return sent.value !== undefined ? ok({ externalMessageId: sent.value }) : ok(undefined);
    }

    // Text first (carrying the quote), then one media message per
    // attachment. A failed text fails before any upload.
    let receiptId: string | undefined;
    let pendingQuote = quoteTarget;
    if (output.body.trim() !== '') {
      const text = await this.sendContent(
        externalThreadId,
        { text: this.format(output.body) },
        pendingQuote,
      );
      if (text.isErr()) return err(text.error);
      receiptId = text.value;
      pendingQuote = undefined;
    }
    const delivered: AttachmentDeliveryReceipt[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const sent = await this.sendContent(externalThreadId, mediaContent(attachment), pendingQuote);
      if (sent.isErr()) {
        this.logger.warn(
          {
            channelName: this.name,
            index,
            mimeType: attachment.mimeType,
            size: attachment.size,
            err: sent.error.message,
          },
          'whatsapp-baileys: attachment send failed',
        );
        delivered.push({ index, status: 'failed', error: sent.error.message });
        continue;
      }
      pendingQuote = undefined;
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

  /** Sends one message (text or media), optionally quoting, and returns its key ID. */
  private async sendContent(
    externalThreadId: string,
    content: Parameters<BaileysSocket['sendMessage']>[1],
    quoteTarget: MessageTarget | undefined,
  ): Promise<Result<string | undefined, ChannelError>> {
    if (!this.sock) {
      return err(new ChannelError('whatsapp-baileys connector is not running'));
    }
    try {
      const sent =
        quoteTarget !== undefined
          ? await this.sock.sendMessage(externalThreadId, content, {
              quoted: buildQuotedMessage(externalThreadId, quoteTarget),
            })
          : await this.sock.sendMessage(externalThreadId, content);
      const sentId = sent?.key?.id;
      return ok(typeof sentId === 'string' && sentId !== '' ? sentId : undefined);
    } catch (sendErr) {
      const cause = sendErr instanceof Error ? sendErr : undefined;
      return err(new ChannelError(`whatsapp-baileys send failed: ${String(sendErr)}`, cause));
    }
  }

  /**
   * Place an emoji reaction on a message, or clear this account's reaction
   * when `emoji` is empty (WhatsApp removes a reaction by sending an empty
   * one for the same message key).
   */
  async react(
    externalThreadId: string,
    target: MessageTarget,
    emoji: string,
  ): Promise<Result<void, ChannelError>> {
    if (!this.running || !this.sock) {
      return err(new ChannelError('whatsapp-baileys connector is not running'));
    }
    try {
      await this.sock.sendMessage(externalThreadId, {
        react: { text: emoji, key: buildMessageKey(externalThreadId, target) },
      });
      return ok(undefined);
    } catch (reactErr) {
      const cause = reactErr instanceof Error ? reactErr : undefined;
      return err(new ChannelError(`whatsapp-baileys reaction failed: ${String(reactErr)}`, cause));
    }
  }

  async sendTyping(externalThreadId: string): Promise<void> {
    if (!this.running || !this.sock) return;
    try {
      await this.sock.sendPresenceUpdate('composing', externalThreadId);
    } catch {
      // Non-critical — swallow errors silently.
    }
  }

  format(markdown: string): string {
    return markdownToWhatsApp(markdown);
  }

  get botUserId(): string | undefined {
    return this.selfIds.values().next().value; // First self-JID, if resolved
  }

  setSiblingBotIds(_ids: Set<string>): void {
    // No-op: WhatsApp Baileys uses JID-based self-filtering via selfIds set.
  }

  // ---------------------------------------------------------------------------
  // Media download (TASK-007)
  // ---------------------------------------------------------------------------

  /**
   * Default media opener: Baileys `downloadMediaMessage` in STREAM mode run
   * inside a {@link createBaileysMediaTransfer}, pinned to the 7.0.0-rc.9
   * source contract (inventory E4):
   *
   * - `type` is `'stream'` — the returned `Transform` is fed to the shared
   *   bounded consumer, which destroys it on byte/deadline overflow. Buffer
   *   mode is never used: it concatenates all chunks and cannot cap bytes
   *   during consumption.
   * - Cancellation is NOT threaded through Baileys' options: rc.9's
   *   `getHttpStream` calls `fetch(url, { dispatcher, method, headers })`
   *   and silently drops `options.signal` (messages-media.js:296–300). The
   *   transfer adapter owns the real fetch instead: the shared message-
   *   budget signal aborts the in-flight request (including any retry the
   *   optional reupload ctx starts), and mid-body upstream failures are
   *   consumed by the transfer and surfaced by destroying the returned
   *   Transform — Baileys' own `fetched.pipe(output)` would otherwise emit
   *   them as unconsumed `'error'` events (Node ≥ 24 pipe semantics).
   * - `ctx.reuploadRequest` is wired to the socket's actual rc.9 member,
   *   `updateMediaMessage` (messages-send.js:840) — `reuploadRequest` is
   *   only the ctx FIELD name (messages.d.ts:79), never a socket member.
   *   It is probed, not assumed; without it expired-media errors surface as
   *   the closed `download_failed` transport reason. Note the retry branch
   *   in `downloadMediaMessage` (messages.js:793–803) matches on
   *   `error.status`, which `@hapi/boom` never sets (only
   *   `output.statusCode`) — so with this pinned version the reupload retry
   *   is unreachable and exists purely as forward-compatibility wiring; a
   *   real-path test pins that behaviour.
   *
   * The Baileys module is imported lazily so the optional-dependency posture
   * and the existing start() import path stay unchanged; an import failure
   * rejects inside the opener and maps to `download_failed`.
   */
  private async openMediaWithBaileys(
    message: unknown,
    signal: AbortSignal,
  ): Promise<import('node:stream').Readable> {
    const baileys = await import('@whiskeysockets/baileys');
    type DownloadArgs = Parameters<typeof baileys.downloadMediaMessage>;
    type MediaContext = NonNullable<DownloadArgs[3]>;
    type ReuploadRequest = MediaContext['reuploadRequest'];
    // Loose structural view of the live socket: probe the REAL member
    // `updateMediaMessage` — never a fabricated `reuploadRequest` socket
    // property — before offering a reupload context.
    const socket = this.sock as {
      updateMediaMessage?: (m: Parameters<ReuploadRequest>[0]) => ReturnType<ReuploadRequest>;
    } | null;
    const updateMediaMessage = socket?.updateMediaMessage;
    const ctx =
      typeof updateMediaMessage === 'function'
        ? ({
            logger: this.logger,
            reuploadRequest: (m: Parameters<ReuploadRequest>[0]) =>
              updateMediaMessage.call(socket as object, m),
          } as unknown as MediaContext)
        : undefined;
    // The message object is the opaque media handle: its mediaKey/url are
    // never logged or echoed by this path.
    const transfer = createBaileysMediaTransfer({
      signal,
      ...(this.imageMedia.fetch !== undefined ? { fetchImpl: this.imageMedia.fetch } : {}),
    });
    const stream = await transfer.run(() =>
      baileys.downloadMediaMessage(message as DownloadArgs[0], 'stream', {}, ctx),
    );
    transfer.bindDownstream(stream);
    return stream;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async handleInboundMessage(msg: InboundWAMessage): Promise<void> {
    if (!msg.message || !msg.key.remoteJid || !msg.key.id) return;

    const jid = msg.key.remoteJid;
    const fromMe = msg.key.fromMe ?? false;
    const selfChat = this.config.selfChat ?? false;

    this.logger.debug(
      { channelName: this.name, jid, fromMe, messageId: msg.key.id },
      'whatsapp-baileys: inbound message received',
    );

    // ── Self-chat mode ────────────────────────────────────────────────
    // In self-chat mode the bot only listens to the user's own "Message
    // Yourself" thread. Accept fromMe messages in the self-JID thread;
    // reject everything else.
    if (selfChat) {
      if (this.selfIds.size === 0) return; // not yet connected
      // Compare bare ID against all known self-identifiers (PN + LID).
      const bareJid = jid.replace(/@.*$/, '').replace(/:\d+$/, '');
      if (!this.selfIds.has(bareJid)) {
        this.logger.debug(
          { channelName: this.name, jid, bareJid, selfIds: [...this.selfIds] },
          'whatsapp-baileys: self-chat mode, ignoring non-self JID',
        );
        return;
      }
      // In self-chat, only accept fromMe (the user typing to themselves).
      if (!fromMe) return;
    } else {
      // ── Normal mode ───────────────────────────────────────────────
      if (fromMe) return;

      const isGroup = jid.endsWith('@g.us');

      if (isGroup) {
        if (!this.config.allowGroupChats) {
          this.logger.debug(
            { channelName: this.name, jid },
            'whatsapp-baileys: skipping group message (allowGroupChats not enabled)',
          );
          return;
        }
        // Whether the message addresses Talon (@mention, trigger word, reply
        // to Talon's account, or requireMention: false) is decided below,
        // after the sender checks and before any media download.
        // Require a valid participant JID so senderId is always a real sender.
        if (!msg.key.participant) {
          this.logger.warn(
            { channelName: this.name, jid },
            'whatsapp-baileys: group message has no participant JID, dropping',
          );
          return;
        }
        // Group messages fall through to the group addressing check below.
      }

      // Enforce allowedSenders restriction if configured.
      // For group messages check the participant JID (individual sender), not the group JID.
      // Accepts the identifier part of any JID format:
      //   - Phone-based: "31612345678@s.whatsapp.net" or "31612345678:42@s.whatsapp.net"
      //   - LID-based:   "96490886312027@lid"
      // Strip the @domain suffix and any :device suffix to get the bare sender ID.
      const allowedSenders = this.config.allowedSenders;
      if (allowedSenders && allowedSenders.length > 0) {
        const senderJid = isGroup ? msg.key.participant! : jid;
        const senderId = senderJid.replace(/@.*$/, '').replace(/:\d+$/, '');
        if (!allowedSenders.includes(senderId)) {
          this.logger.warn(
            { channelName: this.name, jid, senderId },
            'whatsapp-baileys: message from disallowed sender, dropping',
          );
          return;
        }
      }
    }

    // ── Extract text + media candidates ──────────────────────────────
    // Runs AFTER every authorization check above (self/group/trigger rules
    // come before any media download — TASK-007). Unwrapping mirrors the
    // pinned Baileys normalize contract (see whatsapp-baileys-images.ts).
    const unwrapped = unwrapMessageContent(msg.message);

    // ── Reactions ─────────────────────────────────────────────────────
    // A reaction is not a message: it has no text and no trigger word, and it
    // passed the same sender/group authorization as a message above. The
    // pipeline forwards it only when it targets a message Talon sent.
    const reaction = extractReaction(unwrapped);
    if (reaction !== undefined) {
      await this.handleInboundReaction(msg, jid, reaction);
      return;
    }

    const replyTo = extractQuotedContext(unwrapped);
    const { text: extractedText, candidates } = extractTextAndMediaCandidates(unwrapped);
    let text = extractedText;

    // Selection is a pure decision (no downloads): stickers, non-image and
    // absent-MIME documents are excluded here, before any trigger check can
    // be followed by a media request, and overflow/declared-size rejections
    // are decided without fetching.
    const selection = selectImages(candidates, {
      maxInputBytes: this.imageMedia.maxInputBytes,
      maxPerMessage: this.imageMedia.maxPerMessage,
    });

    // ── Group addressing (applies to media captions too) ──────────────
    // A group message must address Talon, as on Telegram: an @mention of
    // Talon's account, a leading trigger word, or a quoted reply to a message
    // from Talon's account — unless requireMention is false. Self-chat
    // threads are never groups, so they keep the trigger-word filter below.
    const triggerWords = this.config.triggerWords;
    const triggerMatch = this.config.triggerMatch === 'anywhere' ? 'anywhere' : 'start';
    if (!selfChat && jid.endsWith('@g.us')) {
      const content = resolveGroupContent({
        text,
        mentionedJids: extractMentionedJids(unwrapped),
        ...(replyTo?.senderId !== undefined ? { quotedSenderId: replyTo.senderId } : {}),
        selfIds: this.selfIds,
        triggerWords: triggerWords ?? [],
        triggerMatch,
        requireMention: this.config.requireMention !== false,
      });
      if (content === null) {
        this.logger.debug(
          { channelName: this.name, jid },
          'whatsapp-baileys: group message has no @mention, trigger word, or reply to Talon, dropping',
        );
        // Authorization failed BEFORE any media request: no download happens.
        return;
      }
      text = content;
      // Mention/trigger only and no media slot: nothing to deliver.
      if (!text && selection.images.length === 0) return;
    } else if (triggerWords && triggerWords.length > 0) {
      // ── Trigger word filter (direct and self-chat) ──────────────────
      const content = matchTriggerWord(text, triggerWords, triggerMatch);
      if (content !== null) {
        // A leading trigger word and the whitespace after it are stripped.
        text = content;
        // Trigger word only and no media slot: nothing to deliver. A media
        // message whose caption was trigger-only still proceeds as image-only.
        if (!text && selection.images.length === 0) return;
      } else if (!selfChat && this.config.requireTriggerInDirectChats === false) {
        // requireTriggerInDirectChats: false — every direct message from an
        // allowed sender addresses the bot. Groups never reach this branch
        // and self-chat keeps the filter, so notes-to-self stay quiet.
        if (text === '' && selection.images.length === 0) {
          this.logger.debug(
            { channelName: this.name, jid, messageType: Object.keys(msg.message)[0] },
            'whatsapp-baileys: skipping non-text message',
          );
          return;
        }
      } else {
        this.logger.debug(
          { channelName: this.name, jid },
          'whatsapp-baileys: no trigger word matched, dropping',
        );
        // Authorization failed BEFORE any media request: no download happens.
        return;
      }
    } else if (text === '' && selection.images.length === 0) {
      // No caption and no media content type: keep the legacy behavior for
      // video/audio/location/etc. (dropped, logged, never downloaded).
      this.logger.debug(
        { channelName: this.name, jid, messageType: Object.keys(msg.message)[0] },
        'whatsapp-baileys: skipping non-text message',
      );
      return;
    }

    // ── Bounded media fetch (only once every check above passed) ──────
    // Silent exclusions (sticker-only, non-image-document-only) leave no
    // slot: the message stays a plain text event with no Attachments.
    let attachments: InboundAttachment[] | undefined;
    if (selection.images.length > 0) {
      attachments = await fetchSelectedImageAttachments(msg, selection.images, this.imageMedia);
    }

    const epochMs = messageEpochMs(msg.messageTimestamp);

    // For group messages the individual sender is in key.participant; jid is the group.
    // Participant is guaranteed non-null here — groups without a participant are dropped above.
    const senderId = jid.endsWith('@g.us') ? msg.key.participant! : jid;

    const event: InboundEvent = {
      channelType: this.type,
      channelName: this.name,
      externalThreadId: jid,
      senderId,
      idempotencyKey: msg.key.id,
      content: text,
      externalMessageId: msg.key.id,
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
      timestamp: epochMs,
      raw: msg,
    };

    if (!this.handler) {
      this.logger.warn({ channelName: this.name }, 'whatsapp-baileys: no handler registered');
      return;
    }

    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, err: handlerErr },
        'whatsapp-baileys: message handler threw',
      );
    }
  }

  /**
   * Forwards an authorized inbound reaction as a reaction event. Removed
   * reactions (empty emoji) are dropped here; the pipeline decides whether
   * the target is one of Talon's messages.
   */
  private async handleInboundReaction(
    msg: InboundWAMessage,
    jid: string,
    reaction: InboundReaction,
  ): Promise<void> {
    if (this.config.inboundReactions === false || reaction.emoji === '' || !msg.key.id) {
      return;
    }
    if (!this.handler) {
      this.logger.warn({ channelName: this.name }, 'whatsapp-baileys: no handler registered');
      return;
    }
    const event: InboundEvent = {
      channelType: this.type,
      channelName: this.name,
      externalThreadId: jid,
      senderId: jid.endsWith('@g.us') ? (msg.key.participant ?? jid) : jid,
      idempotencyKey: msg.key.id,
      content: '',
      reaction,
      timestamp: messageEpochMs(msg.messageTimestamp),
      raw: msg,
    };
    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, err: handlerErr },
        'whatsapp-baileys: message handler threw',
      );
    }
  }

  private scheduleReconnect(): void {
    if (this.stopRequested) return;
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopRequested) return;
      this.start().catch((reconnectErr: unknown) => {
        this.logger.error(
          { channelName: this.name, err: reconnectErr },
          'whatsapp-baileys: reconnect failed',
        );
      });
    }, 5000);
  }

  /**
   * Adds this instance's matcher to the unhandled-rejection shield. Idempotent
   * across reconnects — once registered, the matcher stays until stop() is
   * called.
   */
  private registerRejectionShield(): void {
    if (this.deregisterShield) return;
    this.deregisterShield = registerSafeRejectionMatcher({
      name: `whatsapp-baileys:${this.name}`,
      matches: isBaileysInternalRejection,
    });
  }

  /**
   * Removes this instance's matcher from the unhandled-rejection shield.
   * Safe to call when no matcher is registered.
   */
  private deregisterRejectionShield(): void {
    if (this.deregisterShield) {
      this.deregisterShield();
      this.deregisterShield = null;
    }
  }

  /**
   * Deregister the shield after a short grace window. Baileys may continue
   * to settle frame-decoding promises for a few hundred milliseconds after
   * `sock.end()` returns, and we want the shield to keep catching those.
   * If the grace is configured to 0 (test mode), deregister immediately.
   */
  private scheduleShieldTeardown(): void {
    if (!this.deregisterShield) return; // nothing to tear down
    if (this.shieldTeardownGraceMs <= 0) {
      this.deregisterRejectionShield();
      return;
    }
    const timer = setTimeout(() => {
      this.deregisterRejectionShield();
    }, this.shieldTeardownGraceMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

/**
 * Converts a Baileys message timestamp (seconds, as a number or a protobuf
 * Long-like `{low, high, unsigned}` object) to epoch milliseconds.
 */
function messageEpochMs(rawTimestamp: InboundWAMessage['messageTimestamp']): number {
  let epochSeconds = 0;
  if (typeof rawTimestamp === 'number') {
    epochSeconds = rawTimestamp;
  } else if (typeof rawTimestamp === 'object' && rawTimestamp !== null && 'low' in rawTimestamp) {
    epochSeconds = (rawTimestamp.high >>> 0) * 0x100000000 + (rawTimestamp.low >>> 0);
  }
  return epochSeconds * 1000;
}

/** Baileys message content for one attachment: an image or a document. */
function mediaContent(attachment: OutboundAttachment): Parameters<WASocket['sendMessage']>[1] {
  const caption = whatsappCaption(attachment);
  if (whatsappMessageType(attachment) === 'image') {
    return {
      image: attachment.data,
      mimetype: attachment.mimeType,
      ...(caption !== undefined ? { caption } : {}),
    };
  }
  return {
    document: attachment.data,
    mimetype: whatsappDocumentMime(attachment.mimeType),
    fileName: attachment.filename,
    ...(caption !== undefined ? { caption } : {}),
  };
}
