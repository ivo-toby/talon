import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ok } from 'neverthrow';
import pino from 'pino';
import { RunRegistry, type ActiveRunInfo } from '../../../src/daemon/run-registry.js';
import {
  NOTHING_RUNNING_REPLY,
  RunStopService,
  STOPPED_REPLY,
  StopCommandHandler,
} from '../../../src/daemon/run-stop.js';
import type { InboundEvent } from '../../../src/channels/channel-types.js';

function info(overrides: Partial<ActiveRunInfo> = {}): ActiveRunInfo {
  return {
    runId: 'run-1',
    threadId: 'thread-1',
    queueItemId: 'qi-1',
    personaId: 'p-1',
    personaName: 'assistant',
    provider: 'claude-code',
    kind: 'foreground',
    a2aTaskId: null,
    startedAt: 1_000,
    ...overrides,
  };
}

function event(overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    channelType: 'telegram',
    channelName: 'tg',
    externalThreadId: '12345',
    senderId: 'user-1',
    idempotencyKey: 'k1',
    content: '/stop',
    timestamp: 0,
    ...overrides,
  };
}

describe('RunStopService', () => {
  let registry: RunRegistry;
  let auditLogger: { logRunCancel: ReturnType<typeof vi.fn> };
  let mapper: { cancelTask: ReturnType<typeof vi.fn> };
  let service: RunStopService;

  beforeEach(() => {
    registry = new RunRegistry();
    auditLogger = { logRunCancel: vi.fn() };
    mapper = { cancelTask: vi.fn().mockReturnValue(ok(true)) };
    service = new RunStopService({
      registry,
      auditLogger: auditLogger as never,
      logger: pino({ level: 'silent' }),
      getA2ATaskMapper: () => mapper as never,
    });
  });

  it('stopThread aborts only the foreground runs of that thread and audits it', () => {
    const fg = registry.register(info());
    const a2a = registry.register(info({ runId: 'run-a2a', kind: 'a2a', a2aTaskId: 't1' }));
    const other = registry.register(info({ runId: 'run-other', threadId: 'thread-2' }));

    const stopped = service.stopThread('thread-1', {
      source: 'chat',
      requestedBy: 'user-1',
      channelName: 'tg',
    });

    expect(stopped.map((r) => r.runId)).toEqual(['run-1']);
    expect(fg.signal.aborted).toBe(true);
    expect(a2a.signal.aborted).toBe(false);
    expect(other.signal.aborted).toBe(false);
    expect(auditLogger.logRunCancel).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'run.cancel',
        threadId: 'thread-1',
        runId: 'run-1',
        details: expect.objectContaining({
          source: 'chat',
          requestedBy: 'user-1',
          channelName: 'tg',
          stoppedRunIds: ['run-1'],
          outcome: 'stopped',
        }),
      }),
    );
  });

  it('stopThread with nothing running still audits the request', () => {
    expect(service.stopThread(null, { source: 'chat', requestedBy: 'user-1' })).toEqual([]);
    expect(auditLogger.logRunCancel).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ outcome: 'nothing_running' }) }),
    );
  });

  it('stopRun aborts a foreground run by run ID', () => {
    const registration = registry.register(info());
    const result = service.stopRun('run-1', { source: 'cli', requestedBy: 'talonctl' });
    expect(result).toMatchObject({ found: true, stopped: true });
    expect(registration.reason()).toMatchObject({
      kind: 'stopped',
      source: 'cli',
      requestedBy: 'talonctl',
    });
  });

  it('stopRun cancels the A2A task of an A2A run instead of aborting it directly', () => {
    registry.register(info({ runId: 'run-a2a', kind: 'a2a', a2aTaskId: 't1' }));
    const result = service.stopRun('run-a2a', { source: 'cli', requestedBy: 'talonctl' });
    expect(result.stopped).toBe(true);
    expect(mapper.cancelTask).toHaveBeenCalledWith('t1', 'stopped via cli', { wakeCaller: true });
  });

  it('passes the hard-stop cutoff (newest inbound message) with the stop', () => {
    const latest = vi.fn().mockReturnValue(4_242);
    const withCutoff = new RunStopService({
      registry,
      auditLogger: auditLogger as never,
      logger: pino({ level: 'silent' }),
      getA2ATaskMapper: () => null,
      latestInboundMessageAt: latest,
    });
    const viaThread = registry.register(info());
    withCutoff.stopThread('thread-1', { source: 'chat', requestedBy: 'u' });
    expect(latest).toHaveBeenCalledWith('thread-1');
    expect(viaThread.reason()).toMatchObject({ sweepUntil: 4_242 });

    const viaRun = registry.register(info({ runId: 'run-9' }));
    withCutoff.stopRun('run-9', { source: 'cli', requestedBy: 'talonctl' });
    expect(viaRun.reason()).toMatchObject({ sweepUntil: 4_242 });

    // Without a lookup the cutoff is null: only steered messages are dropped.
    const plain = registry.register(info({ runId: 'run-10', threadId: 'thread-3' }));
    service.stopThread('thread-3', { source: 'chat', requestedBy: 'u' });
    expect(plain.reason()).toMatchObject({ sweepUntil: null });
  });

  it('stopRun reports an unknown run', () => {
    expect(service.stopRun('nope', { source: 'cli', requestedBy: 'talonctl' })).toEqual({
      found: false,
      stopped: false,
      run: null,
    });
  });
});

