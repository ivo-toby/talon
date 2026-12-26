import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import pino from 'pino';
import WebSocket from 'ws';
import { ChannelRepository } from '../../../../../src/core/database/repositories/channel-repository.js';
import { PersonaRepository } from '../../../../../src/core/database/repositories/persona-repository.js';
import { BindingRepository } from '../../../../../src/core/database/repositories/binding-repository.js';
import { ThreadRepository } from '../../../../../src/core/database/repositories/thread-repository.js';
import { ChannelRouter } from '../../../../../src/channels/channel-router.js';
import { TerminalConnector } from '../../../../../src/channels/connectors/terminal/terminal-connector.js';
import { createTerminalPersonaResolver } from '../../../../../src/channels/connectors/terminal/persona-selection.js';
import { createTestDb, uuid } from '../../../core/database/repositories/helpers.js';

const logger = pino({ level: 'silent' });

describe('terminal --persona end-to-end routing', () => {
  let db: Database.Database;
  let connector: TerminalConnector;
  const clients: WebSocket[] = [];
  afterEach(async () => {
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.close();
    if (connector) await connector.stop();
    db?.close();
  });

  it('first message in a new thread resolves to the requested persona', async () => {
    db = createTestDb();
    const channelRepo = new ChannelRepository(db);
    const channelId = uuid();
    channelRepo.insert({ id: channelId, type: 'terminal', name: 'terminal', config: '{}', credentials_ref: null, enabled: 1 });
    const personaRepo = new PersonaRepository(db);
    const defaultId = uuid();
    const therapistId = uuid();
    for (const [id, name] of [[defaultId, 'assistant'], [therapistId, 'ai-therapist']] as const) {
      personaRepo.insert({ id, name, model: 'm', system_prompt_file: null, skills: '[]', capabilities: '{}', mounts: '[]', max_concurrent: null });
    }
    const bindingRepo = new BindingRepository(db);
    bindingRepo.insert({ id: uuid(), channel_id: channelId, thread_id: null, persona_id: defaultId, is_default: 1 });
    const threadRepo = new ThreadRepository(db);
    const router = new ChannelRouter(bindingRepo, logger);

    connector = new TerminalConnector({ port: 0, token: 'secret' }, 'terminal', logger, {
      resolvePersona: createTerminalPersonaResolver({ channelId, personaRepo, bindingRepo, threadRepo, logger }),
    });

    const resolved: string[] = [];
    connector.onMessage(async (event) => {
      const thread = threadRepo.findByExternalId(channelId, event.externalThreadId)._unsafeUnwrap()!;
      resolved.push(router.resolvePersona(channelId, thread!.id)._unsafeUnwrap()!);
    });
    await connector.start();

    const ws = new WebSocket(`ws://127.0.0.1:${connector.port}`);
    clients.push(ws);
    await new Promise<void>((r) => ws.on('open', () => r()));
    const authResp = new Promise<Record<string, unknown>>((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
    ws.send(JSON.stringify({ type: 'auth', token: 'secret', clientId: 'eval-1', persona: 'ai-therapist' }));
    expect(await authResp).toEqual({ type: 'auth_ok', persona: 'ai-therapist' });

    ws.send(JSON.stringify({ type: 'message', content: 'hello' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toEqual([therapistId]);
    // Channel default untouched.
    expect(bindingRepo.findDefaultForChannel(channelId)._unsafeUnwrap()!.persona_id).toBe(defaultId);
  });
});
