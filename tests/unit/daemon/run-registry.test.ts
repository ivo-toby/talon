import { describe, it, expect } from 'vitest';
import { RunRegistry, type ActiveRunInfo } from '../../../src/daemon/run-registry.js';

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

describe('RunRegistry', () => {
  it('lists runs oldest first and per thread', () => {
    const registry = new RunRegistry();
    registry.register(info({ runId: 'b', startedAt: 2 }));
    registry.register(info({ runId: 'a', startedAt: 1 }));
    registry.register(info({ runId: 'c', threadId: 'thread-2', startedAt: 3 }));
    expect(registry.list().map((r) => r.runId)).toEqual(['a', 'b', 'c']);
    expect(registry.forThread('thread-1').map((r) => r.runId)).toEqual(['a', 'b']);
    expect(registry.get('c')?.threadId).toBe('thread-2');
    expect(registry.get('missing')).toBeNull();
  });

  it('aborting fires the signal once and keeps the first reason', () => {
    const registry = new RunRegistry();
    const registration = registry.register(info());
    expect(registration.reason()).toBeNull();
    expect(registry.abortRun('run-1', { kind: 'stopped', source: 'chat', requestedBy: 'u1' })).toBe(
      true,
    );
    expect(registration.signal.aborted).toBe(true);
    expect(registry.abortRun('run-1', { kind: 'a2a-canceled' })).toBe(false);
    expect(registration.reason()).toMatchObject({ kind: 'stopped', source: 'chat', requestedBy: 'u1' });
    // The stop time is stamped so the hard stop knows which messages to drop.
    expect((registration.reason() as { requestedAt?: number }).requestedAt).toEqual(expect.any(Number));
    expect(registry.abortRun('missing', { kind: 'a2a-canceled' })).toBe(false);
  });

  it('finds and aborts A2A runs by task ID', () => {
    const registry = new RunRegistry();
    const registration = registry.register(info({ kind: 'a2a', a2aTaskId: 'task-1' }));
    expect(registry.hasA2ATask('task-1')).toBe(true);
    expect(registry.abortA2ATask('task-1')).toBe(true);
    expect(registration.reason()).toEqual({ kind: 'a2a-canceled' });
    expect(registry.abortA2ATask('task-2')).toBe(false);
  });

  it('unregister is idempotent and does not remove a newer entry with the same run ID', () => {
    const registry = new RunRegistry();
    const first = registry.register(info());
    first.unregister();
    expect(registry.list()).toHaveLength(0);
    registry.register(info());
    first.unregister();
    expect(registry.list()).toHaveLength(1);
  });
});
