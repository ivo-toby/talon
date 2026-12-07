import { describe, it, expect, vi } from 'vitest';
import { ok, err } from 'neverthrow';
import type { ScriptToolInfo } from '../../../../src/scripts/types.js';
import { ScriptError } from '../../../../src/scripts/types.js';
import {
  resolveToolName,
  checkResearcherTools,
} from '../../../../src/subagents/background/builtin-tools.js';

const servers = ['google', 'google_workspace', 'mailbox'];

describe('resolveToolName', () => {
  it('resolves the script form', () => {
    expect(resolveToolName('mailbox.list_emails_metadata', servers)).toEqual({
      ok: true,
      server: 'mailbox',
      tool: 'list_emails_metadata',
      scriptName: 'mailbox.list_emails_metadata',
    });
  });

  it('resolves the claude form', () => {
    expect(resolveToolName('mcp__mailbox__send_email', servers)).toMatchObject({
      ok: true,
      scriptName: 'mailbox.send_email',
    });
  });

  it('resolves the joined form when one server is a prefix', () => {
    expect(resolveToolName('mailbox_search', servers)).toEqual({
      ok: true,
      server: 'mailbox',
      tool: 'search',
      scriptName: 'mailbox.search',
    });
  });

  it('refuses an ambiguous joined name', () => {
    expect(resolveToolName('google_workspace_search', servers)).toEqual({
      ok: false,
      reason: 'ambiguous',
    });
  });

  it('refuses a script form whose server is unknown', () => {
    expect(resolveToolName('nope.search', servers)).toEqual({ ok: false, reason: 'unknown' });
  });

  it('refuses an empty tool part', () => {
    expect(resolveToolName('mailbox.', servers)).toEqual({ ok: false, reason: 'unknown' });
    expect(resolveToolName('mailbox_', servers)).toEqual({ ok: false, reason: 'unknown' });
  });
});

describe('checkResearcherTools', () => {
  const readTool = (n: string): ScriptToolInfo => ({ name: n, toolClass: 'read' });

  it('refuses a write tool with its name in the error', async () => {
    const r = await checkResearcherTools({
      names: ['mailbox.send_email'],
      serverNames: servers,
      describe: async (n) => ok([{ name: n, toolClass: 'write' }]),
    });
    expect(r._unsafeUnwrapErr()).toBe(
      'mailbox.send_email is not a read tool; a researcher can only call read tools',
    );
  });

  it('refuses a tool name that would act as an allowedTools pattern', async () => {
    const describe = vi.fn(async (n: string) => ok([readTool(n)]));
    for (const name of ['mailbox.*', 'mailbox.get?', 'mailbox.!x', 'mailbox.a*b']) {
      const r = await checkResearcherTools({ names: [name], serverNames: servers, describe });
      expect(r._unsafeUnwrapErr()).toBe(`${name} is not a valid tool name for a researcher`);
    }
    expect(describe).not.toHaveBeenCalled();
  });

  it('refuses 11 names and 0 names', async () => {
    const describe = async (n: string) => ok([readTool(n)]);
    const eleven = Array.from({ length: 11 }, (_, i) => `mailbox.tool_${i}`);
    const r11 = await checkResearcherTools({ names: eleven, serverNames: servers, describe });
    const r0 = await checkResearcherTools({ names: [], serverNames: servers, describe });
    expect(r11._unsafeUnwrapErr()).toBe('tools must hold 1 to 10 tool names');
    expect(r0._unsafeUnwrapErr()).toBe('tools must hold 1 to 10 tool names');
  });

  it('treats an unknown class as not read', async () => {
    const r = await checkResearcherTools({
      names: ['mailbox.mystery'],
      serverNames: servers,
      describe: async (n) => ok([{ name: n, toolClass: 'unknown' } as unknown as ScriptToolInfo]),
    });
    expect(r._unsafeUnwrapErr()).toBe(
      'mailbox.mystery is not a read tool; a researcher can only call read tools',
    );
  });

  it('returns the resolved tools for read tools', async () => {
    const r = await checkResearcherTools({
      names: ['mailbox.list_emails_metadata', 'mcp__mailbox__get_email'],
      serverNames: servers,
      describe: async (n) => ok([readTool(n)]),
    });
    expect(r._unsafeUnwrap()).toEqual([
      {
        server: 'mailbox',
        tool: 'list_emails_metadata',
        scriptName: 'mailbox.list_emails_metadata',
      },
      { server: 'mailbox', tool: 'get_email', scriptName: 'mailbox.get_email' },
    ]);
  });

  it('reports a describe error as an unknown tool', async () => {
    const r = await checkResearcherTools({
      names: ['mailbox.gone'],
      serverNames: servers,
      describe: async () => err(new ScriptError('UNKNOWN_TOOL', 'mailbox.gone')),
    });
    expect(r._unsafeUnwrapErr()).toBe('unknown tool: mailbox.gone');
  });

  it('reports an ambiguous joined name with its guidance', async () => {
    const r = await checkResearcherTools({
      names: ['google_workspace_search'],
      serverNames: servers,
      describe: async (n) => ok([readTool(n)]),
    });
    expect(r._unsafeUnwrapErr()).toBe(
      'ambiguous tool name: google_workspace_search; use <server>.<tool>',
    );
  });

  it('calls describe once per distinct tool', async () => {
    const calls: string[] = [];
    const r = await checkResearcherTools({
      names: ['mailbox.a', 'mailbox.a', 'mailbox.b'],
      serverNames: servers,
      describe: async (n) => {
        calls.push(n);
        return ok([readTool(n)]);
      },
    });
    expect(calls).toEqual(['mailbox.a', 'mailbox.b']);
    expect(r._unsafeUnwrap()).toHaveLength(2);
  });
});
