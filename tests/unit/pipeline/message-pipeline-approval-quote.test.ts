/**
 * MessagePipeline — a native reply that quotes an approval message must not
 * carry the approval code to the agent. The quote is redacted, the code stays valid.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { ok } from 'neverthrow';
import pino from 'pino';
import { MessagePipeline } from '../../../src/pipeline/message-pipeline.js';
import { MessageRepository } from '../../../src/core/database/repositories/message-repository.js';
import { ThreadRepository } from '../../../src/core/database/repositories/thread-repository.js';
import { ChannelRepository } from '../../../src/core/database/repositories/channel-repository.js';
import { MessageRefRepository } from '../../../src/core/database/repositories/message-ref-repository.js';
import { ScriptRepository } from '../../../src/core/database/repositories/script-repository.js';
import { PersonaRepository } from '../../../src/core/database/repositories/persona-repository.js';
import { createApprovalService, type ApprovalService } from '../../../src/scripts/approval.js';
import type { ChannelRouter } from '../../../src/channels/channel-router.js';
import type { QueueManager } from '../../../src/queue/queue-manager.js';
import type { AuditLogger } from '../../../src/core/logging/audit-logger.js';
import type { InboundEvent } from '../../../src/channels/channel-types.js';
import { createTestDb, uuid } from '../core/database/repositories/helpers.js';

const CHANNEL_NAME = 'tg-main';
const CHAT = '-100123';

describe('MessagePipeline — approval message quotes', () => {
  let db: Database.Database;
  let messages: MessageRepository;
  let refs: MessageRefRepository;
  let approval: ApprovalService;
  let enqueue: ReturnType<typeof vi.fn>;
  let pipeline: MessagePipeline;
  let counter: number;
  let code: string;
  let sendReply: ReturnType<typeof vi.fn>;

  function makeEvent(overrides: Partial<InboundEvent> = {}): InboundEvent {
    counter += 1;
    return {
      channelType: 'telegram',
      channelName: CHANNEL_NAME,
      externalThreadId: CHAT,
      senderId: 'alice',
      idempotencyKey: `update-${counter}`,
      content: 'hello',
      timestamp: 1_700_000_000_000,
      ...overrides,
    };
  }

  function enqueuedContent(): string {
    const payload = enqueue.mock.calls.at(-1)?.[2] as { content: string };
    return payload.content;
  }

  beforeEach(() => {
    db = createTestDb();
    messages = new MessageRepository(db);
    refs = new MessageRefRepository(db);
    new ChannelRepository(db).insert({
      id: uuid(),
      type: 'telegram',
      name: CHANNEL_NAME,
      config: '{}',
      credentials_ref: null,
      enabled: 1,
    });
    const repo = new ScriptRepository(db);
    const personaId = uuid();
    new PersonaRepository(db)
      .insert({
        id: personaId,
        name: `p-${personaId}`,
        model: 'm',
        system_prompt_file: null,
        skills: '[]',
        capabilities: '{}',
        mounts: '[]',
        max_concurrent: null,
      })
      ._unsafeUnwrap();
    const script = repo.upsertScript(personaId, 'daily', uuid())._unsafeUnwrap();
    const version = repo
      .insertVersion({
        id: uuid(),
        scriptId: script.id,
        contentHash: 'h',
        manifest: JSON.stringify({ name: 'daily', personaId, tools: [] }),
        threadId: null,
      })
      ._unsafeUnwrap();
    repo.setVersionState(version.id, ['draft'], 'tested')._unsafeUnwrap();
    approval = createApprovalService({
      hashKey: Buffer.alloc(32, 7),
      repo,
      ttlMinutes: 30,
      logger: pino({ level: 'silent' }),
    })._unsafeUnwrap();
    code = approval
      .request({ versionId: version.id, channelName: CHANNEL_NAME, externalThreadId: CHAT })
      ._unsafeUnwrap().code;

    counter = 0;
    enqueue = vi.fn().mockReturnValue(ok({ id: 'queue-item-1' }));
    sendReply = vi.fn().mockResolvedValue(ok(undefined));
    pipeline = new MessagePipeline(
      messages,
      new ThreadRepository(db),
      new ChannelRepository(db),
      { enqueue } as unknown as QueueManager,
      { resolvePersona: vi.fn().mockReturnValue(ok('persona-1')) } as unknown as ChannelRouter,
      { logChannelSend: vi.fn() } as unknown as AuditLogger,
      pino({ level: 'silent' }),
      null,
      refs,
    );
    pipeline.setInboundCommandHandler(
      {
        matches: (event) => approval.classify(event) !== 'none',
        handle: async (event) => {
          const parsed = approval.parseCommand(String(event.content));
          if (parsed === undefined) return { reply: 'nope' };
          const decided = approval.decide({
            ...parsed,
            channelName: event.channelName,
            externalThreadId: event.externalThreadId,
          });
          return { reply: decided.isOk() ? 'approved' : 'failed' };
        },
        quoteHoldsCode: (event, text) =>
          approval.holdsOpenCode({
            channelName: event.channelName,
            externalThreadId: event.externalThreadId,
            content: text,
          }),
      },
      sendReply,
    );
  });

  it('redacts a quoted approval message, and the code still approves', async () => {
    const quote = `The agent wants to run script daily now. /approve ${code} /reject ${code}`;
    const result = await pipeline.handleInboundEvent(
      makeEvent({ content: 'ok, go ahead', replyTo: { externalMessageId: '77', fromSelf: true, text: quote } }),
    );
    expect(result._unsafeUnwrap()).toBe('enqueued');

    const queued = enqueuedContent();
    expect(queued).toContain('[approval message]');
    expect(queued).toContain('ok, go ahead');
    expect(queued).not.toContain(code);

    const stored = db.prepare('SELECT content FROM messages').all() as { content: string }[];
    expect(stored.map((r) => r.content).join('\n')).not.toContain(code);
    const excerpts = db.prepare('SELECT excerpt FROM message_refs').all() as { excerpt: string }[];
    expect(excerpts.map((r) => r.excerpt).join('\n')).not.toContain(code);

    const decision = await pipeline.handleInboundEvent(makeEvent({ content: `/approve ${code}` }));
    expect(decision._unsafeUnwrap()).toBe('ignored');
    expect(sendReply).toHaveBeenCalledWith(CHANNEL_NAME, CHAT, 'approved');
  });

  it('redacts a quote of one part of a split approval message', async () => {
    await pipeline.handleInboundEvent(
      makeEvent({
        content: 'yes',
        replyTo: { externalMessageId: '78', fromSelf: true, text: `... part 2 of 2: ${code}` },
      }),
    );
    expect(enqueuedContent()).not.toContain(code);
    expect(enqueuedContent()).toContain('[approval message]');
  });

  it('leaves a quote without a code unchanged', async () => {
    await pipeline.handleInboundEvent(
      makeEvent({
        content: 'sure',
        replyTo: { externalMessageId: '79', fromSelf: true, text: 'Do you want a summary?' },
      }),
    );
    expect(enqueuedContent()).toContain('Do you want a summary?');
    expect(enqueuedContent()).not.toContain('[approval message]');
  });

  it('redacts a ledger excerpt of the quoted message when the connector sends no text', async () => {
    const threads = new ThreadRepository(db);
    const channel = new ChannelRepository(db).findByName(CHANNEL_NAME)._unsafeUnwrap()!;
    const thread = threads
      .insert({ id: uuid(), channel_id: channel.id, external_id: CHAT, metadata: '{}' })
      ._unsafeUnwrap();
    refs
      .record({
        thread_id: thread.id,
        external_id: '80',
        direction: 'outbound',
        text: `run it? /approve ${code}`,
      })
      ._unsafeUnwrap();
    await pipeline.handleInboundEvent(
      makeEvent({ content: 'yes', replyTo: { externalMessageId: '80' } }),
    );
    expect(enqueuedContent()).toContain('[approval message]');
    expect(enqueuedContent()).not.toContain(code);
  });
});
