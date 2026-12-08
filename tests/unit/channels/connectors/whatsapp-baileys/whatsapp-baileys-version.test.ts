/**
 * Unit tests for the WhatsApp Web version the Baileys connector advertises.
 *
 * WhatsApp rejects clients below its current cutoff with a 405 "Connection
 * Failure" on every connect. The version Baileys publishes on GitHub can lag
 * behind that cutoff, so the connector prefers the live revision scraped from
 * web.whatsapp.com and only falls back to the Baileys-published one.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import pino from 'pino';
import {
  WhatsAppBaileysConnector,
  resolveWaWebVersion,
} from '../../../../../src/channels/connectors/whatsapp-baileys/whatsapp-baileys-connector.js';

type EventHandler = (payload: unknown) => void;

const { baileysMock } = vi.hoisted(() => ({
  baileysMock: {
    makeWASocket: vi.fn(),
    fetchLatestWaWebVersion: vi.fn(),
    fetchLatestBaileysVersion: vi.fn(),
  },
}));

vi.mock('@whiskeysockets/baileys', () => ({
  makeWASocket: baileysMock.makeWASocket,
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => undefined }),
  fetchLatestWaWebVersion: baileysMock.fetchLatestWaWebVersion,
  fetchLatestBaileysVersion: baileysMock.fetchLatestBaileysVersion,
  DisconnectReason: { loggedOut: 401 },
  Browsers: { appropriate: (name: string) => [name, 'Chrome', '1.0.0'] },
}));

const logger = pino({ level: 'silent' });
const LIVE: [number, number, number] = [2, 3000, 1056665813];
const PUBLISHED: [number, number, number] = [2, 3000, 1043857760];

function makeFakeSocket(): {
  handlers: Map<string, EventHandler>;
  ev: { on: (event: string, handler: EventHandler) => void };
  end: ReturnType<typeof vi.fn>;
} {
  const handlers = new Map<string, EventHandler>();
  return {
    handlers,
    ev: { on: (event, handler) => void handlers.set(event, handler) },
    end: vi.fn(async () => undefined),
  };
}

const started: WhatsAppBaileysConnector[] = [];

/** Starts a connector and returns the `version` it handed to `makeWASocket`. */
async function advertisedVersion(): Promise<unknown> {
  const connector = new WhatsAppBaileysConnector({}, 'test-baileys', logger);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (connector as any).shieldTeardownGraceMs = 0;
  started.push(connector);
  void connector.start();
  await vi.waitFor(() => expect(baileysMock.makeWASocket).toHaveBeenCalledTimes(1), {
    interval: 1,
  });
  return (baileysMock.makeWASocket.mock.calls[0]?.[0] as { version?: unknown }).version;
}

describe('WhatsAppBaileysConnector WA Web version', () => {
  beforeEach(() => {
    baileysMock.makeWASocket.mockReset().mockImplementation(() => makeFakeSocket());
    baileysMock.fetchLatestWaWebVersion.mockReset();
    baileysMock.fetchLatestBaileysVersion
      .mockReset()
      .mockResolvedValue({ version: PUBLISHED, isLatest: true });
  });

  afterEach(async () => {
    await Promise.all(started.splice(0).map((c) => c.stop()));
  });

  it('advertises the live web.whatsapp.com version when it can be fetched', async () => {
    baileysMock.fetchLatestWaWebVersion.mockResolvedValue({ version: LIVE, isLatest: true });

    expect(await advertisedVersion()).toEqual(LIVE);
    expect(baileysMock.fetchLatestBaileysVersion).not.toHaveBeenCalled();
  });

  it('falls back to the Baileys-published version when the live fetch throws', async () => {
    baileysMock.fetchLatestWaWebVersion.mockRejectedValue(new Error('network down'));

    expect(await advertisedVersion()).toEqual(PUBLISHED);
  });

  it('falls back when the live fetch reports an error instead of throwing', async () => {
    baileysMock.fetchLatestWaWebVersion.mockResolvedValue({
      version: [2, 3000, 0],
      isLatest: false,
      error: new Error('parse failed'),
    });

    expect(await advertisedVersion()).toEqual(PUBLISHED);
  });

  it('passes an abort signal to the live fetch', async () => {
    baileysMock.fetchLatestWaWebVersion.mockResolvedValue({ version: LIVE, isLatest: true });

    await advertisedVersion();
    const options = baileysMock.fetchLatestWaWebVersion.mock.calls[0]?.[0] as {
      signal?: unknown;
    };
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('leaves the version unset (bundled default) when both lookups report errors', async () => {
    // Real Baileys never throws here: it returns its bundled version + `error`.
    baileysMock.fetchLatestWaWebVersion.mockResolvedValue({
      version: PUBLISHED,
      isLatest: false,
      error: new Error('network down'),
    });
    baileysMock.fetchLatestBaileysVersion.mockResolvedValue({
      version: PUBLISHED,
      isLatest: false,
      error: new Error('github down'),
    });

    expect(await advertisedVersion()).toBeUndefined();
  });

  it('leaves the version unset when both lookups throw', async () => {
    baileysMock.fetchLatestWaWebVersion.mockRejectedValue(new Error('network down'));
    baileysMock.fetchLatestBaileysVersion.mockRejectedValue(new Error('github down'));

    expect(await advertisedVersion()).toBeUndefined();
  });
});

describe('resolveWaWebVersion timeouts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('moves on to the published version when the live fetch hangs', async () => {
    vi.useFakeTimers();
    const pending = resolveWaWebVersion(
      () => new Promise(() => undefined),
      async () => ({ version: PUBLISHED, isLatest: true }),
      logger,
      'test-baileys',
      1_000,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual(PUBLISHED);
  });

  it('falls back to the bundled default when both fetches hang', async () => {
    vi.useFakeTimers();
    const pending = resolveWaWebVersion(
      () => new Promise(() => undefined),
      () => new Promise(() => undefined),
      logger,
      'test-baileys',
      1_000,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toBeUndefined();
  });
});
