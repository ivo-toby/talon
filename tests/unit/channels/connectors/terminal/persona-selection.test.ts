import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import pino from 'pino';
import { ChannelRepository } from '../../../../../src/core/database/repositories/channel-repository.js';
import { PersonaRepository } from '../../../../../src/core/database/repositories/persona-repository.js';
import { BindingRepository } from '../../../../../src/core/database/repositories/binding-repository.js';
import { ThreadRepository } from '../../../../../src/core/database/repositories/thread-repository.js';
import { createTerminalPersonaResolver } from '../../../../../src/channels/connectors/terminal/persona-selection.js';
import { createTestDb, uuid } from '../../../core/database/repositories/helpers.js';

const logger = pino({ level: 'silent' });

function seedPersona(repo: PersonaRepository, name: string): string {
  const id = uuid();
  repo.insert({
    id,
    name,
    model: 'm',
    system_prompt_file: null,
    skills: '[]',
    capabilities: '{}',
    mounts: '[]',
    max_concurrent: null,
  });
  return id;
}

describe('createTerminalPersonaResolver', () => {
  let db: Database.Database;
  let channelId: string;
  let defaultId: string;
  let therapistId: string;
  let otherId: string;
  let auditEntries: unknown[];

  beforeEach(() => {
    db = createTestDb();
    const channelRepo = new ChannelRepository(db);
    channelId = uuid();
    channelRepo.insert({
      id: channelId,
      type: 'terminal',
      name: 'terminal',
      config: '{}',
      credentials_ref: null,
      enabled: 1,
    });
    const personaRepo = new PersonaRepository(db);
    defaultId = seedPersona(personaRepo, 'assistant');
    therapistId = seedPersona(personaRepo, 'ai-therapist');
    otherId = seedPersona(personaRepo, 'coder');
    const bindingRepo = new BindingRepository(db);
    bindingRepo.insert({
      id: uuid(),
      channel_id: channelId,
      thread_id: null,
      persona_id: defaultId,
      is_default: 1,
    });
    auditEntries = [];
  });
  afterEach(() => db.close());

  function resolver() {
    return createTerminalPersonaResolver({
      channelId,
      personaRepo: new PersonaRepository(db),
      bindingRepo: new BindingRepository(db),
      threadRepo: new ThreadRepository(db),
      logger,
      auditLogger: { logTerminalPersonaSelection: (e: unknown) => auditEntries.push(e) },
    });
  }

  it('creates thread + runtime binding for valid persona, leaves default alone', async () => {
    const res = await resolver()('eval-1', 'ai-therapist');
    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap()).toBe('ai-therapist');
    const thread = new ThreadRepository(db).findByExternalId(channelId, 'eval-1')._unsafeUnwrap()!;
    expect(thread).not.toBeNull();
    const binding = new BindingRepository(db)
      .findByChannelAndThread(channelId, thread!.id)
      ._unsafeUnwrap()!;
    expect(binding.persona_id).toBe(therapistId);
    expect(binding.source).toBe('runtime');
    expect(
      new BindingRepository(db).findDefaultForChannel(channelId)._unsafeUnwrap()!.persona_id,
    ).toBe(defaultId);
    expect(auditEntries).toHaveLength(1);
  });

  it('rejects unknown persona and creates nothing', async () => {
    const res = await resolver()('eval-1', 'nope');
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toContain('unknown persona "nope"');
    expect(
      new ThreadRepository(db).findByExternalId(channelId, 'eval-1')._unsafeUnwrap(),
    ).toBeNull();
  });

  it('allows reconnect with same persona, rejects a different persona for same client-id', async () => {
    expect((await resolver()('eval-1', 'ai-therapist')).isOk()).toBe(true);
    expect((await resolver()('eval-1', 'ai-therapist')).isOk()).toBe(true);
    const res = await resolver()('eval-1', 'coder');
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toContain('already bound');
    expect(res._unsafeUnwrapErr()).toContain('different --client-id');
    expect(otherId).toBeTruthy();
  });

  it('rejects when a config binding exists for a different persona', async () => {
    const threadRepo = new ThreadRepository(db);
    const thread = threadRepo
      .insert({ id: uuid(), channel_id: channelId, external_id: 'eval-1', metadata: '{}' })
      ._unsafeUnwrap();
    new BindingRepository(db).insert({
      id: uuid(),
      channel_id: channelId,
      thread_id: thread.id,
      persona_id: otherId,
      is_default: 0,
      source: 'config',
    });
    const res = await resolver()('eval-1', 'ai-therapist');
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toContain('config');
  });

  it('allows config binding for the same persona', async () => {
    const threadRepo = new ThreadRepository(db);
    const thread = threadRepo
      .insert({ id: uuid(), channel_id: channelId, external_id: 'eval-1', metadata: '{}' })
      ._unsafeUnwrap();
    new BindingRepository(db).insert({
      id: uuid(),
      channel_id: channelId,
      thread_id: thread.id,
      persona_id: therapistId,
      is_default: 0,
      source: 'config',
    });
    expect((await resolver()('eval-1', 'ai-therapist')).isOk()).toBe(true);
  });

  it('refuses a persona that is in the DB but not currently loaded', async () => {
    const res = await createTerminalPersonaResolver({
      channelId,
      personaRepo: new PersonaRepository(db),
      bindingRepo: new BindingRepository(db),
      threadRepo: new ThreadRepository(db),
      logger,
      isPersonaLoaded: () => false,
    })('eval-1', 'ai-therapist');
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toContain('not currently loaded');
    expect(
      new ThreadRepository(db).findByExternalId(channelId, 'eval-1')._unsafeUnwrap(),
    ).toBeNull();
  });

  it('refuses to bind a thread that already chatted via the channel default', async () => {
    const threadRepo = new ThreadRepository(db);
    const thread = threadRepo
      .insert({ id: uuid(), channel_id: channelId, external_id: 'eval-1', metadata: '{}' })
      ._unsafeUnwrap();
    const { MessageRepository } =
      await import('../../../../../src/core/database/repositories/message-repository.js');
    new MessageRepository(db).insert({
      id: uuid(),
      thread_id: thread.id,
      direction: 'inbound',
      content: 'hi',
      idempotency_key: 'k1',
      provider_id: null,
      run_id: null,
    });
    const res = await createTerminalPersonaResolver({
      channelId,
      personaRepo: new PersonaRepository(db),
      bindingRepo: new BindingRepository(db),
      threadRepo,
      messageRepo: new MessageRepository(db),
      logger,
    })('eval-1', 'ai-therapist');
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toContain('already has a conversation');
    // Binding to the channel default itself stays allowed.
    const okRes = await createTerminalPersonaResolver({
      channelId,
      personaRepo: new PersonaRepository(db),
      bindingRepo: new BindingRepository(db),
      threadRepo,
      messageRepo: new MessageRepository(db),
      logger,
    })('eval-1', 'assistant');
    expect(okRes.isOk()).toBe(true);
  });

  it('refuses the current default when the thread already has runs from another persona', async () => {
    const { RunRepository } = await import('../../../../../src/core/database/repositories/run-repository.js');
    const threadRepo = new ThreadRepository(db);
    const thread = threadRepo.insert({ id: uuid(), channel_id: channelId, external_id: 't1', metadata: '{}' })._unsafeUnwrap();
    const runRepo = new RunRepository(db);
    runRepo.insert({ id: uuid(), thread_id: thread.id, persona_id: therapistId, provider_name: 'p', status: 'completed', sandbox_id: null, session_id: null, parent_run_id: null, queue_item_id: null, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, error: null, started_at: null, ended_at: null });
    const res = createTerminalPersonaResolver({
      channelId, personaRepo: new PersonaRepository(db), bindingRepo: new BindingRepository(db),
      threadRepo, runRepo, logger,
    })('t1', 'assistant');
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toContain('runs from another persona');
    // Requesting the persona that wrote the runs is fine.
    expect(createTerminalPersonaResolver({
      channelId, personaRepo: new PersonaRepository(db), bindingRepo: new BindingRepository(db),
      threadRepo, runRepo, logger,
    })('t1', 'ai-therapist').isOk()).toBe(true);
  });

  it('does not touch a second client', async () => {
    await resolver()('eval-1', 'ai-therapist');
    expect(
      new ThreadRepository(db).findByExternalId(channelId, 'other-client')._unsafeUnwrap(),
    ).toBeNull();
    expect((await resolver()('other-client', 'coder')).isOk()).toBe(true);
  });
});
