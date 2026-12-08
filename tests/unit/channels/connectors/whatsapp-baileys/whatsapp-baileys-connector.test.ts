/**
 * Unit tests for the WhatsApp Baileys connector.
 *
 * handleInboundMessage is private, so we call it via (connector as any).
 * No real WhatsApp connection is needed — all tests exercise the message
 * filtering and normalisation logic directly.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import pino from 'pino';
import { WhatsAppBaileysConnector } from '../../../../../src/channels/connectors/whatsapp-baileys/whatsapp-baileys-connector.js';
import { markdownToWhatsApp } from '../../../../../src/channels/connectors/whatsapp-business/whatsapp-format.js';
import type { WhatsAppBaileysConfig } from '../../../../../src/channels/connectors/whatsapp-baileys/whatsapp-baileys-types.js';
import type { BaileysImageIngestOptions } from '../../../../../src/channels/connectors/whatsapp-baileys/whatsapp-baileys-images.js';
import type { InboundEvent } from '../../../../../src/channels/channel-types.js';
import {
  classifyRejection,
  __resetMatchersForTesting,
} from '../../../../../src/daemon/unhandled-rejection-shield.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const logger = pino({ level: 'silent' });

function makeConnector(
  config: WhatsAppBaileysConfig = {},
  imageMedia?: BaileysImageIngestOptions,
): WhatsAppBaileysConnector {
  return new WhatsAppBaileysConnector(config, 'test-baileys', logger, imageMedia);
}

/** Minimal Baileys WAMessage shape for handleInboundMessage. */
function makeMsg(overrides: {
  fromMe?: boolean;
  remoteJid?: string;
  id?: string;
  text?: string;
  extendedText?: string;
  messageType?: string;
  timestamp?: number;
} = {}): unknown {
  const message: Record<string, unknown> = {};
  if (overrides.text !== undefined) {
    message['conversation'] = overrides.text;
  } else if (overrides.extendedText !== undefined) {
    message['extendedTextMessage'] = { text: overrides.extendedText };
  } else if (overrides.messageType !== undefined) {
    message[overrides.messageType] = {};
  } else {
    message['conversation'] = 'hello';
  }
  return {
    key: {
      fromMe: overrides.fromMe ?? false,
      remoteJid: overrides.remoteJid ?? '31612345678@s.whatsapp.net',
      id: overrides.id ?? 'msg-001',
    },
    message,
    messageTimestamp: overrides.timestamp ?? 1700000000,
  };
}

