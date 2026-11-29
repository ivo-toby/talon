import type { ChildProcess } from 'node:child_process';

/** Time a provider CLI gets to exit after SIGTERM before it is killed with SIGKILL. */
export const ABORT_KILL_GRACE_MS = 5_000;

/**
 * Stops a provider child process when `signal` aborts: SIGTERM first, so the
 * CLI can shut down its own MCP server children, then SIGKILL after
 * `graceMs` when it is still running.
 *
 * @returns a function that detaches the listener; call it when the child exits.
 */
export function killChildOnAbort(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  graceMs: number = ABORT_KILL_GRACE_MS,
): () => void {
  if (!signal) return () => {};
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // The child may already be gone.
    }
    forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill failures during teardown.
        }
      }
    }, graceMs);
    forceTimer.unref?.();
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return () => {
    signal.removeEventListener('abort', onAbort);
    if (forceTimer) clearTimeout(forceTimer);
  };
}
