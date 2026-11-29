import type { ChildProcess } from 'node:child_process';

/** Time a provider CLI gets to exit after SIGTERM before it is killed with SIGKILL. */
export const ABORT_KILL_GRACE_MS = 5_000;

/**
 * Stops a provider child process when `signal` aborts: SIGTERM first, so the
 * CLI can shut down its own MCP server children, then SIGKILL after
 * `graceMs` when it is still running.
 *
 * @returns a function that detaches the abort listener. An escalation that
 *          already started keeps running until the child exits.
 */
export function killChildOnAbort(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  graceMs: number = ABORT_KILL_GRACE_MS,
): () => void {
  if (!signal) return () => {};
  const onAbort = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // The child may already be gone.
    }
    // The SIGKILL escalation is tied to the child, not to the caller: a
    // caller that detaches (e.g. a generator's finally) must not cancel it.
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill failures during teardown.
        }
      }
    }, graceMs);
    forceTimer.unref?.();
    child.once('exit', () => clearTimeout(forceTimer));
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return () => {
    signal.removeEventListener('abort', onAbort);
  };
}
