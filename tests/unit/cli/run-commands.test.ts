import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { DaemonIpcServer } from '../../../src/ipc/daemon-ipc-server.js';
import type { DaemonCommand, DaemonResponse } from '../../../src/ipc/daemon-ipc.js';
import { cancelRun, listActiveRuns } from '../../../src/cli/commands/run.js';

describe('talonctl run (IPC)', () => {
  let tmpDir: string;
  let server: DaemonIpcServer | null = null;

  function startFakeDaemon(handler: (command: DaemonCommand) => Partial<DaemonResponse>): void {
    server = new DaemonIpcServer({
      inputDir: path.join(tmpDir, 'input'),
      outputDir: path.join(tmpDir, 'output'),
      errorsDir: path.join(tmpDir, 'errors'),
      logger: pino({ level: 'silent' }),
      pollIntervalMs: 20,
      commandHandler: async (command) => ({
        id: '33333333-3333-4333-8333-333333333333',
        commandId: command.id,
        success: true,
        ...handler(command),
      }),
    });
    server.start();
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'run-cmd-test-'));
  });

  afterEach(async () => {
    server?.stop();
    server = null;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('run list asks the daemon for its in-flight runs', async () => {
    const run = { runId: 'r1', threadId: 't1', personaName: 'assistant', kind: 'foreground' };
    let received: DaemonCommand | null = null;
    startFakeDaemon((command) => {
      received = command;
      return { data: { runs: [run] } };
    });
    expect(await listActiveRuns({ ipcDir: tmpDir, timeoutMs: 3000 })).toEqual([run]);
    expect(received).toMatchObject({ command: 'run-list' });
  });

  it('run cancel sends the target and relays the answer', async () => {
    let received: DaemonCommand | null = null;
    startFakeDaemon((command) => {
      received = command;
      return { data: { target: 't1', matched: 'thread', stoppedRunIds: ['r1'] } };
    });
    expect(await cancelRun('t1', { ipcDir: tmpDir, timeoutMs: 3000 })).toEqual({
      target: 't1',
      matched: 'thread',
      stoppedRunIds: ['r1'],
    });
    expect(received).toMatchObject({ command: 'run-cancel', payload: { target: 't1' } });
  });

  it('fails when the daemon answers with an error or not at all', async () => {
    startFakeDaemon(() => ({ success: false, error: 'Daemon not running' }));
    await expect(cancelRun('x', { ipcDir: tmpDir, timeoutMs: 3000 })).rejects.toThrow(
      'Daemon not running',
    );
    server?.stop();
    server = null;
    await expect(listActiveRuns({ ipcDir: tmpDir, timeoutMs: 200 })).rejects.toThrow(
      'Is talond running?',
    );
  });
});
