import { describe, expect, it } from 'vitest';
import {
  HOST_TOOLS_REQUEST_TIMEOUT_MS,
  getHostToolRequestTimeoutMs,
} from '../../../src/tools/tool-timeouts.js';

describe('getHostToolRequestTimeoutMs for subagent.background', () => {
  it('waits at most 30 minutes plus grace when wait is true', () => {
    expect(
      getHostToolRequestTimeoutMs('subagent.background', { wait: true, timeoutMinutes: 45 }),
    ).toBe(30 * 60_000 + 5_000);
  });

  it('defaults to 30 minutes when wait is true without a timeout', () => {
    expect(getHostToolRequestTimeoutMs('subagent.background', { wait: true })).toBe(
      30 * 60_000 + 5_000,
    );
  });

  it('keeps a shorter timeout when wait is true', () => {
    expect(
      getHostToolRequestTimeoutMs('subagent.background', { wait: true, timeoutMinutes: 10 }),
    ).toBe(10 * 60_000 + 5_000);
  });

  it('keeps the default without wait', () => {
    expect(getHostToolRequestTimeoutMs('subagent.background', { timeoutMinutes: 45 })).toBe(
      HOST_TOOLS_REQUEST_TIMEOUT_MS,
    );
  });
});

describe('HOST_TOOLS_MAX_REQUEST_TIMEOUT_MS', () => {
  it('covers the longest wait plus grace', async () => {
    const { HOST_TOOLS_MAX_REQUEST_TIMEOUT_MS } = await import(
      '../../../src/tools/tool-timeouts.js'
    );
    expect(HOST_TOOLS_MAX_REQUEST_TIMEOUT_MS).toBe(30 * 60_000 + 5_000);
  });
});
