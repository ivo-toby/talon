import { describe, it, expect, afterEach } from 'vitest';
import pino from 'pino';
import WebSocket from 'ws';
import { ok, err } from 'neverthrow';
import { TerminalConnector } from '../../../../../src/channels/connectors/terminal/terminal-connector.js';

function silentLogger(): pino.Logger { return pino({ level: 'silent' }); }
async function connect(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => { const ws = new WebSocket(`ws://127.0.0.1:${port}`); ws.on('open', () => resolve(ws)); ws.on('error', reject); });
}
function next(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
}
async function auth(ws: WebSocket, persona?: string) {
  const p = next(ws);
  ws.send(JSON.stringify({ type: 'auth', token: 'secret', clientId: 'eval-1', ...(persona ? { persona } : {}) }));
  return p;
}

describe('TerminalConnector persona selection', () => {
  let connector: TerminalConnector;
  const clients: WebSocket[] = [];
  afterEach(async () => { for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.close(); if (connector) await connector.stop(); });

  it('confirms resolved persona in auth_ok', async () => {
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger(), {
      resolvePersona: () => ok('ai-therapist'),
    });
    await connector.start();
    const ws = await connect(connector.port); clients.push(ws);
    expect(await auth(ws, 'ai-therapist')).toEqual({ type: 'auth_ok', persona: 'ai-therapist' });
  });

  it('rejects unknown persona with auth_error before any message', async () => {
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger(), {
      resolvePersona: () => err('unknown persona "nope"'),
    });
    await connector.start();
    const ws = await connect(connector.port); clients.push(ws);
    const closed = new Promise<void>((r) => ws.on('close', () => r()));
    const resp = await auth(ws, 'nope');
    expect(resp.type).toBe('auth_error');
    expect(resp.reason).toContain('unknown persona');
    await closed;
  });

  it('rejects persona request when no resolver is injected (never silently defaults)', async () => {
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger());
    await connector.start();
    const ws = await connect(connector.port); clients.push(ws);
    const resp = await auth(ws, 'ai-therapist');
    expect(resp.type).toBe('auth_error');
  });

  it('auth_ok without persona when none requested', async () => {
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger(), {
      resolvePersona: () => { throw new Error('must not be called'); },
    });
    await connector.start();
    const ws = await connect(connector.port); clients.push(ws);
    expect(await auth(ws)).toEqual({ type: 'auth_ok' });
  });

  it('rejects a null auth frame without crashing', async () => {
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger());
    await connector.start();
    const ws = await connect(connector.port); clients.push(ws);
    const closed = new Promise<void>((r) => ws.on('close', () => r()));
    ws.send('null');
    await closed;
    expect(ws.readyState).toBe(WebSocket.CLOSED);
  });

  it('delivers a message sent immediately after auth, with persona set', async () => {
    const received: string[] = [];
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger(), {
      resolvePersona: () => ok('ai-therapist'),
    });
    connector.onMessage(async (event) => { received.push(event.content); });
    await connector.start();
    const ws = await connect(connector.port); clients.push(ws);
    ws.send(JSON.stringify({ type: 'auth', token: 'secret', clientId: 'eval-1', persona: 'ai-therapist' }));
    ws.send(JSON.stringify({ type: 'message', content: 'immediate' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toEqual(['immediate']);
  });

  it('reconnect with same persona is confirmed again', async () => {
    let calls = 0;
    connector = new TerminalConnector({ port: 0, token: 'secret' }, 't', silentLogger(), {
      resolvePersona: () => { calls++; return ok('ai-therapist'); },
    });
    await connector.start();
    const ws1 = await connect(connector.port); clients.push(ws1);
    expect(await auth(ws1, 'ai-therapist')).toEqual({ type: 'auth_ok', persona: 'ai-therapist' });
    ws1.close();
    const ws2 = await connect(connector.port); clients.push(ws2);
    expect(await auth(ws2, 'ai-therapist')).toEqual({ type: 'auth_ok', persona: 'ai-therapist' });
    expect(calls).toBe(2);
  });
});
