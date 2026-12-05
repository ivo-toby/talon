import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from 'neverthrow';
import pino from 'pino';
import { ExecutionBroker, InMemoryContainerBackend } from '../../../src/execution-broker/index.js';
import { PersonaRepository } from '../../../src/core/database/repositories/persona-repository.js';
import { ScriptRepository } from '../../../src/core/database/repositories/script-repository.js';
import { ScriptsConfigSchema } from '../../../src/core/config/config-schema.js';
import type { InboundEvent } from '../../../src/channels/channel-types.js';
import { createApprovalService, parseCodeCommand } from '../../../src/scripts/approval.js';
import { createScriptService } from '../../../src/scripts/service.js';
import type { ScriptServiceDeps } from '../../../src/scripts/service.js';
import { createScriptStore } from '../../../src/scripts/store.js';
import type { ScriptFile } from '../../../src/scripts/store.js';
import { ScriptError } from '../../../src/scripts/types.js';
import { createTestDb } from '../core/database/repositories/helpers.js';
import { SPEC } from './fixtures/spec.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function files(
  opts: { name?: string; extra?: string; fixture?: string; empty?: boolean; spec?: string } = {},
): ScriptFile[] {
  return [
    { path: 'script.ts', content: `// ${opts.extra ?? 'v'}\nconsole.log(1);\n` },
    {
      path: 'manifest.json',
      content: JSON.stringify({
        name: opts.name ?? 'mail-triage',
        description: 'Reads mail.',
        tools: [],
        channels: [],
        dryRunInput: {},
        liveInput: {},
      }),
    },
    { path: 'spec.md', content: opts.spec ?? SPEC },
    {
      path: 'tests.json',
      content: JSON.stringify({
        cases: [{ name: 'basic', input: null, stubs: {}, expect: { result: null, writes: [] } }],
      }),
    },
    { path: 'prompts/b-second.md', content: 'second prompt\n' },
    { path: 'prompts/a-first.md', content: 'first prompt\n' },
    { path: 'fixtures/data.json', content: opts.fixture ?? '{"secret":"SECRET-FIXTURE"}' },
    ...(opts.empty ? [{ path: 'fixtures/empty.json', content: '' }] : []),
  ];
}

function setup(over: Partial<ScriptServiceDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'code-'));
  roots.push(root);
  const db = createTestDb();
  const repo = new ScriptRepository(db);
  const personas = new PersonaRepository(db);
  for (const id of ['p1', 'p2']) {
    personas
      .insert({
        id,
        name: id,
        model: 'm',
        system_prompt_file: null,
        skills: '[]',
        capabilities: '{}',
        mounts: '[]',
        max_concurrent: null,
      })
      ._unsafeUnwrap();
  }
  const logger = pino({ level: 'silent' });
  const broker = new ExecutionBroker({
    allowlist: { profiles: [], workspaces: [], grants: [] },
    backend: new InMemoryContainerBackend({ diskQuotaEnforced: true }),
  });
  let t = 1_000_000;
  let seed = 1;
  const now = (): number => (t += 1000);
  const store = createScriptStore({ root, repo, logger });
  const approval = createApprovalService({
    hashKey: Buffer.alloc(32, 7),
    repo,
    ttlMinutes: 60,
    now,
    randomBytes: () => Buffer.from(Array.from({ length: 8 }, () => seed++ % 32)),
    logger,
  })._unsafeUnwrap();
  const chats: Record<string, { channelName: string; externalThreadId: string }> = {
    th1: { channelName: 'tg', externalThreadId: 'chat-1' },
    th1b: { channelName: 'tg', externalThreadId: 'chat-1' },
    th2: { channelName: 'tg', externalThreadId: 'other-chat' },
  };
  const audits: Array<Record<string, unknown>> = [];
  const deps: ScriptServiceDeps = {
    store,
    repo,
    approval,
    broker,
    config: ScriptsConfigSchema.parse({}),
    createProvider: () => Promise.resolve(ok(undefined as never)),
    send: () => Promise.resolve(ok(undefined)),
    resolveChat: (id) => chats[id],
    channelTypeOf: () => 'telegram',
    audit: (e) => audits.push(e),
    capabilities: () => ({ allow: [], requireApproval: [] }),
    applyScheduleChange: (() =>
      ok({ scheduleId: 's' })) as ScriptServiceDeps['applyScheduleChange'],
    now,
    logger,
    ...over,
  };
  const service = createScriptService(deps);
  const event = (content: unknown, thread = 'chat-1'): InboundEvent =>
    ({
      channelType: 'telegram',
      channelName: 'tg',
      externalThreadId: thread,
      senderId: 'u',
      idempotencyKey: 'k',
      content,
    }) as InboundEvent;
  const save = (f: ScriptFile[], threadId = 'th1', personaId = 'p1') =>
    (() => {
      const r = service.save({ personaId, threadId, files: f });
      if (r.isErr()) throw new Error(r.error.message);
      return r.value;
    })();
  const codes: string[] = [];
  /** Saves and opens a version approval in the chat of the thread. */
  const open = (f: ScriptFile[], threadId = 'th1', personaId = 'p1') => {
    const v = save(f, threadId, personaId);
    repo.setVersionState(v.versionId, ['draft'], 'tested')._unsafeUnwrap();
    const chat = chats[threadId];
    codes.push(approval.request({ versionId: v.versionId, ...chat })._unsafeUnwrap().code);
    return v;
  };
  return { service, repo, store, db, approval, codes, audits, event, save, open };
}

