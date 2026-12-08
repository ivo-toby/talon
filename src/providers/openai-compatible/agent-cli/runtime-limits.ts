import { Agent, setGlobalDispatcher, type Dispatcher } from 'undici';

// Standalone subprocess helpers: this file must not import from src/core.
// Keep the bounds in sync with `validateRuntimeLimitOptions` in
// src/core/config/config-schema.ts.

/** Default idle limit for response headers and between body chunks. */
export const DEFAULT_REQUEST_IDLE_TIMEOUT_SECONDS = 1800;
/** Default `execute_command` timeout (Mastra LocalSandbox's own default). */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 30;
/** Upper bound for either option (24 h). */
export const MAX_RUNTIME_LIMIT_SECONDS = 86_400;

/**
 * Resolves `requestIdleTimeoutSeconds` to milliseconds. `0` means no limit
 * (undici treats 0 as disabled); invalid values fall back to the default.
 */
export function resolveRequestIdleTimeoutMs(seconds: number | undefined): number {
  if (
    typeof seconds === 'number' &&
    Number.isFinite(seconds) &&
    seconds >= 0 &&
    seconds <= MAX_RUNTIME_LIMIT_SECONDS
  ) {
    return Math.round(seconds * 1000);
  }
  return DEFAULT_REQUEST_IDLE_TIMEOUT_SECONDS * 1000;
}

/** Resolves `commandTimeoutSeconds` to milliseconds; invalid values use the default. */
export function resolveCommandTimeoutMs(seconds: number | undefined): number {
  if (
    typeof seconds === 'number' &&
    Number.isFinite(seconds) &&
    seconds > 0 &&
    seconds <= MAX_RUNTIME_LIMIT_SECONDS
  ) {
    return Math.round(seconds * 1000);
  }
  return DEFAULT_COMMAND_TIMEOUT_SECONDS * 1000;
}

export interface IdleTimeoutDispatcherDeps {
  createAgent?: (options: { headersTimeout: number; bodyTimeout: number }) => Dispatcher;
  setDispatcher?: (dispatcher: Dispatcher) => void;
}

/**
 * Replaces the process-wide fetch dispatcher so the provider's HTTP calls are
 * not cut by undici's 300 s `headersTimeout` / `bodyTimeout` defaults. Safe
 * because the wrapper is a short-lived child process.
 */
export function installIdleTimeoutDispatcher(
  idleTimeoutMs: number,
  deps: IdleTimeoutDispatcherDeps = {},
): void {
  const createAgent = deps.createAgent ?? ((options): Dispatcher => new Agent(options));
  const setDispatcher = deps.setDispatcher ?? setGlobalDispatcher;
  setDispatcher(createAgent({ headersTimeout: idleTimeoutMs, bodyTimeout: idleTimeoutMs }));
}