/** Invoke the private handleInboundMessage method. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handle(connector: WhatsAppBaileysConnector, msg: unknown): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (connector as any).handleInboundMessage(msg);
}

/** Set the private selfIds set (normally populated on connect). */
function setSelfIds(connector: WhatsAppBaileysConnector, ...ids: string[]): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const selfIds = (connector as any).selfIds as Set<string>;
  selfIds.clear();
  for (const id of ids) {
    selfIds.add(id.replace(/@.*$/, '').replace(/:\d+$/, ''));
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WhatsAppBaileysConnector', () => {
  let connector: WhatsAppBaileysConnector;

  beforeEach(() => {
    connector = makeConnector();
  });

  // -------------------------------------------------------------------------
  // Constructor / metadata
  // -------------------------------------------------------------------------

  describe('constructor', () => {
    it('has type "whatsappBaileys"', () => {
      expect(connector.type).toBe('whatsappBaileys');
    });

    it('has the configured channel name', () => {
      expect(connector.name).toBe('test-baileys');
    });
  });

  // -------------------------------------------------------------------------
  // stop() idempotency
  // -------------------------------------------------------------------------

  it('stop() is idempotent when not running', async () => {
    await connector.stop();
    await connector.stop();
  });

  // -------------------------------------------------------------------------
  // Unhandled-rejection shield registration
  // -------------------------------------------------------------------------

  describe('rejection shield', () => {
    function baileysShapedRejection(): Error {
      const e = new Error('Stream Errored (conflict)');
      e.stack =
        'Error: Stream Errored (conflict)\n    at Object.decodeFrame (file:///app/node_modules/@whiskeysockets/baileys/lib/Utils/noise-handler.js:141:17)';
      return e;
    }

    beforeEach(() => {
      __resetMatchersForTesting();
      // Run shield teardown synchronously in tests so assertions don't have
      // to wait the full 5s production grace window.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).shieldTeardownGraceMs = 0;
    });

    it('registers a matcher that claims Baileys-internal rejections', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).registerRejectionShield();

      const result = classifyRejection(baileysShapedRejection());
      expect(result.fatal).toBe(false);
      expect(result.matchedBy).toBe('whatsapp-baileys:test-baileys');
    });

    it('does not claim unrelated rejections', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).registerRejectionShield();

      const result = classifyRejection(new Error('database connection lost'));
      expect(result.fatal).toBe(true);
    });

    it('deregisters cleanly so the daemon resumes normal fail-fast on Baileys rejections', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).registerRejectionShield();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).deregisterRejectionShield();

      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });

    it('is idempotent across multiple registerRejectionShield calls', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).registerRejectionShield();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).registerRejectionShield();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).deregisterRejectionShield();

      // If the second call had registered a duplicate matcher, one would
      // still claim the rejection after a single deregister.
      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });

    it('stop() deregisters the shield matcher even if start() never connected', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (connector as any).registerRejectionShield();
      await connector.stop();

      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });

    it('stop() cancels a pending reconnect timer left behind by a prior close', async () => {
      // Simulate the post-close state: running=false, sock=null, but a
      // reconnect timer is armed. Without the fix this branch would
      // short-circuit and leave the timer alive.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = connector as any;
      c.registerRejectionShield();
      c.running = false;
      c.sock = null;
      c.reconnectTimer = setTimeout(() => {
        throw new Error('reconnect timer should have been cancelled by stop()');
      }, 50);

      await connector.stop();

      // Wait past the original timer window. If stop() did not cancel it, the
      // throw above would have escaped onto the timer queue.
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(c.reconnectTimer).toBeNull();
      expect(c.stopRequested).toBe(true);
      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });

    it('start() is a no-op once stop() has been called (no shield re-registration)', async () => {
      await connector.stop();

      // Calling start() after stop() must not re-register the shield, since
      // the connector instance is supposed to be dead. We assert by side
      // effect: any Baileys-shaped rejection should still be classified fatal.
      await connector.start();

      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });

    it('keeps the shield registered through the grace window after stop()', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = connector as any;
      // Use a small but non-zero grace so we can observe both states.
      c.shieldTeardownGraceMs = 60;
      c.registerRejectionShield();

      await connector.stop();

      // Immediately after stop() the shield must still claim Baileys
      // rejections — Baileys' frame decoder may still be settling.
      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(false);

      // After the grace window the shield is torn down.
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });

    it('schedules shield teardown for a post-open loggedOut event', () => {
      // Simulates what the connection.update close handler does when it sees
      // a loggedOut status code after the connection had already opened: the
      // socket is gone, no reconnect should ever happen, and the shield must
      // be torn down so a dead connector doesn't keep claiming rejections.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = connector as any;
      c.registerRejectionShield();

      // Mirror the loggedOut branch in connection.update.
      c.running = false;
      c.sock = null;
      c.stopRequested = true;
      c.scheduleShieldTeardown();

      expect(classifyRejection(baileysShapedRejection()).fatal).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // format()
  // -------------------------------------------------------------------------

  it('format() delegates to markdownToWhatsApp', () => {
    const input = '**bold** and _italic_';
    expect(connector.format(input)).toBe(markdownToWhatsApp(input));
  });

  // -------------------------------------------------------------------------
  // send() when not running
  // -------------------------------------------------------------------------

  it('send() returns err when not running', async () => {
    const result = await connector.send('123@s.whatsapp.net', { body: 'hello' });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain('not running');
    }
  });

  // -------------------------------------------------------------------------
  // Normal mode — basic message handling
  // -------------------------------------------------------------------------

  describe('normal mode — message handling', () => {
    it('forwards a text message as a normalised InboundEvent', async () => {
      const received: InboundEvent[] = [];
      connector.onMessage(async (event) => { received.push(event); });

      await handle(connector, makeMsg({ text: 'Hello bot!' }));

      expect(received).toHaveLength(1);
      const event = received[0];
      expect(event.channelType).toBe('whatsappBaileys');
      expect(event.channelName).toBe('test-baileys');
      expect(event.externalThreadId).toBe('31612345678@s.whatsapp.net');
      expect(event.senderId).toBe('31612345678@s.whatsapp.net');
      expect(event.idempotencyKey).toBe('msg-001');
      expect(event.content).toBe('Hello bot!');
      expect(event.timestamp).toBe(1700000000000); // seconds → ms
    });

    it('extracts text from extendedTextMessage', async () => {
      const received: InboundEvent[] = [];
      connector.onMessage(async (event) => { received.push(event); });

      await handle(connector, makeMsg({ extendedText: 'extended content' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('extended content');
    });

    it('drops fromMe messages in normal mode', async () => {
      const received: InboundEvent[] = [];
      connector.onMessage(async (event) => { received.push(event); });

      await handle(connector, makeMsg({ fromMe: true }));

      expect(received).toHaveLength(0);
    });

    it('drops messages with no message object', async () => {
      const received: InboundEvent[] = [];
      connector.onMessage(async (event) => { received.push(event); });

      await handle(connector, { key: { remoteJid: '123@s.whatsapp.net', id: 'x' }, message: null });

      expect(received).toHaveLength(0);
    });

    it('drops messages with no remoteJid', async () => {
      const received: InboundEvent[] = [];
      connector.onMessage(async (event) => { received.push(event); });

      await handle(connector, { key: { fromMe: false, remoteJid: null, id: 'x' }, message: { conversation: 'hi' } });

      expect(received).toHaveLength(0);
    });

    it('drops group messages (@g.us)', async () => {
      const received: InboundEvent[] = [];
      connector.onMessage(async (event) => { received.push(event); });

      await handle(connector, makeMsg({ remoteJid: '120363001234567890@g.us' }));

      expect(received).toHaveLength(0);
    });

    it('routes imageMessage into the image path: undownloadable media becomes a closed rejection, not a drop', async () => {
      // TASK-007 changed this behavior: image messages are no longer dropped
      // as "non-text". An imageMessage without downloadable media still
      // reaches the callback with a metadata-only download_failed rejection
      // (the fake opener simulates the media fetch failing).
      let openCalls = 0;
      const c = makeConnector({}, {
        openMedia: async () => {
          openCalls += 1;
          throw new Error('media unavailable');
        },
      });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ messageType: 'imageMessage' }));

      expect(openCalls).toBe(1);
      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('');
      expect(received[0].attachments).toHaveLength(1);
      expect(received[0].attachments?.[0]).toMatchObject({
        kind: 'rejected',
        rejectionReason: 'download_failed',
        sourcePosition: 0,
      });
    });

    it('still drops genuinely non-media non-text messages without invoking the opener', async () => {
      let openCalls = 0;
      const c = makeConnector({}, {
        openMedia: async () => {
          openCalls += 1;
          throw new Error('must not be called');
        },
      });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ messageType: 'videoMessage' }));

      expect(received).toHaveLength(0);
      expect(openCalls).toBe(0);
    });

    it('logs a warning when no handler is registered', async () => {
      // No onMessage called — handler is undefined.
      // Should not throw.
      await handle(connector, makeMsg());
    });
  });

  // -------------------------------------------------------------------------
  // allowedSenders filtering
  // -------------------------------------------------------------------------

  describe('allowedSenders filtering', () => {
    it('drops messages from senders not in the allowlist', async () => {
      const c = makeConnector({ allowedSenders: ['31612345678'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '447700900000@s.whatsapp.net' }));

      expect(received).toHaveLength(0);
    });

    it('accepts messages from senders in the allowlist', async () => {
      const c = makeConnector({ allowedSenders: ['31612345678'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '31612345678@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });

    it('strips :device suffix when matching against allowlist', async () => {
      const c = makeConnector({ allowedSenders: ['31612345678'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '31612345678:42@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });

    it('handles LID-format JIDs (@lid)', async () => {
      const c = makeConnector({ allowedSenders: ['96490886312027'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '96490886312027@lid' }));

      expect(received).toHaveLength(1);
    });

    it('drops LID JIDs not in allowlist', async () => {
      const c = makeConnector({ allowedSenders: ['96490886312027'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '11111111111111@lid' }));

      expect(received).toHaveLength(0);
    });

    it('allows all senders when allowedSenders is empty', async () => {
      const c = makeConnector({ allowedSenders: [] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '999@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });

    it('allows all senders when allowedSenders is omitted', async () => {
      const c = makeConnector({});
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ remoteJid: '999@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // Self-chat mode
  // -------------------------------------------------------------------------

  describe('selfChat mode', () => {
    it('accepts fromMe messages in the self-JID thread', async () => {
      const c = makeConnector({ selfChat: true });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ fromMe: true, remoteJid: '31612345678@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('hello');
    });

    it('matches self-JID ignoring :device suffix on both sides', async () => {
      const c = makeConnector({ selfChat: true });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ fromMe: true, remoteJid: '31612345678:99@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });

    it('rejects messages from other JIDs in self-chat mode', async () => {
      const c = makeConnector({ selfChat: true });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ fromMe: false, remoteJid: '447700900000@s.whatsapp.net' }));

      expect(received).toHaveLength(0);
    });

    it('rejects non-fromMe messages in self-chat thread', async () => {
      const c = makeConnector({ selfChat: true });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      // Someone else's message somehow appears in the self-JID thread
      await handle(c, makeMsg({ fromMe: false, remoteJid: '31612345678@s.whatsapp.net' }));

      expect(received).toHaveLength(0);
    });

    it('drops messages when selfIds is empty (not connected)', async () => {
      const c = makeConnector({ selfChat: true });
      // selfIds is empty by default
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ fromMe: true }));

      expect(received).toHaveLength(0);
    });

    it('ignores allowedSenders in self-chat mode', async () => {
      const c = makeConnector({ selfChat: true, allowedSenders: ['999'] });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      // The message JID doesn't match allowedSenders, but selfChat bypasses that check.
      await handle(c, makeMsg({ fromMe: true, remoteJid: '31612345678@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });

    it('works with LID-format selfIds', async () => {
      const c = makeConnector({ selfChat: true });
      setSelfIds(c, '96490886312027@lid');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ fromMe: true, remoteJid: '96490886312027@lid' }));

      expect(received).toHaveLength(1);
    });

    it('matches when PN selfId is set but message arrives as LID (dual identity)', async () => {
      const c = makeConnector({ selfChat: true });
      // Simulate sock.user.id = PN, sock.user.lid = LID (both captured on connect)
      setSelfIds(c, '31624544584:49@s.whatsapp.net', '96490886312027:49@lid');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      // Message arrives under LID
      await handle(c, makeMsg({ fromMe: true, remoteJid: '96490886312027@lid' }));

      expect(received).toHaveLength(1);
    });

    it('matches when message arrives under PN but LID is also in selfIds', async () => {
      const c = makeConnector({ selfChat: true });
      setSelfIds(c, '31624544584:49@s.whatsapp.net', '96490886312027:49@lid');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      // Message arrives under PN
      await handle(c, makeMsg({ fromMe: true, remoteJid: '31624544584@s.whatsapp.net' }));

      expect(received).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // Trigger words
  // -------------------------------------------------------------------------

  describe('triggerWords filtering', () => {
    it('accepts messages starting with a trigger word and strips it', async () => {
      const c = makeConnector({ triggerWords: ['@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: '@Talon what is the weather?' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('what is the weather?');
    });

    it('is case-insensitive', async () => {
      const c = makeConnector({ triggerWords: ['@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: '@talon do something' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('do something');
    });

    it('drops messages that do not start with a trigger word', async () => {
      const c = makeConnector({ triggerWords: ['@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'just a normal message' }));

      expect(received).toHaveLength(0);
    });

    it('drops messages that contain the trigger but not at the start', async () => {
      const c = makeConnector({ triggerWords: ['@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'hey @Talon do something' }));

      expect(received).toHaveLength(0);
    });

    it('drops trigger-word-only messages (no content after stripping)', async () => {
      const c = makeConnector({ triggerWords: ['@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: '@Talon' }));

      expect(received).toHaveLength(0);
    });

    it('drops trigger word followed by only whitespace', async () => {
      const c = makeConnector({ triggerWords: ['@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: '@Talon   ' }));

      expect(received).toHaveLength(0);
    });

    it('matches the first applicable trigger from multiple options', async () => {
      const c = makeConnector({ triggerWords: ['@Bot', '@Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: '@Bot help me' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('help me');
    });

    it('passes all messages when triggerWords is empty', async () => {
      const c = makeConnector({ triggerWords: [] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'no trigger needed' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('no trigger needed');
    });

    it('passes all messages when triggerWords is omitted', async () => {
      const c = makeConnector({});
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'no trigger needed' }));

      expect(received).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // Combined: selfChat + triggerWords
  // -------------------------------------------------------------------------

  describe('selfChat + triggerWords combined', () => {
    it('accepts self-chat messages with trigger word and strips it', async () => {
      const c = makeConnector({ selfChat: true, triggerWords: ['@Talon'] });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({
        fromMe: true,
        remoteJid: '31612345678@s.whatsapp.net',
        text: '@Talon remind me to buy milk',
      }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('remind me to buy milk');
    });

    it('drops self-chat messages without trigger word', async () => {
      const c = makeConnector({ selfChat: true, triggerWords: ['@Talon'] });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({
        fromMe: true,
        remoteJid: '31612345678@s.whatsapp.net',
        text: 'just a note to self',
      }));

      expect(received).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Group addressing: @mention, trigger word, reply to the bot, requireMention
  // -------------------------------------------------------------------------

  describe('group addressing', () => {
    const GROUP = '120363001234567890@g.us';
    const SELF_PN = '31624544584:49@s.whatsapp.net';
    const SELF_LID = '96490886312027:49@lid';

    /** A group message, optionally @mentioning JIDs or quoting a message. */
    function groupMsg(opts: {
      text: string;
      participant?: string;
      mentionedJid?: string[];
      quoted?: { stanzaId: string; participant: string; text: string };
    }): unknown {
      const contextInfo: Record<string, unknown> = {};
      if (opts.mentionedJid) contextInfo['mentionedJid'] = opts.mentionedJid;
      if (opts.quoted) {
        contextInfo['stanzaId'] = opts.quoted.stanzaId;
        contextInfo['participant'] = opts.quoted.participant;
        contextInfo['quotedMessage'] = { conversation: opts.quoted.text };
      }
      return {
        key: {
          fromMe: false,
          remoteJid: GROUP,
          participant: opts.participant ?? '31612345678@s.whatsapp.net',
          id: 'grp-001',
        },
        message: { extendedTextMessage: { text: opts.text, contextInfo } },
        messageTimestamp: 1700000000,
      };
    }

    function groupConnector(config: WhatsAppBaileysConfig = {}): {
      c: WhatsAppBaileysConnector;
      received: InboundEvent[];
    } {
      const c = makeConnector({ allowGroupChats: true, ...config });
      setSelfIds(c, SELF_PN, SELF_LID);
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });
      return { c, received };
    }

    it('drops a group message that does not address the bot', async () => {
      const { c, received } = groupConnector({ triggerWords: ['@Talon'] });

      await handle(c, groupMsg({ text: 'just chatting' }));

      expect(received).toHaveLength(0);
    });

    it('accepts a leading trigger word and strips it', async () => {
      const { c, received } = groupConnector({ triggerWords: ['@Talon'] });

      await handle(c, groupMsg({ text: '@Talon what is on today?' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('what is on today?');
    });

    it('accepts a native @mention of the bot account (LID) and strips the token', async () => {
      const { c, received } = groupConnector({ triggerWords: ['@Talon'] });

      await handle(
        c,
        groupMsg({ text: '@96490886312027 what is on today?', mentionedJid: ['96490886312027@lid'] }),
      );

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('what is on today?');
    });

    it('accepts an @mention without any trigger words configured', async () => {
      // Previously every group message was dropped without triggerWords.
      const { c, received } = groupConnector();

      await handle(
        c,
        groupMsg({ text: 'hi @31624544584', mentionedJid: ['31624544584@s.whatsapp.net'] }),
      );
      await handle(c, groupMsg({ text: 'just chatting' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('hi');
    });

    it('ignores an @mention of someone else', async () => {
      const { c, received } = groupConnector({ triggerWords: ['@Talon'] });

      await handle(c, groupMsg({ text: '@111 can you help', mentionedJid: ['111@lid'] }));

      expect(received).toHaveLength(0);
    });

    it('accepts a quoted reply to a message from the bot account', async () => {
      const { c, received } = groupConnector({ triggerWords: ['@Talon'] });

      await handle(
        c,
        groupMsg({
          text: 'and tomorrow?',
          quoted: { stanzaId: 'bot-msg-1', participant: '96490886312027@lid', text: 'Sunny today' },
        }),
      );

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('and tomorrow?');
      // Authorship stays with the pipeline's message ledger: the connector
      // does not claim the quoted message is Talon's.
      expect(received[0].replyTo).toEqual({
        externalMessageId: 'bot-msg-1',
        senderId: '96490886312027@lid',
        text: 'Sunny today',
      });
    });

    it('ignores a quoted reply to someone else', async () => {
      const { c, received } = groupConnector({ triggerWords: ['@Talon'] });

      await handle(
        c,
        groupMsg({
          text: 'agreed',
          quoted: { stanzaId: 'm-2', participant: '111@s.whatsapp.net', text: 'pizza?' },
        }),
      );

      expect(received).toHaveLength(0);
    });

    it('answers every group message when requireMention is false', async () => {
      const { c, received } = groupConnector({ requireMention: false });

      await handle(c, groupMsg({ text: 'just chatting' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('just chatting');
    });

    it('requireMention: false does not affect direct chats', async () => {
      const { c, received } = groupConnector({ requireMention: false, triggerWords: ['@Talon'] });

      await handle(c, makeMsg({ text: 'no trigger here' }));

      expect(received).toHaveLength(0);
    });

    it('still enforces allowedSenders on an @mention', async () => {
      const { c, received } = groupConnector({ allowedSenders: ['31612345678'] });

      await handle(
        c,
        groupMsg({
          text: '@96490886312027 hi',
          participant: '447700900000@s.whatsapp.net',
          mentionedJid: ['96490886312027@lid'],
        }),
      );

      expect(received).toHaveLength(0);
    });

    it('drops a mention-only group message', async () => {
      const { c, received } = groupConnector();

      await handle(
        c,
        groupMsg({ text: '@96490886312027', mentionedJid: ['96490886312027@lid'] }),
      );

      expect(received).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // triggerMatch: anywhere
  // -------------------------------------------------------------------------

  describe('triggerMatch: anywhere', () => {
    it('accepts a mid-message trigger word in a direct chat and keeps the text', async () => {
      const c = makeConnector({ triggerWords: ['Talon'], triggerMatch: 'anywhere' });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'hey Talon, what is on today?' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('hey Talon, what is on today?');
    });

    it('still strips a leading trigger word', async () => {
      const c = makeConnector({ triggerWords: ['Talon'], triggerMatch: 'anywhere' });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'Talon what is on today?' }));

      expect(received[0].content).toBe('what is on today?');
    });

    it('does not match part of a word', async () => {
      const c = makeConnector({ triggerWords: ['Talon'], triggerMatch: 'anywhere' });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'my talons are sharp' }));

      expect(received).toHaveLength(0);
    });

    it('accepts a mid-message trigger word in a group chat', async () => {
      const c = makeConnector({
        allowGroupChats: true,
        triggerWords: ['Talon'],
        triggerMatch: 'anywhere',
      });
      setSelfIds(c, '31624544584:49@s.whatsapp.net', '96490886312027:49@lid');
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      const groupMsg = (text: string): unknown => ({
        key: {
          fromMe: false,
          remoteJid: '120363001234567890@g.us',
          participant: '31612345678@s.whatsapp.net',
          id: 'grp-anywhere',
        },
        message: { conversation: text },
        messageTimestamp: 1700000000,
      });
      await handle(c, groupMsg('can talon check the lights?'));
      await handle(c, groupMsg('just chatting'));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('can talon check the lights?');
    });

    it('defaults to start: a mid-message trigger word is ignored', async () => {
      const c = makeConnector({ triggerWords: ['Talon'] });
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });

      await handle(c, makeMsg({ text: 'hey Talon, what is on today?' }));

      expect(received).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // requireTriggerInDirectChats
  // -------------------------------------------------------------------------

  describe('requireTriggerInDirectChats', () => {
    function collect(config: WhatsAppBaileysConfig): {
      c: WhatsAppBaileysConnector;
      received: InboundEvent[];
    } {
      const c = makeConnector(config);
      const received: InboundEvent[] = [];
      c.onMessage(async (event) => { received.push(event); });
      return { c, received };
    }

    it('still requires a trigger word in direct chats by default', async () => {
      const { c, received } = collect({ triggerWords: ['@Talon'] });

      await handle(c, makeMsg({ text: 'how are you' }));

      expect(received).toHaveLength(0);
    });

    it('answers every direct message when set to false', async () => {
      const { c, received } = collect({
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
      });

      await handle(c, makeMsg({ text: 'how are you' }));

      expect(received).toHaveLength(1);
      expect(received[0].content).toBe('how are you');
    });

    it('still strips a leading trigger word in direct chats', async () => {
      const { c, received } = collect({
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
      });

      await handle(c, makeMsg({ text: '@Talon how are you' }));

      expect(received[0].content).toBe('how are you');
    });

    it('still drops a trigger-word-only direct message', async () => {
      const { c, received } = collect({
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
      });

      await handle(c, makeMsg({ text: '@Talon' }));

      expect(received).toHaveLength(0);
    });

    it('still enforces allowedSenders', async () => {
      const { c, received } = collect({
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
        allowedSenders: ['31612345678'],
      });

      await handle(c, makeMsg({ remoteJid: '447700900000@s.whatsapp.net', text: 'hi' }));

      expect(received).toHaveLength(0);
    });

    it('still drops a non-text direct message', async () => {
      const { c, received } = collect({
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
      });

      await handle(c, makeMsg({ messageType: 'videoMessage' }));

      expect(received).toHaveLength(0);
    });

    it('does not change group chats', async () => {
      const { c, received } = collect({
        allowGroupChats: true,
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
      });
      setSelfIds(c, '31624544584:49@s.whatsapp.net', '96490886312027:49@lid');

      await handle(c, {
        key: {
          fromMe: false,
          remoteJid: '120363001234567890@g.us',
          participant: '31612345678@s.whatsapp.net',
          id: 'grp-dm-option',
        },
        message: { conversation: 'just chatting' },
        messageTimestamp: 1700000000,
      });

      expect(received).toHaveLength(0);
    });

    it('combines with triggerMatch: anywhere', async () => {
      const { c, received } = collect({
        triggerWords: ['Talon'],
        triggerMatch: 'anywhere',
        requireTriggerInDirectChats: false,
      });

      await handle(c, makeMsg({ id: 'm-1', text: 'Talon what is on today?' }));
      await handle(c, makeMsg({ id: 'm-2', text: 'thanks Talon' }));
      await handle(c, makeMsg({ id: 'm-3', text: 'no trigger at all' }));

      expect(received.map((e) => e.content)).toEqual([
        'what is on today?',
        'thanks Talon',
        'no trigger at all',
      ]);
    });

    it('self-chat still needs a trigger word with triggerMatch: anywhere', async () => {
      const { c, received } = collect({
        selfChat: true,
        triggerWords: ['Talon'],
        triggerMatch: 'anywhere',
        requireTriggerInDirectChats: false,
      });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');

      await handle(c, makeMsg({ fromMe: true, remoteJid: '31612345678@s.whatsapp.net', id: 's-1', text: 'note to self' }));
      await handle(c, makeMsg({ fromMe: true, remoteJid: '31612345678@s.whatsapp.net', id: 's-2', text: 'ask Talon later' }));

      expect(received.map((e) => e.content)).toEqual(['ask Talon later']);
    });

    it('does not change self-chat mode', async () => {
      const { c, received } = collect({
        selfChat: true,
        triggerWords: ['@Talon'],
        requireTriggerInDirectChats: false,
      });
      setSelfIds(c, '31612345678:5@s.whatsapp.net');

      await handle(c, makeMsg({ fromMe: true, remoteJid: '31612345678@s.whatsapp.net', text: 'note to self' }));

      expect(received).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Handler error resilience
  // -------------------------------------------------------------------------

  describe('handler error resilience', () => {
    it('does not throw when handler throws', async () => {
      connector.onMessage(async () => {
        throw new Error('handler blew up');
      });

      // Should not reject.
      await handle(connector, makeMsg());
    });
  });
});
