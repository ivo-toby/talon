import { describe, it, expect } from 'vitest';
import {
  HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS,
  HOST_TOOLS_TIMEOUT_GRACE_MS,
  PERSONA_TASK_WAIT_MAX_MS,
  getHostToolRequestTimeoutMs,
} from '../../../src/tools/tool-timeouts.js';
import { toMastraMcpServers } from '../../../src/providers/openai-compatible/agent-cli/mcp-tool-limits.js';

describe('host-tools MCP client timeout', () => {
  it('covers the largest host-side wait plus grace', () => {
    const longest = Math.max(
      getHostToolRequestTimeoutMs('persona.send', { timeout_ms: Number.MAX_SAFE_INTEGER }),
      getHostToolRequestTimeoutMs('persona.task_status', { wait_ms: Number.MAX_SAFE_INTEGER }),
    );
    expect(longest).toBe(PERSONA_TASK_WAIT_MAX_MS + HOST_TOOLS_TIMEOUT_GRACE_MS);
    expect(HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS).toBeGreaterThan(longest);
  });

  it('reaches the Mastra client definition as `timeout`', () => {
    const servers = toMastraMcpServers({
      __talond_host_tools: {
        transport: 'stdio',
        command: 'node',
        args: [],
        timeoutMs: HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS,
      },
    });
    expect(servers.__talond_host_tools?.timeout).toBe(HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS);
  });
});
