import { describe, it, expect, afterEach } from 'vitest';
import pino from 'pino';
import WebSocket from 'ws';
import { createConnection, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { TerminalConnector } from '../../../../../src/channels/connectors/terminal/terminal-connector.js';

function silentLogger(): pino.Logger { return pino({ level: 'silent' }); }

async function connectWs(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

/** Raw TCP upgrade, then send bytes the ws client cannot produce. */
async function rawUpgrade(port: number): Promise<Socket> {
  const socket = createConnection(port, '127.0.0.1');
  const key = randomBytes(16).toString('base64');
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
      `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      () => resolve(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    const onData = (chunk: Buffer): void => {
      if (chunk.toString().includes('101')) {
        socket.off('data', onData);
        resolve();
      }
    };
    socket.on('data', onData);
    setTimeout(() => reject(new Error('upgrade timed out')), 2000);
  });
  return socket;
}

describe('TerminalConnector malformed frames', () => {
  let connector: TerminalConnector;
  const clients: WebSocket[] = [];
  afterEach(async () => {
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.close();
    if (connector) await connector.stop();
  });

  it('survives an invalid WebSocket frame before auth', async () => {
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger());
    await connector.start();
    const raw = await rawUpgrade(connector.port);
    raw.write(Buffer.from([0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00]));
    await new Promise<void>((resolve, reject) => {
      raw.once('close', () => resolve());
      setTimeout(() => reject(new Error('server did not terminate bad socket')), 1000);
    });
    // Server must still accept a normal, authenticated client.
    const ws = await connectWs(connector.port);
    clients.push(ws);
    const resp = new Promise<Record<string, unknown>>((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
    ws.send(JSON.stringify({ type: 'auth', token: 'secret', clientId: 'after-bad-frame' }));
    expect(await resp).toEqual({ type: 'auth_ok' });
  });

  it('ignores a null frame after auth and keeps the connection usable', async () => {
    const received: string[] = [];
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger());
    connector.onMessage(async (event) => { received.push(event.content); });
    await connector.start();
    const ws = await connectWs(connector.port);
    clients.push(ws);
    const authResp = new Promise<Record<string, unknown>>((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
    ws.send(JSON.stringify({ type: 'auth', token: 'secret', clientId: 'null-frame' }));
    await authResp;
    ws.send('null');
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toEqual([]);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.send(JSON.stringify({ type: 'message', content: 'still here' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toEqual(['still here']);
  });
});
