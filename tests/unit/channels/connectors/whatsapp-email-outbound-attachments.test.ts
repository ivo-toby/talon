/**
 * Unit tests for WhatsApp (Baileys and Cloud API) and email outbound
 * attachments.
 *
 * - Shared WhatsApp rules: image vs document, document MIME declaration.
 * - Baileys: a fake socket injected into a running connector; text first
 *   with the quote, then image/document messages.
 * - Cloud API: media upload, then an image or document message referencing
 *   the media ID; HTTP via vi.stubGlobal('fetch').
 * - Email: one mail with MIME parts and escaped captions; text-only
 *   fallback when the server refuses the mail.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import pino from 'pino';
import { ok, err } from 'neverthrow';
import { WhatsAppBaileysConnector } from '../../../../src/channels/connectors/whatsapp-baileys/whatsapp-baileys-connector.js';
import { WhatsAppConnector } from '../../../../src/channels/connectors/whatsapp-business/whatsapp-connector.js';
import {
  whatsappDocumentMime,
  whatsappMessageType,
  WHATSAPP_MAX_IMAGE_BYTES,
} from '../../../../src/channels/connectors/whatsapp-business/whatsapp-outbound-media.js';
import {
  EmailConnector,
  attachmentCaptionsHtml,
} from '../../../../src/channels/connectors/email/email-connector.js';
import type {
  SmtpSendOptions,
  SmtpTransport,
} from '../../../../src/channels/connectors/email/email-types.js';
import type { OutboundAttachment } from '../../../../src/channels/channel-types.js';
import { ChannelError } from '../../../../src/core/errors/error-types.js';

const logger = pino({ level: 'silent' });

function attachment(overrides: Partial<OutboundAttachment> = {}): OutboundAttachment {
  const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  return {
    filename: 'shot.png',
    mimeType: 'image/png',
    kind: 'image',
    data,
    size: data.length,
    sha256: 'a'.repeat(64),
    ...overrides,
  };
}

const csv = (): OutboundAttachment =>
  attachment({ filename: 'data.csv', mimeType: 'text/csv', kind: 'file', caption: 'Numbers' });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WhatsApp media rules', () => {
  it('sends JPEG/PNG within the image limit as images and everything else as documents', () => {
    expect(whatsappMessageType({ mimeType: 'image/png', size: 10 })).toBe('image');
    expect(
      whatsappMessageType({ mimeType: 'image/jpeg', size: WHATSAPP_MAX_IMAGE_BYTES + 1 }),
    ).toBe('document');
    expect(whatsappMessageType({ mimeType: 'image/webp', size: 10 })).toBe('document');
    expect(whatsappMessageType({ mimeType: 'application/pdf', size: 10 })).toBe('document');
  });

  it('declares unlisted text formats as text/plain', () => {
    expect(whatsappDocumentMime('application/pdf')).toBe('application/pdf');
    expect(whatsappDocumentMime('text/csv')).toBe('text/plain');
    expect(whatsappDocumentMime('application/json')).toBe('text/plain');
    expect(whatsappDocumentMime('application/zip')).toBe('application/zip');
  });
});

// ---------------------------------------------------------------------------
// Baileys
// ---------------------------------------------------------------------------

describe('WhatsApp Baileys outbound attachments', () => {
  const JID = '31612345678@s.whatsapp.net';

  function running(sendMessage: ReturnType<typeof vi.fn>): WhatsAppBaileysConnector {
    const connector = new WhatsAppBaileysConnector({ replyToTrigger: 'always' }, 'wa', logger);
    // Inject a connected fake socket instead of driving a real login.
    Object.assign(connector as unknown as Record<string, unknown>, {
      running: true,
      sock: { sendMessage },
    });
    return connector;
  }

  it('declares support', () => {
    expect(new WhatsAppBaileysConnector({}, 'wa', logger).outboundAttachments).toEqual({
      maxBytes: 100 * 1024 * 1024,
      maxFiles: 10,
    });
  });

  it('sends text with the quote, then an image and a document, reporting per item', async () => {
    let n = 0;
    const sendMessage = vi.fn(async (_jid: string, content: Record<string, unknown>) => {
      n += 1;
      if ('document' in content) throw new Error('media upload failed');
      return { key: { id: `ID-${n}` } };
    });
    const connector = running(sendMessage);

    const result = await connector.send(JID, {
      body: 'Report',
      replyTo: { externalMessageId: 'Q1', implicit: true },
      attachments: [attachment({ caption: 'Look' }), csv()],
    });

    expect(result._unsafeUnwrap()).toEqual({
      externalMessageId: 'ID-1',
      attachments: [
        { index: 0, status: 'sent', externalMessageId: 'ID-2' },
        { index: 1, status: 'failed', error: expect.stringContaining('media upload failed') },
      ],
    });
    const calls = sendMessage.mock.calls as unknown as Array<
      [string, Record<string, unknown>, unknown?]
    >;
    expect(calls[0]![1]).toEqual({ text: 'Report' });
    expect(calls[0]![2]).toBeDefined(); // quoted
    expect(calls[1]![1]).toEqual({
      image: expect.any(Buffer),
      mimetype: 'image/png',
      caption: 'Look',
    });
    expect(calls[1]![2]).toBeUndefined();
    expect(calls[2]![1]).toEqual({
      document: expect.any(Buffer),
      mimetype: 'text/plain',
      fileName: 'data.csv',
      caption: 'Numbers',
    });
  });

  it('quotes on the first attachment when there is no text, and uploads nothing when text fails', async () => {
    const sendMessage = vi.fn(async () => ({ key: { id: 'X' } }));
    const connector = running(sendMessage);
    await connector.send(JID, {
      body: '',
      replyTo: { externalMessageId: 'Q1', implicit: true },
      attachments: [attachment(), attachment()],
    });
    const calls = sendMessage.mock.calls as unknown as Array<unknown[]>;
    expect(calls[0]![2]).toBeDefined();
    expect(calls[1]![2]).toBeUndefined();

    const failing = vi.fn(async () => {
      throw new Error('offline');
    });
    const result = await running(failing).send(JID, { body: 'x', attachments: [attachment()] });
    expect(result.isErr()).toBe(true);
    expect(failing).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Cloud API
// ---------------------------------------------------------------------------

describe('WhatsApp Business outbound attachments', () => {
  function connector(): WhatsAppConnector {
    return new WhatsAppConnector(
      {
        phoneNumberId: '123',
        accessToken: 'tok',
        verifyToken: 'v',
        apiVersion: 'v18.0',
        replyToTrigger: 'always',
      },
      'wab',
      logger,
    );
  }

  function json(body: unknown, status = 200): Response {
    return { ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response;
  }

  it('uploads each file, then sends image/document messages with context on the first message only', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let wamid = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith('/media')) return Promise.resolve(json({ id: `MEDIA-${calls.length}` }));
        wamid += 1;
        return Promise.resolve(json({ messages: [{ id: `wamid.${wamid}` }] }));
      }),
    );

    const result = await connector().send('31612345678', {
      body: '',
      replyTo: { externalMessageId: 'wamid.Q', implicit: true },
      attachments: [attachment({ caption: 'Look' }), csv()],
    });

    expect(result._unsafeUnwrap()).toEqual({
      externalMessageId: 'wamid.1',
      attachments: [
        { index: 0, status: 'sent', externalMessageId: 'wamid.1' },
        { index: 1, status: 'sent', externalMessageId: 'wamid.2' },
      ],
    });
    expect(calls.map((c) => c.url.split('/').pop())).toEqual([
      'media',
      'messages',
      'media',
      'messages',
    ]);

    const upload = calls[0]!.init.body as FormData;
    expect(upload.get('messaging_product')).toBe('whatsapp');
    expect(upload.get('type')).toBe('image/png');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer tok');

    expect(JSON.parse(calls[1]!.init.body as string)).toMatchObject({
      to: '31612345678',
      type: 'image',
      image: { id: 'MEDIA-1', caption: 'Look' },
      context: { message_id: 'wamid.Q' },
    });
    expect((calls[2]!.init.body as FormData).get('type')).toBe('text/plain');
    const doc = JSON.parse(calls[3]!.init.body as string);
    expect(doc).toMatchObject({
      type: 'document',
      document: { id: 'MEDIA-3', filename: 'data.csv', caption: 'Numbers' },
    });
    expect(doc.context).toBeUndefined();
  });

  it('reports a failed media upload per item after the text was delivered', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation((url: string) =>
          Promise.resolve(
            url.endsWith('/media')
              ? json({ error: { code: 131053, message: 'Media upload error' } }, 400)
              : json({ messages: [{ id: 'wamid.T' }] }),
          ),
        ),
    );
    const result = await connector().send('31612345678', {
      body: 'Report',
      attachments: [attachment()],
    });
    expect(result._unsafeUnwrap()).toEqual({
      externalMessageId: 'wamid.T',
      attachments: [{ index: 0, status: 'failed', error: expect.stringContaining('131053') }],
    });
  });

  it('declares support', () => {
    expect(connector().outboundAttachments?.maxBytes).toBe(100 * 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

describe('Email outbound attachments', () => {
  const THREAD = 'alice@example.com:msg-001@example.com';

  function connector(smtp: SmtpTransport): EmailConnector {
    return new EmailConnector(
      {
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpUser: 'u',
        smtpPass: 'p',
        smtpSecure: false,
        imapHost: 'imap.example.com',
        imapPort: 993,
        imapUser: 'u',
        imapPass: 'p',
        imapSecure: true,
        fromAddress: 'bot@example.com',
        pollingIntervalMs: 50,
      },
      'mail',
      logger,
      { smtpTransport: smtp },
    );
  }

  it('sends one mail with MIME parts and the escaped captions under the body', async () => {
    const send = vi.fn(async (_from: string, _o: SmtpSendOptions) => ok(undefined));
    const result = await connector({ send }).send(THREAD, {
      body: 'Report',
      attachments: [attachment({ caption: '<b>Look</b>' }), csv()],
    });

    expect(result._unsafeUnwrap()).toEqual({
      attachments: [
        { index: 0, status: 'sent' },
        { index: 1, status: 'sent' },
      ],
    });
    expect(send).toHaveBeenCalledTimes(1);
    const options = send.mock.calls[0]![1];
    expect(options.attachments).toEqual([
      { filename: 'shot.png', content: expect.any(Buffer), contentType: 'image/png' },
      { filename: 'data.csv', content: expect.any(Buffer), contentType: 'text/csv' },
    ]);
    expect(options.html).toContain('<strong>shot.png</strong>: &lt;b&gt;Look&lt;/b&gt;');
    expect(options.inReplyTo).toBe('<msg-001@example.com>');
  });

  it('falls back to the text alone when the server refuses the mail with files', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(
        err(new ChannelError('SMTP send failed: 552 message size exceeds limit')),
      )
      .mockResolvedValueOnce(ok(undefined));
    const result = await connector({ send }).send(THREAD, {
      body: 'Report',
      attachments: [attachment()],
    });

    expect(result._unsafeUnwrap()).toEqual({
      attachments: [{ index: 0, status: 'failed', error: expect.stringContaining('552') }],
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![1].attachments).toBeUndefined();
  });

  it('fails when even the text cannot be sent', async () => {
    const send = vi.fn().mockResolvedValue(err(new ChannelError('SMTP down')));
    const result = await connector({ send }).send(THREAD, {
      body: 'Report',
      attachments: [attachment()],
    });
    expect(result.isErr()).toBe(true);
  });

  it('renders no caption block when no attachment has a caption', () => {
    expect(attachmentCaptionsHtml([attachment()])).toBe('');
  });
});
