import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { killChildOnAbort } from '../../../src/providers/abort-child.js';

function exited(child: ReturnType<typeof spawn>): Promise<NodeJS.Signals | null> {
  return new Promise((resolve) => child.on('close', (_code, signal) => resolve(signal)));
}

describe('killChildOnAbort', () => {
  it('sends SIGTERM when the signal aborts', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const controller = new AbortController();
    const detach = killChildOnAbort(child, controller.signal);
    const done = exited(child);
    controller.abort();
    expect(await done).toBe('SIGTERM');
    detach();
  });

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const child = spawn(process.execPath, [
      '-e',
      "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 30000)",
    ]);
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    const controller = new AbortController();
    const detach = killChildOnAbort(child, controller.signal, 100);
    const done = exited(child);
    controller.abort();
    expect(await done).toBe('SIGKILL');
    detach();
  });

  it('keeps the SIGKILL escalation when the caller detaches after the abort', async () => {
    const child = spawn(process.execPath, [
      '-e',
      "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 30000)",
    ]);
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    const controller = new AbortController();
    const detach = killChildOnAbort(child, controller.signal, 100);
    const done = exited(child);
    controller.abort();
    // e.g. a generator's finally runs right after the abort
    detach();
    expect(await done).toBe('SIGKILL');
  });

  it('kills at once when the signal is already aborted, and is a no-op without a signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const done = exited(child);
    killChildOnAbort(child, controller.signal);
    expect(await done).toBe('SIGTERM');

    const untouched = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
    const detach = killChildOnAbort(untouched, undefined);
    expect(await exited(untouched)).toBeNull();
    detach();
  });
});