const run = async (s: ReturnType<typeof setup>, text: string, thread = 'chat-1') => {
  const handled = await s.service.handleInbound(s.event(text, thread));
  return { reply: handled?.reply, replies: handled?.replies ?? [] };
};

describe('parseCodeCommand', () => {
  it('parses the forms', () => {
    expect(parseCodeCommand('/code')).toEqual({ full: false });
    expect(parseCodeCommand('  /code  ')).toEqual({ full: false });
    expect(parseCodeCommand('/code@my_bot')).toEqual({ full: false });
    expect(parseCodeCommand('/code mail-triage')).toEqual({ name: 'mail-triage', full: false });
    expect(parseCodeCommand('/code@my_bot mail-triage full')).toEqual({
      name: 'mail-triage',
      full: true,
    });
    expect(parseCodeCommand('/code mail-triage full')).toEqual({
      name: 'mail-triage',
      full: true,
    });
  });
  it('does not claim other commands', () => {
    expect(parseCodeCommand('/codex')).toBeUndefined();
    expect(parseCodeCommand('/code123')).toBeUndefined();
    expect(parseCodeCommand('hello /code')).toBeUndefined();
    expect(parseCodeCommand('/approve ABCDEFGH')).toBeUndefined();
  });
  it('flags a bad name or extra words as invalid', () => {
    expect(parseCodeCommand('/code Mail')).toMatchObject({ invalid: true });
    expect(parseCodeCommand('/code a')).toMatchObject({ invalid: true });
    expect(parseCodeCommand('/code mail-triage nope')).toMatchObject({ invalid: true });
    expect(parseCodeCommand('/code mail-triage full extra')).toMatchObject({ invalid: true });
    expect(parseCodeCommand('/code@')).toMatchObject({ invalid: true });
  });
});

describe('matchesInbound for /code', () => {
  it('claims /code in any chat and refuses look-alikes', () => {
    const s = setup();
    for (const text of ['/code', '/code x-y', '/code@bot', '  /code mail-triage full ']) {
      expect(s.service.matchesInbound(s.event(text, 'nowhere'))).toBe(true);
    }
    for (const text of ['/codex', '/code123', 'code', 'see /code', '/cod']) {
      expect(s.service.matchesInbound(s.event(text))).toBe(false);
    }
    expect(s.service.matchesInbound(s.event({ text: '/code' }))).toBe(false);
  });
});

