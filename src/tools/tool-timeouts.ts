/** Default maximum time a host-tool roundtrip may take over the MCP bridge. */
export const HOST_TOOLS_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** Budget of a script tool roundtrip: a live script run can take up to ten minutes. */
export const SCRIPT_TOOL_REQUEST_TIMEOUT_MS = 11 * 60 * 1000;

/** Extra transport headroom so a tool can return a structured timeout first. */
export const HOST_TOOLS_TIMEOUT_GRACE_MS = 5_000;

/**
 * Default synchronous wait budget for persona.send await_reply.
 *
 * Must stay below HOST_TOOLS_REQUEST_TIMEOUT_MS so the tool can
 * return a structured timeout result before the transport layer gives up.
 */
export const PERSONA_SEND_DEFAULT_MAX_WAIT_MS =
  HOST_TOOLS_REQUEST_TIMEOUT_MS - HOST_TOOLS_TIMEOUT_GRACE_MS;

/** Maximum supported sync wait for persona.send and persona.task_status. */
export const PERSONA_TASK_WAIT_MAX_MS = 30 * 60 * 1000;

/** Safety margin on top of the longest host-side wait for the MCP client timeout. */
export const HOST_TOOLS_MCP_CLIENT_MARGIN_MS = 60_000;

/**
 * Request timeout for the MCP *client* talking to the internal
 * `__talond_host_tools` server (e.g. Mastra, default 60 s). It must cover the
 * longest host-side wait (persona.send / persona.task_status) plus grace, or
 * the client gives up before the tool can return its structured result.
 */
export const HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS =
  PERSONA_TASK_WAIT_MAX_MS + HOST_TOOLS_TIMEOUT_GRACE_MS + HOST_TOOLS_MCP_CLIENT_MARGIN_MS;

export function resolvePersonaTaskWaitMs(requestedMs?: unknown, fallbackMs?: number): number {
  if (typeof requestedMs !== 'number' || !Number.isInteger(requestedMs) || requestedMs <= 0) {
    return fallbackMs ?? PERSONA_SEND_DEFAULT_MAX_WAIT_MS;
  }

  return Math.min(requestedMs, PERSONA_TASK_WAIT_MAX_MS);
}

/** Bound of a `background_agent` spawn with `wait: true`: the task timeout, at most 30 minutes. */
export function resolveBackgroundWaitMs(timeoutMinutes?: number): number {
  const minutes = timeoutMinutes !== undefined && timeoutMinutes > 0 ? timeoutMinutes : 30;
  return Math.min(minutes * 60_000, PERSONA_TASK_WAIT_MAX_MS);
}

export function getHostToolRequestTimeoutMs(
  normalizedToolName: string,
  args: Record<string, unknown>,
): number {
  if (normalizedToolName === 'persona.send') {
    return resolvePersonaTaskWaitMs(args.timeout_ms) + HOST_TOOLS_TIMEOUT_GRACE_MS;
  }

  if (normalizedToolName === 'persona.task_status') {
    return resolvePersonaTaskWaitMs(args.wait_ms, 0) + HOST_TOOLS_TIMEOUT_GRACE_MS;
  }

  if (normalizedToolName === 'subagent.background' && args.wait === true) {
    return (
      resolveBackgroundWaitMs(
        typeof args.timeoutMinutes === 'number' ? args.timeoutMinutes : undefined,
      ) + HOST_TOOLS_TIMEOUT_GRACE_MS
    );
  }

  if (normalizedToolName === 'script.manage' || normalizedToolName === 'script.run') {
    return SCRIPT_TOOL_REQUEST_TIMEOUT_MS;
  }

  return HOST_TOOLS_REQUEST_TIMEOUT_MS;
}
