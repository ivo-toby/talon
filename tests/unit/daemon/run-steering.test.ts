import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { RunRegistry, type ActiveRunInfo } from '../../../src/daemon/run-registry.js';
import {
  MAX_STEERED_MESSAGES_PER_RUN,
  RunSteeringService,
  SteeringInbox,
  frameSteeringMessage,
} from '../../../src/daemon/run-steering.js';
import type { SteeringOffer } from '../../../src/pipeline/steering.js';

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
    startedAt: 1,
    ...overrides,
  };
}

function offer(overrides: Partial<SteeringOffer> = {}): SteeringOffer {
  return {
    threadId: 'thread-1',
    personaId: 'p-1',
    queueItemId: 'qi-2',
    messageId: 'msg-2',
    content: 'oh wait, make that 2',
    ...overrides,
  };
}

describe('SteeringInbox', () => {
  it('rejects offers until the provider attaches and after it closes', () => {
    const inbox = new SteeringInbox();
    expect(inbox.offer(offer())).toBe(false);
    const deliver = vi.fn();
    inbox.attach(deliver);
    expect(inbox.offer(offer())).toBe(true);
    expect(deliver).toHaveBeenCalledWith({
      id: 'msg-2',
      content: frameSteeringMessage('oh wait, make that 2'),
    });
    inbox.close();
    expect(inbox.offer(offer({ messageId: 'msg-3' }))).toBe(false);
    inbox.attach(deliver);
    expect(inbox.isOpen).toBe(false);
  });

  it('tracks delivered and consumed offers separately; settling is left to the runner', () => {
    const inbox = new SteeringInbox();
    inbox.attach(vi.fn());
    inbox.offer(offer());
    inbox.offer(offer({ messageId: 'msg-3', queueItemId: 'qi-3' }));
    inbox.consumed('msg-2');
    inbox.consumed('unknown');
    expect(inbox.deliveredOffers().map((o) => o.messageId)).toEqual(['msg-2', 'msg-3']);
    expect(inbox.consumedOffers().map((o) => o.messageId)).toEqual(['msg-2']);
    expect([...inbox.heldQueueItemIds()]).toEqual(['qi-2', 'qi-3']);
  });

  it('marks consumed messages answered when a turn was delivered', () => {
    const inbox = new SteeringInbox();
    inbox.attach(vi.fn());
    inbox.offer(offer());
    inbox.offer(offer({ messageId: 'msg-3', queueItemId: 'qi-3' }));
    inbox.markAnswered();
    expect(inbox.answeredOffers()).toEqual([]);
    inbox.consumed('msg-2');
    inbox.markAnswered();
    inbox.consumed('msg-3');
    expect(inbox.answeredOffers().map((o) => o.messageId)).toEqual(['msg-2']);
  });

  it('does not count a message the provider failed to take, and ignores a repeated offer', () => {
    const inbox = new SteeringInbox();
    inbox.attach(() => {
      throw new Error('stdin closed');
    });
    expect(inbox.offer(offer())).toBe(false);
    expect(inbox.deliveredOffers()).toEqual([]);

    const ok = new SteeringInbox();
    const deliver = vi.fn();
    ok.attach(deliver);
    ok.offer(offer());
    expect(ok.offer(offer())).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('caps the messages per run', () => {
    const inbox = new SteeringInbox();
    inbox.attach(vi.fn());
    for (let i = 0; i < MAX_STEERED_MESSAGES_PER_RUN; i++) {
      expect(inbox.offer(offer({ messageId: `m${i}` }))).toBe(true);
    }
    expect(inbox.offer(offer({ messageId: 'one-too-many' }))).toBe(false);
  });

  it('frames the message so the model knows it arrived mid-run', () => {
    const framed = frameSteeringMessage('make that 2');
    expect(framed).toContain('while you were still working');
    expect(framed.endsWith('make that 2')).toBe(true);
  });
});

describe('RunRegistry.offerSteering', () => {
  function steerableRun(registry: RunRegistry, overrides: Partial<ActiveRunInfo> = {}) {
    const registration = registry.register(info(overrides));
    const deliver = vi.fn();
    const inbox = new SteeringInbox();
    inbox.attach(deliver);
    registration.setSteering(inbox);
    return { registration, deliver, inbox };
  }

  it('hands the message to the foreground run of the same thread and persona', () => {
    const registry = new RunRegistry();
    const { deliver } = steerableRun(registry);
    expect(registry.offerSteering(offer())).toBe(true);
    expect(deliver).toHaveBeenCalled();
  });

  it('never steers into another thread, persona, a non-foreground run, or a stopped run', () => {
    const registry = new RunRegistry();
    const other = steerableRun(registry, { runId: 'r-other', threadId: 'thread-2' });
    const persona = steerableRun(registry, { runId: 'r-persona', personaId: 'p-2' });
    const a2a = steerableRun(registry, { runId: 'r-a2a', kind: 'a2a', a2aTaskId: 't' });
    const stopped = steerableRun(registry, { runId: 'r-stopped' });
    registry.abortRun('r-stopped', { kind: 'stopped', source: 'chat', requestedBy: 'u' });

    expect(registry.offerSteering(offer())).toBe(false);
    for (const run of [other, persona, a2a, stopped]) expect(run.deliver).not.toHaveBeenCalled();
  });

  it('returns false for a run without a steering inbox', () => {
    const registry = new RunRegistry();
    registry.register(info());
    expect(registry.offerSteering(offer())).toBe(false);
  });
});

describe('RunSteeringService', () => {
  it('offers only while steering is enabled', () => {
    const registry = new RunRegistry();
    const registration = registry.register(info());
    const inbox = new SteeringInbox();
    inbox.attach(vi.fn());
    registration.setSteering(inbox);
    let enabled = false;
    const service = new RunSteeringService({
      registry,
      logger: pino({ level: 'silent' }),
      isEnabled: () => enabled,
    });
    expect(service.offer(offer())).toBe(false);
    enabled = true;
    expect(service.offer(offer())).toBe(true);
  });
});

describe('RunSteeringService order', () => {
  function setup(olderWaiting: string[]) {
    const registry = new RunRegistry();
    const registration = registry.register(info());
    const inbox = new SteeringInbox();
    const deliver = vi.fn();
    inbox.attach(deliver);
    registration.setSteering(inbox);
    const service = new RunSteeringService({
      registry,
      logger: pino({ level: 'silent' }),
      isEnabled: () => true,
      olderWaitingItems: () => olderWaiting,
    });
    return { service, deliver, inbox };
  }

  it('does not steer while an older message of the thread still waits (a photo before "use that one")', () => {
    const { service, deliver } = setup(['qi-photo']);
    expect(service.offer(offer())).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('refuses when the queue lookup failed', () => {
    const registry = new RunRegistry();
    const registration = registry.register(info());
    const inbox = new SteeringInbox();
    inbox.attach(vi.fn());
    registration.setSteering(inbox);
    const service = new RunSteeringService({
      registry,
      logger: pino({ level: 'silent' }),
      isEnabled: () => true,
      olderWaitingItems: () => null,
    });
    expect(service.offer(offer())).toBe(false);
  });

  it('older messages the run already holds do not block a later one', () => {
    const waiting: string[] = [];
    const { service, deliver } = setup(waiting);
    expect(service.offer(offer({ queueItemId: 'qi-2', messageId: 'msg-2' }))).toBe(true);
    // qi-2 is steered but still pending in the queue until the run ends.
    waiting.push('qi-2');
    expect(service.offer(offer({ queueItemId: 'qi-3', messageId: 'msg-3' }))).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(2);
  });
});