describe('StopCommandHandler', () => {
  let registry: RunRegistry;
  let send: ReturnType<typeof vi.fn>;
  let handler: StopCommandHandler;

  beforeEach(() => {
    registry = new RunRegistry();
    send = vi.fn().mockResolvedValue(ok(undefined));
    const stopService = new RunStopService({
      registry,
      auditLogger: { logRunCancel: vi.fn() } as never,
      logger: pino({ level: 'silent' }),
      getA2ATaskMapper: () => null,
    });
    handler = new StopCommandHandler({
      stopService,
      channelRegistry: { get: vi.fn().mockReturnValue({ send }) } as never,
      logger: pino({ level: 'silent' }),
    });
  });

  it('stops the running run of the thread and confirms', async () => {
    const registration = registry.register(info());
    const outcome = await handler.handle({ event: event(), channelId: 'c1', threadId: 'thread-1' });
    expect(outcome).toBe('handled');
    expect(registration.signal.aborted).toBe(true);
    expect(send).toHaveBeenCalledWith('12345', { body: STOPPED_REPLY });
  });

  it('answers "Nothing is running." when no run is in flight', async () => {
    const outcome = await handler.handle({
      event: event({ content: '/cancel' }),
      channelId: 'c1',
      threadId: null,
    });
    expect(outcome).toBe('handled');
    expect(send).toHaveBeenCalledWith('12345', { body: NOTHING_RUNNING_REPLY });
  });

  it('ignores a redelivered stop command (same delivery key)', async () => {
    const first = registry.register(info());
    await handler.handle({ event: event({ idempotencyKey: 'upd-7' }), channelId: 'c1', threadId: 'thread-1' });
    expect(first.signal.aborted).toBe(true);
    first.unregister();

    // A later run must not be stopped by a redelivery of the same update.
    const later = registry.register(info({ runId: 'run-2' }));
    expect(
      await handler.handle({ event: event({ idempotencyKey: 'upd-7' }), channelId: 'c1', threadId: 'thread-1' }),
    ).toBe('handled');
    expect(later.signal.aborted).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stops a run from a Slack-style message that mentions the bot', async () => {
    const registration = registry.register(info());
    await handler.handle({ event: event({ content: '<@U0BOT> /stop', idempotencyKey: 'k-slack' }), channelId: 'c1', threadId: 'thread-1' });
    expect(registration.signal.aborted).toBe(true);
  });

  it('passes other messages and stop commands with attachments', async () => {
    registry.register(info());
    expect(
      await handler.handle({
        event: event({ content: 'please stop' }),
        channelId: 'c1',
        threadId: 'thread-1',
      }),
    ).toBe('pass');
    expect(
      await handler.handle({
        event: event({ attachments: [{} as never] }),
        channelId: 'c1',
        threadId: 'thread-1',
      }),
    ).toBe('pass');
    expect(registry.list()[0]).toBeDefined();
    expect(send).not.toHaveBeenCalled();
  });
});