describe('/code', () => {
  it('shows the diff against the baseline, without fixtures, and the full-code line', async () => {
    const s = setup();
    s.save(files({ extra: 'one', fixture: '{"secret":"SECRET-FIXTURE"}' }));
    s.open(files({ extra: 'two', fixture: '{"secret":"CHANGED-FIXTURE"}' }));
    const out = await run(s, '/code');
    expect(out.reply).toBeUndefined();
    const all = out.replies.join('\n');
    expect(all).toContain('--- a/script.ts');
    expect(all).toContain('Full code: /code mail-triage full');
    expect(out.replies.at(-1)).toBe('Full code: /code mail-triage full');
    expect(all).not.toContain('fixtures/');
    expect(all).not.toContain('SECRET-FIXTURE');
    expect(all).not.toContain('CHANGED-FIXTURE');
  });

  it('lists added and removed files, also an empty one, but not fixtures', async () => {
    const s = setup();
    s.save(files({ extra: 'one' }).filter((f) => f.path !== 'prompts/a-first.md'));
    s.open(files({ extra: 'one', empty: true }));
    const all = (await run(s, '/code')).replies.join('\n');
    expect(all).toContain('new file: prompts/a-first.md');
    expect(all).not.toContain('empty.json');
  });

  it('shows the full view when there is no baseline', async () => {
    const s = setup();
    s.open(files());
    const all = (await run(s, '/code')).replies.join('\n');
    expect(all).toContain('script.ts');
    expect(all).not.toContain('--- a/');
    expect(all).not.toContain('fixtures/');
    expect(all).not.toContain('SECRET-FIXTURE');
    expect(all).toContain('Full code: /code mail-triage full');
  });

  it('with a baseline from another chat shows the full view without fixtures or its content', async () => {
    const s = setup();
    s.save(files({ extra: 'elsewhere-one', fixture: '{"x":"OTHER-FIXTURE"}' }), 'th2');
    s.open(files({ extra: 'two' }));
    const all = (await run(s, '/code')).replies.join('\n');
    expect(all).not.toContain('--- a/');
    expect(all).toContain('// two');
    expect(all).not.toContain('elsewhere-one');
    expect(all).not.toContain('OTHER-FIXTURE');
    expect(all).not.toContain('fixtures/');
    expect(all).toContain('Full code: /code mail-triage full');
  });

  it('full: spec.md first, fixtures last, groups sorted by path', async () => {
    const s = setup();
    s.open(files());
    const out = await run(s, '/code mail-triage full');
    const all = out.replies.join('\n');
    const at = (p: string): number => all.indexOf(p);
    expect(at('spec.md')).toBeGreaterThanOrEqual(0);
    expect(at('spec.md')).toBeLessThan(at('manifest.json'));
    expect(at('manifest.json')).toBeLessThan(at('script.ts'));
    expect(at('script.ts')).toBeLessThan(at('tests.json'));
    expect(at('tests.json')).toBeLessThan(at('prompts/a-first.md'));
    expect(at('prompts/a-first.md')).toBeLessThan(at('prompts/b-second.md'));
    expect(at('prompts/b-second.md')).toBeLessThan(at('fixtures/data.json'));
    expect(all).toContain('SECRET-FIXTURE');
    expect(all).not.toContain('Full code: /code');
  });

  it('answers the same for another chat, an unknown name and an invalid name', async () => {
    const s = setup();
    s.open(files());
    const none = 'No script with this name was made in this chat.';
    expect(await run(s, '/code mail-triage', 'other-chat')).toEqual({
      reply: none,
      replies: [],
    });
    expect((await run(s, '/code nope-script')).reply).toBe(none);
    expect((await run(s, '/code Bad_Name!')).reply).toBe(none);
    expect((await run(s, '/code mail-triage', 'other-chat')).replies.join('')).not.toContain(
      'script.ts',
    );
  });

  it('does not show a script of another chat even when the name exists', async () => {
    const s = setup();
    s.open(files({ name: 'secret-job' }), 'th2');
    expect((await run(s, '/code secret-job')).reply).toBe(
      'No script with this name was made in this chat.',
    );
  });

  it('with two open approvals and no name asks for the name', async () => {
    const s = setup();
    s.open(files({ name: 'one-job' }));
    s.open(files({ name: 'two-job' }));
    expect((await run(s, '/code')).reply).toBe('Name the script: /code <name>');
  });

  it('with no open approval and no name asks for the name', async () => {
    const s = setup();
    s.save(files());
    expect((await run(s, '/code')).reply).toBe('Name the script: /code <name>');
  });

  it('by name takes the newest version of this chat, and ignores versions of other chats', async () => {
    const s = setup();
    s.save(files({ extra: 'one' }));
    s.save(files({ extra: 'two' }));
    s.save(files({ extra: 'three-elsewhere' }), 'th2');
    const all = (await run(s, '/code mail-triage full')).replies.join('\n');
    expect(all).toContain('two');
    expect(all).not.toContain('three-elsewhere');
  });

  it('picks the newest across personas in the same chat', async () => {
    const s = setup();
    const old = s.save(files({ extra: 'persona-one' }), 'th1', 'p1');
    const newer = s.save(files({ extra: 'persona-one-newer' }), 'th1', 'p1');
    const other = s.save(files({ extra: 'persona-two' }), 'th1b', 'p2');
    // Version numbers are per script: the newest created_at decides.
    for (const [v, at] of [
      [old, 1000],
      [other, 2000],
      [newer, 500],
    ] as const) {
      s.db.prepare('UPDATE script_versions SET created_at = ? WHERE id = ?').run(at, v.versionId);
    }
    const all = (await run(s, '/code mail-triage full')).replies.join('\n');
    expect(all).toContain('persona-two');
    expect(all).not.toContain('persona-one');
  });

  it('skips a newest version whose files fail to load', async () => {
    const s = setup();
    s.save(files({ extra: 'good-one' }));
    const broken = s.save(files({ extra: 'broken-two' }));
    const real = s.store.readFiles.bind(s.store);
    s.store.readFiles = (v) =>
      v.versionId === broken.versionId ? err(new ScriptError('SCRIPT_FAILED', 'gone')) : real(v);
    const all = (await run(s, '/code mail-triage full')).replies.join('\n');
    expect(all).toContain('good-one');
  });

  it('truncates at 12 messages with the exact last line', async () => {
    const s = setup();
    const big = Array.from({ length: 9000 }, (_, i) => `line ${i}`).join('\n');
    s.open(files({ extra: big }));
    const out = await run(s, '/code mail-triage full');
    expect(out.replies).toHaveLength(12);
    expect(out.replies.at(-1)).toBe('Too large for the chat: use talonctl script show');
    expect(out.replies[0]).toMatch(/^Script mail-triage v1 \(.+\), full files\.$/);
    expect(out.replies[1]).toContain('(1/10)');
  });

  describe('header', () => {
    const stateOf = (s: ReturnType<typeof setup>, id: string): string =>
      s.repo.getVersion(id)._unsafeUnwrap()!.state;

    it('names the version, its state and an unapproved baseline', async () => {
      const s = setup();
      const v1 = s.save(files({ extra: 'one' }));
      const v2 = s.open(files({ extra: 'two' }));
      const out = await run(s, '/code');
      expect(out.replies[0]).toBe(
        `Script mail-triage v2 (${stateOf(s, v2.versionId)}), compared with v1 (not approved).`,
      );
      expect(stateOf(s, v1.versionId)).not.toBe('approved');
    });

    it('names an approved baseline', async () => {
      const s = setup();
      const v1 = s.save(files({ extra: 'one' }));
      s.db.prepare(`UPDATE script_versions SET state = 'approved' WHERE id = ?`).run(v1.versionId);
      const v2 = s.open(files({ extra: 'two' }));
      const out = await run(s, '/code');
      expect(out.replies[0]).toBe(
        `Script mail-triage v2 (${stateOf(s, v2.versionId)}), compared with v1 (approved).`,
      );
    });

    it('says full files with no baseline and with the full form', async () => {
      const s = setup();
      const v1 = s.open(files());
      const state = stateOf(s, v1.versionId);
      expect((await run(s, '/code')).replies[0]).toBe(
        `Script mail-triage v1 (${state}), full files.`,
      );
      expect((await run(s, '/code mail-triage full')).replies[0]).toBe(
        `Script mail-triage v1 (${state}), full files.`,
      );
      s.open(files({ extra: 'two' }));
      expect((await run(s, '/code mail-triage full')).replies[0]).toMatch(
        /^Script mail-triage v2 \(.+\), full files\.$/,
      );
    });

    it('comes first, before a no-change lead-in', async () => {
      const s = setup();
      s.save(files({ fixture: '{"a":1}' }));
      s.open(files({ fixture: '{"a":2}' }));
      const out = await run(s, '/code');
      expect(out.replies[0]).toMatch(/^Script mail-triage v2 \(.+\), compared with v1/);
      expect(out.replies[1]).toBe('No changes against v1.');
    });

    it('with a name and two open approvals shows the newest version, and names it', async () => {
      const s = setup();
      s.open(files({ extra: 'three' }));
      s.open(files({ extra: 'four' }));
      const out = await run(s, '/code mail-triage');
      expect(out.replies[0]).toMatch(/^Script mail-triage v2 \(.+\), compared with v1/);
      expect(out.replies.join('\n')).toContain('four');
    });

    it('with a name and one open approval shows that version, not a newer one', async () => {
      const s = setup();
      s.open(files({ extra: 'three' }));
      s.save(files({ extra: 'four-newer' }));
      const out = await run(s, '/code mail-triage');
      expect(out.replies[0]).toMatch(/^Script mail-triage v1 \(/);
      expect(out.replies.join('\n')).toContain('three');
      expect(out.replies.join('\n')).not.toContain('four-newer');
    });
  });

  describe('baseline chat check', () => {
    it('ignores an approved baseline from another chat in /code', async () => {
      const s = setup();
      const other = s.save(files({ extra: 'elsewhere' }), 'th2');
      s.db
        .prepare(`UPDATE script_versions SET state = 'approved' WHERE id = ?`)
        .run(other.versionId);
      s.open(files({ extra: 'here' }));
      const out = await run(s, '/code');
      expect(out.replies[0]).toMatch(/full files\.$/);
      expect(out.replies.join('\n')).not.toContain('elsewhere');
    });
  });

  it('writes an audit entry without contents', async () => {
    const s = setup();
    s.open(files());
    await run(s, '/code mail-triage full');
    const entry = s.audits.find((a) => a.action === 'script.code_view')!;
    expect(entry).toMatchObject({
      personaId: expect.any(String),
      details: { script: 'mail-triage', version: 1, full: true },
    });
    expect(JSON.stringify(entry)).not.toContain('SECRET-FIXTURE');
  });

  it('a lowercased open code typed after /code cancels the approval and is never recorded', async () => {
    const s = setup();
    const v = s.open(files());
    const code = s.codes.at(-1)!;
    const out = await run(s, `/code ${code.toLowerCase()}`);
    expect(JSON.stringify(out).toLowerCase()).not.toContain(code.toLowerCase());
    expect(out.reply).toBeDefined();
    expect(JSON.stringify(s.audits).toLowerCase()).not.toContain(code.toLowerCase());
    expect(s.repo.getVersion(v.versionId)._unsafeUnwrap()?.state).toBe('tested');
    const approve = await run(s, `/approve ${code}`);
    expect(approve.reply ?? '').not.toMatch(/^Approved/);
  });

  it('an unresolved name is not audited', async () => {
    const s = setup();
    await run(s, '/code some-typed-name');
    const entry = s.audits.find((a) => a.action === 'script.code_view')!;
    expect(entry.details).toMatchObject({ script: null, found: false });
    expect(JSON.stringify(s.audits)).not.toContain('some-typed-name');
  });

  it('does not change approval state: /approve still works after /code', async () => {
    const s = setup();
    const v = s.open(files());
    const code = s.codes.at(-1)!;
    await run(s, '/code');
    await run(s, '/code mail-triage full');
    const out = await run(s, `/approve ${code}`);
    expect(out.reply).toMatch(/^Approved/);
    expect(s.repo.getVersion(v.versionId)._unsafeUnwrap()?.state).toBe('approved');
  });
});
