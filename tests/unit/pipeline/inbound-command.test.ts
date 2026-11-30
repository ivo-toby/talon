import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ok, err } from 'neverthrow';
import pino from 'pino';
import { MessagePipeline } from '../../../src/pipeline/message-pipeline.js';
import {
  InboundCommandChain,
  type InboundCommandContext,
  type InboundCommandHandler,
} from '../../../src/pipeline/inbound-commands.js';
import { ScriptApprovalCommandHandler } from '../../../src/scripts/inbound-approval-command.js';
import type { ScriptService } from '../../../src/scripts/service.js';
import type { InboundEvent } from '../../../src/channels/channel-types.js';

function makeEvent(overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    channelType: 'telegram',
    channelName: 'test-bot',
    externalThreadId: 'ext-1',
    senderId: 'user-1',
    idempotencyKey: 'key-1',
    content: '/approve ABC123',
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

function context(event: InboundEvent = makeEvent()): InboundCommandContext {
  return { event, channelId: 'chan-1', threadId: null };
}

// ---------------------------------------------------------------------------
// InboundCommandChain
// ---------------------------------------------------------------------------

describe('InboundCommandChain', () => {
  it('passes with no handlers', async () => {
    await expect(new InboundCommandChain().handle(context())).resolves.toBe('pass');
  });

  it('runs handlers in order and stops at the first that handles', async () => {
    const first = vi.fn().mockResolvedValue('pass');
    const second = vi.fn().mockResolvedValue('handled');
    const third = vi.fn().mockResolvedValue('handled');
    const chain = new InboundCommandChain([{ handle: first }, { handle: second }]);
    chain.append({ handle: third });

    await expect(chain.handle(context())).resolves.toBe('handled');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
  });

  it('append adds a handler after the existing ones', async () => {
    const order: string[] = [];
    const chain = new InboundCommandChain([{ handle: async () => (order.push('a'), 'pass') }]);
    chain.append({ handle: async () => (order.push('b'), 'handled') });
    await expect(chain.handle(context())).resolves.toBe('handled');
    expect(order).toEqual(['a', 'b']);
  });

  it('does not copy-share the constructor array', async () => {
    const handlers: InboundCommandHandler[] = [];
    const chain = new InboundCommandChain(handlers);
    chain.append({ handle: vi.fn().mockResolvedValue('handled') });
    expect(handlers).toHaveLength(0);
  });

  it('skips a handler whose matches is false without calling handle', async () => {
    const handle = vi.fn().mockResolvedValue('handled');
    const chain = new InboundCommandChain([{ matches: () => false, handle }]);
    await expect(chain.handle(context())).resolves.toBe('pass');
    expect(handle).not.toHaveBeenCalled();
  });

  it('treats a throwing matches as false', async () => {
    const handle = vi.fn().mockResolvedValue('handled');
    const chain = new InboundCommandChain([
      {
        matches: () => {
          throw new Error('boom');
        },
        handle,
      },
    ]);
    await expect(chain.handle(context())).resolves.toBe('pass');
    expect(handle).not.toHaveBeenCalled();
  });

  it('calls handle when matches is true', async () => {
    const handle = vi.fn().mockResolvedValue('handled');
    const chain = new InboundCommandChain([{ matches: () => true, handle }]);
    const ctx = context();
    await expect(chain.handle(ctx)).resolves.toBe('handled');
    expect(handle).toHaveBeenCalledWith(ctx);
  });
});

// ---------------------------------------------------------------------------
// ScriptApprovalCommandHandler
// ---------------------------------------------------------------------------

function approvalSetup() {
  const logger = pino({ level: 'silent' });
  const warn = vi.spyOn(logger, 'warn');
  const error = vi.spyOn(logger, 'error');
  const matchesInbound = vi.fn<ScriptService['matchesInbound']>(() => true);
  const handleInbound = vi.fn<ScriptService['handleInbound']>();
  const send = vi.fn(async (_thread: string, _msg: { body: string }) =>
    ok<unknown, Error>(undefined),
  );
  const connectors = new Map<string, { send: typeof send }>([['test-bot', { send }]]);
  const channelRegistry = { get: vi.fn((name: string) => connectors.get(name)) };
  const handler = new ScriptApprovalCommandHandler({
    service: { matchesInbound, handleInbound },
    channelRegistry: channelRegistry as never,
    logger,
  });
  return { handler, matchesInbound, handleInbound, send, connectors, warn, error };
}

describe('ScriptApprovalCommandHandler', () => {
  let s: ReturnType<typeof approvalSetup>;
  beforeEach(() => {
    s = approvalSetup();
  });

  it('matches through the script service', () => {
    const event = makeEvent();
    expect(s.handler.matches(context(event))).toBe(true);
    expect(s.matchesInbound).toHaveBeenCalledWith(event);
    s.matchesInbound.mockReturnValue(false);
    expect(s.handler.matches(context(event))).toBe(false);
  });

  it('treats a throwing matcher as no match and logs without content', () => {
    s.matchesInbound.mockImplementation(() => {
      throw new Error('boom ABC123');
    });
    expect(s.handler.matches(context())).toBe(false);
    expect(s.error).toHaveBeenCalled();
    expect(JSON.stringify(s.error.mock.calls)).not.toContain('ABC123');
  });

  it('sends the reply through the channel registry and handles the event', async () => {
    s.handleInbound.mockResolvedValue({ reply: 'Approved.' });
    await expect(s.handler.handle(context())).resolves.toBe('handled');
    expect(s.send).toHaveBeenCalledWith('ext-1', { body: 'Approved.' });
  });

  it('handles silently when the service returns an object with no reply', async () => {
    s.handleInbound.mockResolvedValue({});
    await expect(s.handler.handle(context())).resolves.toBe('handled');
    expect(s.send).not.toHaveBeenCalled();
  });

  it('passes when the service returns undefined', async () => {
    s.handleInbound.mockResolvedValue(undefined);
    await expect(s.handler.handle(context())).resolves.toBe('pass');
    expect(s.send).not.toHaveBeenCalled();
  });

  it('passes when the service rejects, and logs without content', async () => {
    s.handleInbound.mockRejectedValue(new Error('boom ABC123'));
    await expect(s.handler.handle(context())).resolves.toBe('pass');
    expect(s.error).toHaveBeenCalled();
    expect(JSON.stringify(s.error.mock.calls)).not.toContain('ABC123');
  });

  it('still handles when the send fails, throws, or the connector is missing', async () => {
    s.handleInbound.mockResolvedValue({ reply: 'Approved.' });
    s.send.mockResolvedValueOnce(err(new Error('down')));
    await expect(s.handler.handle(context())).resolves.toBe('handled');
    s.send.mockRejectedValueOnce(new Error('x'));
    await expect(s.handler.handle(context())).resolves.toBe('handled');
    await expect(s.handler.handle(context(makeEvent({ channelName: 'gone' })))).resolves.toBe(
      'handled',
    );
    expect(s.warn).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// MessagePipeline with the approval handler in the chain
// ---------------------------------------------------------------------------

function pipelineSetup(options: { withApprovals?: boolean; thread?: { id: string } | null } = {}) {
  const messageRepo = {
    insert: vi.fn(() => ok({})),
    existsByIdempotencyKey: vi.fn(() => false),
  };
  const thread = options.thread === undefined ? { id: 'thread-1' } : options.thread;
  const threadRepo = {
    findByExternalId: vi.fn(() => ok(thread)),
    insert: vi.fn(() => ok({})),
  };
  const channelRepo = { findByName: vi.fn(() => ok({ id: 'chan-1' })) };
  const queueManager = { enqueue: vi.fn(() => ok({ id: 'q1' })) };
  const router = { resolvePersona: vi.fn(() => ok('persona-1')) };
  const auditLogger = { logChannelSend: vi.fn() };
  const logger = pino({ level: 'silent' });
  // Stands in for the `/stop` handler: no `matches`, always awaited.
  const stop = vi.fn(async () => 'pass' as const);
  const chain = new InboundCommandChain([{ handle: stop }]);
  const pipeline = new MessagePipeline(
    messageRepo as never,
    threadRepo as never,
    channelRepo as never,
    queueManager as never,
    router as never,
    auditLogger as never,
    logger,
    null,
    null,
    chain,
  );
  const approvals = approvalSetup();
  if (options.withApprovals !== false) chain.append(approvals.handler);
  return { pipeline, chain, messageRepo, threadRepo, queueManager, approvals };
}

/** Microtask turns until the message is persisted; a measure of the awaits on the path. */
async function turnsUntilInsert(
  p: ReturnType<typeof pipelineSetup>,
  event: InboundEvent,
): Promise<number> {
  const done = p.pipeline.handleInboundEvent(event);
  let turns = 0;
  while (p.messageRepo.insert.mock.calls.length === 0 && turns < 100) {
    await Promise.resolve();
    turns++;
  }
  await done;
  return turns;
}

describe('MessagePipeline script approvals through the command chain', () => {
  it('answers an approval with "command" and persists and enqueues nothing', async () => {
    const p = pipelineSetup();
    p.approvals.handleInbound.mockResolvedValue({ reply: 'Approved.' });
    const result = await p.pipeline.handleInboundEvent(makeEvent());
    expect(result._unsafeUnwrap()).toBe('command');
    expect(p.approvals.send).toHaveBeenCalledWith('ext-1', { body: 'Approved.' });
    expect(p.messageRepo.insert).not.toHaveBeenCalled();
    expect(p.queueManager.enqueue).not.toHaveBeenCalled();
  });

  it('works without a thread and never creates one', async () => {
    const p = pipelineSetup({ thread: null });
    p.approvals.handleInbound.mockResolvedValue({ reply: 'Approved.' });
    const result = await p.pipeline.handleInboundEvent(makeEvent());
    expect(result._unsafeUnwrap()).toBe('command');
    expect(p.approvals.handleInbound).toHaveBeenCalledTimes(1);
    expect(p.threadRepo.insert).not.toHaveBeenCalled();
    expect(p.messageRepo.insert).not.toHaveBeenCalled();
  });

  it('continues as a normal message when the service fails', async () => {
    const p = pipelineSetup();
    p.approvals.handleInbound.mockRejectedValue(new Error('boom'));
    const result = await p.pipeline.handleInboundEvent(makeEvent());
    expect(result._unsafeUnwrap()).toBe('enqueued');
    expect(p.queueManager.enqueue).toHaveBeenCalled();
  });

  it('continues as a normal message when the service declines', async () => {
    const p = pipelineSetup();
    p.approvals.handleInbound.mockResolvedValue(undefined);
    const result = await p.pipeline.handleInboundEvent(makeEvent({ content: '/help me' }));
    expect(result._unsafeUnwrap()).toBe('enqueued');
  });

  it('consumes an event with an attachment whose caption is a command', async () => {
    const p = pipelineSetup();
    p.approvals.handleInbound.mockResolvedValue({ reply: 'Approved.' });
    const event = makeEvent({ attachments: [{ kind: 'image', mimeType: 'image/png' }] } as never);
    const result = await p.pipeline.handleInboundEvent(event);
    expect(result._unsafeUnwrap()).toBe('command');
    expect(p.approvals.handleInbound).toHaveBeenCalledWith(event);
    expect(p.queueManager.enqueue).not.toHaveBeenCalled();
  });

  it('offers a long message and one without a leading slash to the matcher', async () => {
    const p = pipelineSetup();
    p.approvals.matchesInbound.mockReturnValue(false);
    const long = makeEvent({ content: 'quote ' + 'a'.repeat(5000) });
    const plain = makeEvent({ content: 'hello /approve X' });
    await p.pipeline.handleInboundEvent(long);
    await p.pipeline.handleInboundEvent(plain);
    expect(p.approvals.matchesInbound).toHaveBeenCalledWith(long);
    expect(p.approvals.matchesInbound).toHaveBeenCalledWith(plain);
    expect(p.approvals.handleInbound).not.toHaveBeenCalled();
  });

  it('never offers a reaction event', async () => {
    const p = pipelineSetup();
    const event = makeEvent({ reaction: { emoji: '👍', targetMessageId: 'm1' } } as never);
    await p.pipeline.handleInboundEvent(event);
    expect(p.approvals.matchesInbound).not.toHaveBeenCalled();
    expect(p.approvals.handleInbound).not.toHaveBeenCalled();
  });

  it('a non-matching message pays no await beyond what the chain already costs', async () => {
    const without = pipelineSetup({ withApprovals: false });
    const withApprovals = pipelineSetup();
    withApprovals.approvals.matchesInbound.mockReturnValue(false);
    const event = makeEvent({ content: 'plain text' });

    const baseline = await turnsUntilInsert(without, event);
    const measured = await turnsUntilInsert(withApprovals, event);

    expect(measured).toBe(baseline);
    expect(withApprovals.approvals.matchesInbound).toHaveBeenCalled();
  });
});
