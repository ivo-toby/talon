/**
 * `talonctl run` subcommand group: in-flight agent runs of the running daemon.
 *
 *   talonctl run list
 *   talonctl run cancel <run-id|thread-id>
 *
 * Both go through daemon IPC (`run-list`, `run-cancel`): only the daemon
 * holds the abort switches, so there is no database fallback. A stopped run
 * is recorded as `cancelled` and its queue item completes without a retry.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { DaemonIpcClient } from '../../ipc/daemon-ipc-client.js';
import type { DaemonResponse } from '../../ipc/daemon-ipc.js';

const DEFAULT_IPC_DIR = 'data/ipc/daemon';
const DEFAULT_IPC_TIMEOUT_MS = 5_000;

export interface ActiveRunView {
  runId: string;
  threadId: string;
  queueItemId: string;
  personaId: string;
  personaName: string;
  provider: string;
  kind: string;
  a2aTaskId: string | null;
  startedAt: number;
}

export interface RunIpcOptions {
  ipcDir?: string;
  timeoutMs?: number;
}

export interface CancelRunResult {
  target: string;
  /** `run`: matched a run ID. `thread`: stopped runs of a thread. `none`: nothing to stop. */
  matched: 'run' | 'thread' | 'none';
  stoppedRunIds: string[];
  reason?: string;
}

async function sendRunCommand(
  command: 'run-list' | 'run-cancel',
  payload: Record<string, unknown> | undefined,
  options: RunIpcOptions,
): Promise<DaemonResponse> {
  const ipcDir = options.ipcDir ?? DEFAULT_IPC_DIR;
  const client = new DaemonIpcClient({
    inputDir: path.join(ipcDir, 'input'),
    outputDir: path.join(ipcDir, 'output'),
    timeoutMs: options.timeoutMs ?? DEFAULT_IPC_TIMEOUT_MS,
  });
  const response = await client.send({
    id: randomUUID(),
    command,
    ...(payload ? { payload } : {}),
  });
  if (response === null) {
    throw new Error('Daemon did not respond within timeout. Is talond running?');
  }
  if (!response.success) {
    throw new Error(response.error ?? 'Unknown daemon error');
  }
  return response;
}

/** Lists the in-flight runs of the running daemon. */
export async function listActiveRuns(options: RunIpcOptions = {}): Promise<ActiveRunView[]> {
  const response = await sendRunCommand('run-list', undefined, options);
  const runs = (response.data as { runs?: unknown } | undefined)?.runs;
  return Array.isArray(runs) ? (runs as ActiveRunView[]) : [];
}

/** Stops a run by run ID, or every foreground run of a thread by thread ID. */
export async function cancelRun(
  target: string,
  options: RunIpcOptions = {},
): Promise<CancelRunResult> {
  const response = await sendRunCommand('run-cancel', { target }, options);
  const data = (response.data ?? {}) as Partial<CancelRunResult>;
  return {
    target,
    matched: data.matched ?? 'none',
    stoppedRunIds: Array.isArray(data.stoppedRunIds) ? data.stoppedRunIds : [],
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
  };
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
}

/** CLI entrypoint for `talonctl run list`. */
export async function runListCommand(options: RunIpcOptions = {}): Promise<void> {
  try {
    const runs = await listActiveRuns(options);
    if (runs.length === 0) {
      console.log('No runs in flight.');
      return;
    }
    const now = Date.now();
    const header = ['RUN ID', 'THREAD ID', 'PERSONA', 'KIND', 'PROVIDER', 'RUNNING'];
    const rows = runs.map((run) => [
      run.runId,
      run.threadId,
      run.personaName,
      run.kind,
      run.provider,
      formatDuration(now - run.startedAt),
    ]);
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const formatRow = (cols: string[]): string =>
      cols.map((c, i) => c.padEnd(widths[i])).join('  ');
    console.log(formatRow(header));
    for (const row of rows) console.log(formatRow(row));
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}

/** CLI entrypoint for `talonctl run cancel`. Exits 1 when nothing was stopped. */
export async function runCancelCommand(options: RunIpcOptions & { target: string }): Promise<void> {
  try {
    const result = await cancelRun(options.target, options);
    if (result.stoppedRunIds.length > 0) {
      for (const runId of result.stoppedRunIds) console.log(`Stopped run ${runId}.`);
      return;
    }
    if (result.matched === 'run') {
      console.error(`Run ${result.target} was not stopped: ${result.reason ?? 'unknown reason'}.`);
    } else {
      console.error(
        `Nothing is running for ${result.target} (not an in-flight run ID or thread ID).`,
      );
    }
    process.exit(1);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}
