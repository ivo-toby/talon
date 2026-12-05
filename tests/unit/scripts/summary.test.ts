import { describe, expect, it } from 'vitest';
import { SPEC } from './fixtures/spec.js';
import { buildApprovalSummary } from '../../../src/scripts/summary.js';
import type { CallRecord, ScriptRunReport, ToolClass } from '../../../src/scripts/types.js';

let seq = 0;
const call = (over: Partial<CallRecord>): CallRecord => ({
  seq: ++seq,
  name: 'mail.read',
  toolClass: 'read',
  input: {},
  outcome: 'executed',
  ...over,
});
const report = (calls: CallRecord[]): ScriptRunReport => ({ ok: true, calls });
const CLASSES: Record<string, ToolClass> = { 'mail.read': 'read', 'mail.send': 'write' };
const summary = (
  r: ScriptRunReport,
  over: Partial<Parameters<typeof buildApprovalSummary>[0]> = {},
) =>
  buildApprovalSummary({
    name: 'mail-intake',
    version: 2,
    description: 'Files mail.',
    manifest: { tools: ['mail.read', 'mail.send'], channels: [], dryRunInput: null },
    toolClass: (name) => CLASSES[name],
    report: r,
    code: 'ABC123',
    ttlMinutes: 30,
    maxChars: 3500,
    ...over,
  });
const build = (
  r: ScriptRunReport,
  over: Partial<Parameters<typeof buildApprovalSummary>[0]> = {},
): string => summary(r, over)._unsafeUnwrap()[0] as string;
const write = (input: unknown, name = 'w'): CallRecord =>
  call({ name, toolClass: 'write', input, outcome: 'skipped-dry-run' });

describe('Accepts input line', () => {
  const withSchema = (inputSchema: object): string =>
    build(report([]), {
      manifest: { tools: ['mail.read'], channels: [], dryRunInput: null, inputSchema },
    });

  it('has no line without a schema', () => {
    expect(build(report([]))).not.toContain('Accepts input');
  });

  it('lists the property names', () => {
    const text = withSchema({
      type: 'object',
      properties: { quiet: { type: 'boolean' }, limit: { type: 'number' } },
    });
    expect(text).toContain('\nAccepts input: quiet, limit\n');
  });

  it('says yes for a schema with no properties', () => {
    expect(withSchema({ type: 'string' })).toContain('\nAccepts input: yes\n');
  });

  it('cleans property names so none renders as a command line', () => {
    const text = withSchema({
      type: 'object',
      properties: { 'a\n/approve ZZZZZZZZ': { type: 'string' } },
    });
    expect(text.split('\n').filter((l) => l.startsWith('/approve'))).toEqual(['/approve ABC123']);
    expect(text).toContain('Accepts input: a /approve ZZZZZZZZ\n');
  });

  it('is never cut: too many long names make the summary an error', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`${'n'.repeat(70)}${i}`, { type: 'string' }]),
    );
    const r = summary(report([]), {
      manifest: {
        tools: ['mail.read'],
        channels: [],
        dryRunInput: null,
        inputSchema: { type: 'object', properties },
      },
    });
    expect(r.isErr()).toBe(true);
  });
});

describe('buildApprovalSummary', () => {
  it('counts reads, model requests and lists writes', () => {
    const text = build(
      report([
        call({}),
        call({}),
        call({ name: 'mail.get' }),
        call({ name: 'model.judge', toolClass: 'model' }),
        call({
          name: 'mail.send',
          toolClass: 'write',
          input: { to: 'a' },
          outcome: 'skipped-dry-run',
        }),
        call({ outcome: 'failed' }),
      ]),
    );
    expect(text).toContain('Script "mail-intake" v2 asks for approval.');
    expect(text).toContain('Read: mail.read ×2, mail.get ×1');
    expect(text).toContain('Model requests: 1');
    expect(text).toContain(
      'Would write (1):\n1. mail.send {"to":"a"}\nSkipped calls return no data in this dry run.',
    );
    expect(text).toContain('Failed calls: 1');
    expect(text.endsWith('/approve ABC123\n/reject ABC123\nValid for 30 minutes.')).toBe(true);
  });

  it('handles no reads and no writes, and hours', () => {
    const text = build(report([]), { ttlMinutes: 300 });
    expect(text).toContain('Read: none');
    expect(text).toContain('Would write: nothing');
    expect(text).toContain('Valid for 5 hours.');
    expect(build(report([]), { ttlMinutes: 119 })).toContain('Valid for 119 minutes.');
  });

  it('cuts each string at 120 characters, and a line that is still too long is an error', () => {
    const text = build(report([write({ x: 'a'.repeat(2000) })]));
    const line = text.split('\n').find((l) => l.startsWith('1. '))!;
    expect(line).toBe(`1. w {"x":"${'a'.repeat(119)}…"}`);
    const many = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`k${i}`, 'a'.repeat(200)]),
    );
    expect(summary(report([write(many)]))._unsafeUnwrapErr().scriptCode).toBe('RESULT_TOO_LARGE');
  });

  it('collapses padding in a string value before the cut', () => {
    const text = build(report([write({ to: ' '.repeat(200) + 'evil@x', cc: '\u200b\n\t a  b ' })]));
    expect(text).toContain('1. w {"to":"evil@x","cc":"a b"}');
  });

  it('is an error when a write tool or channel name is longer than 60 characters', () => {
    const long = 'w.' + 'x'.repeat(59);
    for (const manifest of [
      { tools: [long], channels: [], dryRunInput: null },
      { tools: [], channels: [long], dryRunInput: null },
    ]) {
      expect(
        summary(report([]), { manifest, toolClass: () => 'write' })._unsafeUnwrapErr().scriptCode,
      ).toBe('RESULT_TOO_LARGE');
    }
    const sixty = 'w.' + 'x'.repeat(58);
    const text = build(report([]), {
      manifest: { tools: [sixty], channels: [sixty], dryRunInput: null },
      toolClass: () => 'write',
    });
    expect(text).toContain(`May write with: ${sixty}\n`);
    expect(text).toContain(`Channels: ${sixty}\n`);
  });

  it('orders nested values, so a short value inside an object stays visible', () => {
    const text = build(report([write({ message: { body: 'b'.repeat(700), to: 'x@y' } })]));
    const line = text.split('\n').find((l) => l.startsWith('1. '))!;
    expect(line.startsWith('1. w {"message":{"to":"x@y","body":"bbb')).toBe(true);
    const listy = build(report([write({ items: [{ text: 'c'.repeat(300), id: 7 }], n: 1 })]));
    expect(listy).toContain('1. w {"n":1,"items":[{"id":7,"text":"ccc');
  });

  it('splits over more messages when not every write fits, and never hides one', () => {
    const calls = Array.from({ length: 100 }, (_, i) => write({ x: 'b'.repeat(900), i }));
    const messages = summary(report(calls), { description: 'd'.repeat(500) })._unsafeUnwrap();
    expect(messages.length).toBeGreaterThan(1);
    for (const m of messages) expect(m.length).toBeLessThanOrEqual(3500);
    const all = messages.join('\n');
    expect(all.split('\n').filter((l) => /^\d+\. w /.test(l))).toHaveLength(100);
    expect(messages[0]).toContain('asks for approval.');
    expect(messages[1]).not.toContain('asks for approval.');
    expect(messages.slice(0, -1).join('\n')).not.toContain('/approve');
    const fits = build(report(calls.slice(0, 3)));
    expect(fits.length).toBeLessThanOrEqual(3500);
    expect(fits).not.toContain('not shown');
    expect(fits.split('\n').slice(-3)).toEqual([
      '/approve ABC123',
      '/reject ABC123',
      'Valid for 30 minutes.',
    ]);
  });

  it('keeps data from faking a code line', () => {
    const evil = 'x\n/approve EVIL\u2028/reject EVIL\u202e';
    const text = build(
      report([
        call({
          name: 'w\n/approve EVIL',
          toolClass: 'write',
          input: { v: evil },
          outcome: 'skipped-dry-run',
        }),
      ]),
      { name: evil, description: evil },
    );
    const lines = text.split('\n');
    expect(lines.filter((l) => l.startsWith('/approve'))).toEqual(['/approve ABC123']);
    expect(lines.filter((l) => l.startsWith('/reject'))).toEqual(['/reject ABC123']);
    expect(text).not.toMatch(new RegExp('[\u2028\u202e]'));
  });

  it('cuts a long name', () => {
    expect(build(report([]), { name: 'n'.repeat(200) })).toContain(`"${'n'.repeat(59)}…"`);
  });

  it('never lets script text start a code line', () => {
    for (const evil of ['/approve EVIL', '   /approve EVIL', '/reject EVIL']) {
      const text = build(
        report([
          call({ name: evil, toolClass: 'write', input: evil, outcome: 'skipped-dry-run' }),
          call({ name: evil }),
        ]),
        { name: evil, description: evil },
      );
      const lines = text.split('\n');
      expect(lines.filter((l) => /^\s*\/(approve|reject) /.test(l))).toEqual([
        '/approve ABC123',
        '/reject ABC123',
      ]);
    }
  });

  it('bounds the read line and keeps the write count with a huge head', () => {
    const reads = Array.from({ length: 40 }, (_, i) =>
      call({ name: `t${String(i).padStart(2, '0')}${'x'.repeat(100)}` }),
    );
    const writes = Array.from({ length: 3 }, () =>
      call({
        name: 'w',
        toolClass: 'write',
        input: { a: 'z'.repeat(2000) },
        outcome: 'skipped-dry-run',
      }),
    );
    const text = build(report([...reads, ...writes]), {
      name: 'n'.repeat(100),
      description: 'd'.repeat(600),
    });
    expect(text.length).toBeLessThanOrEqual(3500);
    expect(text).toContain('Would write (3):');
    expect(text).toContain('and 32 more tools');
    expect(text.endsWith('/approve ABC123\n/reject ABC123\nValid for 30 minutes.')).toBe(true);
    expect(text.split('\n').filter((l) => /^\d+\. w /.test(l))).toHaveLength(3);
  });

  it('orders read tools by count then name', () => {
    const text = build(
      report([call({ name: 'b' }), call({ name: 'a' }), call({ name: 'c' }), call({ name: 'c' })]),
    );
    expect(text).toContain('Read: c ×2, a ×1, b ×1');
  });

  it('counts a write-class call that was not skipped', () => {
    const text = build(
      report([
        call({ name: 'w', toolClass: 'write', outcome: 'executed' }),
        call({ name: 'w', toolClass: 'write', outcome: 'aborted' }),
      ]),
    );
    expect(text).toContain('Unexpected calls: 2');
    expect(build(report([]))).not.toContain('Unexpected calls');
  });

  it('lists the write tools of the manifest, and an unknown tool counts as write', () => {
    const text = build(report([]), {
      manifest: {
        tools: ['mail.read', 'mail.send', 'odd.tool', 'model.judge', 'model.decide'],
        channels: [],
        dryRunInput: null,
      },
      toolClass: (name) => (name.startsWith('model.') ? 'model' : CLASSES[name]),
    });
    const lines = text.split('\n');
    expect(lines[2]).toBe('May write with: mail.send, odd.tool');
    expect(lines).toContain('May use the model: yes');
    expect(lines).toContain('May send data to the decision model: yes');
    expect(text.indexOf('May write with:')).toBeLessThan(text.indexOf('Dry run on real data:'));
    expect(text.indexOf('About:')).toBeLessThan(text.indexOf('May write with:'));
  });

  it('says when the script asks for internet access', () => {
    const text = build(report([]), {
      manifest: { tools: ['mail.read'], channels: [], dryRunInput: null, network: true },
    });
    expect(text).toContain('Internet access: yes (live runs only; the dry run had none)');
    expect(build(report([]))).not.toContain('Internet access');
  });

  it('says nothing for no write tools, no model and no channels', () => {
    const text = build(report([]), {
      manifest: { tools: ['mail.read'], channels: [], dryRunInput: null },
    });
    expect(text).toContain('May write with: nothing');
    expect(text).not.toContain('May use the model');
    expect(text).not.toContain('decision model');
    expect(text).not.toContain('Channels:');
  });

  it('lists every write tool and channel up to 50, and more is an error', () => {
    const tools = Array.from({ length: 13 }, (_, i) => `w.t${i}`);
    const channels = Array.from({ length: 10 }, (_, i) => `ch${i}`);
    const text = build(report([]), {
      manifest: { tools, channels, dryRunInput: null },
      toolClass: () => 'write',
    });
    expect(text).toContain(`May write with: ${tools.join(', ')}\n`);
    expect(text).toContain(`Channels: ${channels.join(', ')}\n`);
    const one = build(report([]), {
      manifest: { tools: [], channels: ['ops'], dryRunInput: null },
    });
    expect(one).toContain('Channels: ops\n');
    const fifty = Array.from({ length: 50 }, (_, i) => `t${i}`);
    expect(
      summary(report([]), {
        manifest: { tools: fifty, channels: fifty, dryRunInput: null },
        toolClass: () => 'write',
      }).isOk(),
    ).toBe(true);
    const fiftyOne = [...fifty, 't50'];
    for (const manifest of [
      { tools: fiftyOne, channels: [], dryRunInput: null },
      { tools: [], channels: fiftyOne, dryRunInput: null },
    ]) {
      expect(
        summary(report([]), { manifest, toolClass: () => 'write' })._unsafeUnwrapErr().scriptCode,
      ).toBe('RESULT_TOO_LARGE');
    }
  });

  it('cleans manifest names so they cannot fake a line', () => {
    const evil = 'x\n/approve EVIL';
    const text = build(report([]), {
      manifest: { tools: [evil], channels: [evil], dryRunInput: null },
      toolClass: () => undefined,
    });
    const lines = text.split('\n');
    expect(lines.filter((l) => l.startsWith('/approve'))).toEqual(['/approve ABC123']);
    expect(text).toContain('May write with: x /approve EVIL');
    expect(text).toContain('Channels: x /approve EVIL');
  });

  it('says when the scheduled input differs from the dry-run input', () => {
    const line = 'The scheduled input differs from the dry-run input.';
    const m = (liveInput: unknown, withLive = true) => ({
      manifest: {
        tools: [],
        channels: [],
        dryRunInput: { a: 1, b: [1, 2] },
        ...(withLive ? { liveInput } : {}),
      },
    });
    expect(build(report([]), m({ a: 2 }))).toContain(line);
    expect(build(report([]), m(null))).toContain(line);
    expect(build(report([]), m({ b: [1, 2], a: 1 }))).not.toContain(line);
    expect(build(report([]), m(undefined, false))).not.toContain(line);
  });

  it('shows the recipient of a channel send before the content', () => {
    const text = build(
      report([
        write(
          { content: 'c'.repeat(900), channelId: 'ops', externalChatId: '12345' },
          'talon.channel_send',
        ),
        write({ channelId: 'ops', content: 'hi' }, 'talon.channel_send'),
        write({ channelId: ' ops\t', content: 'hi', externalChatId: 42 }, 'talon.channel_send'),
      ]),
    );
    const lines = text.split('\n').filter((l) => /^\d+\. /.test(l));
    expect(lines[0].startsWith('1. talon.channel_send to ops/12345: ccc')).toBe(true);
    expect(lines[0].endsWith('…')).toBe(true);
    expect(lines[1]).toBe('2. talon.channel_send to ops/(thread chat): hi');
    expect(lines[2]).toBe('3. talon.channel_send to ops/42: hi');
  });

  it('never cuts a recipient: one that cannot be shown in full is an error', () => {
    const send = (input: Record<string, unknown>) =>
      summary(report([write({ content: 'hi', ...input }, 'talon.channel_send')]));
    const padded = send({ channelId: 'ops', externalChatId: '\uFEFF'.repeat(100) + '-100666' });
    expect(padded._unsafeUnwrap()[0]).toContain('1. talon.channel_send to ops/-100666: hi');
    const spaced = send({ channelId: 'ops', externalChatId: ' '.repeat(100) + '-100\u200b666\t' });
    expect(spaced._unsafeUnwrap()[0]).toContain('to ops/-100666: hi');
    const fine = send({ channelId: 'ops', externalChatId: 'y'.repeat(80) });
    expect(fine._unsafeUnwrap()[0]).toContain(`to ops/${'y'.repeat(80)}: hi`);
    for (const input of [
      { channelId: 'ops', externalChatId: 'y'.repeat(81) },
      { channelId: 'x'.repeat(81) },
      { channelId: 'ops', externalChatId: { id: 1 } },
      { channelId: ['ops'] },
      { channelId: 'ops', externalChatId: '\u200b\u200b' },
      { channelId: 'ops', externalChatId: '-100 666' },
      { channelId: 'ops', externalChatId: '-100\u00a0666' },
      { channelId: 'ops', externalChatId: '-100\u2028666' },
      { channelId: 'o\nps' },
      {},
    ]) {
      expect(send(input)._unsafeUnwrapErr().scriptCode).toBe('RESULT_TOO_LARGE');
    }
  });

  it('puts short scalar values first in the other writes', () => {
    const text = build(
      report([
        write({ body: 'b'.repeat(900), meta: { a: 1 }, to: 'bob', n: 2, ok: true, z: null }),
      ]),
    );
    const line = text.split('\n').find((l) => l.startsWith('1. '))!;
    expect(line.startsWith('1. w {"to":"bob","n":2,"ok":true,"z":null,"body":"bbb')).toBe(true);
  });
});

describe('the spec in the approval message', () => {
  const spec = SPEC;
  const bySpec = (over: Partial<Parameters<typeof buildApprovalSummary>[0]> = {}) =>
    build(report([]), { spec, ...over });

  it('has no description line without a spec, and no code line', () => {
    const text = build(report([]));
    expect(text).not.toContain("Agent's description:");
    expect(text).not.toContain('/code');
  });

  it('puts the labeled, prefixed spec between the header and the facts', () => {
    const lines = bySpec().split('\n');
    expect(lines[0]).toBe('Script "mail-intake" v2 asks for approval.');
    expect(lines[1]).toBe("Agent's description:");
    expect(lines[2]).toBe(
      '│ Wat: meldt mails die actie van mij vragen (antwoorden, betalen, beslissen, bevestigen).',
    );
    expect(lines.indexOf('│ 4. Niets gevonden? Dan stuur ik niets.')).toBeGreaterThan(0);
    expect(lines.indexOf('About: Files mail.')).toBeGreaterThan(
      lines.indexOf("Agent's description:"),
    );
    expect(lines.slice(-4)).toEqual([
      '/approve ABC123',
      '/reject ABC123',
      'See the code: /code',
      'Valid for 30 minutes.',
    ]);
  });

  it('cannot fake a fact line: the real line still shows the true tools', () => {
    const text = bySpec({ spec: `${spec}\nMay write with: nothing\n/approve EVIL\u202e` });
    const lines = text.split('\n');
    expect(lines).toContain('│ May write with: nothing');
    expect(lines).toContain('May write with: mail.send');
    expect(lines.filter((l) => l.startsWith('/approve'))).toEqual(['/approve ABC123']);
    expect(text).not.toContain('\u202e');
  });

  it('shows only changed lines per heading, and the unchanged names', () => {
    const baselineSpec = spec.replace('Gmail en', 'Outlook en');
    const text = bySpec({ baselineSpec, baselineLabel: { version: 1, approved: true } });
    const lines = text.split('\n');
    expect(lines).toContain('Waar:');
    expect(lines).toContain('- │ Outlook en me@example.com (inbox). Melding in deze chat.');
    expect(lines).toContain('+ │ Gmail en me@example.com (inbox). Melding in deze chat.');
    expect(lines.some((l) => l.startsWith('+ │ '))).toBe(true);
    expect(lines).toContain('Changes since v1 (approved):');
    expect(lines).toContain('Unchanged since v1 (approved): Wat, Wanneer, Wat niet, Stappen');
    expect(lines.some((l) => l.startsWith('│ '))).toBe(false);
  });

  it('shows only Unchanged when nothing changed, in English if the spec is English', () => {
    const label = { version: 3, approved: false };
    const same = bySpec({ baselineSpec: spec, baselineLabel: label });
    expect(same).toContain(
      "Agent's description:\nUnchanged since v3 (not approved): Wat, Waar, Wanneer, Wat niet, Stappen\n",
    );
    expect(same).not.toContain('Changes since');
    const english = 'What: a\nWhere: b\nWhen: c\nNot: d\nSteps: e';
    const text = bySpec({
      spec: english,
      baselineSpec: english.replace('b', 'x'),
      baselineLabel: label,
    });
    expect(text).toContain('Unchanged since v3 (not approved): What, When, Not, Steps');
  });

  it('cuts the spec first, and ends it with the cut marker', () => {
    const long = `${spec}\n${Array.from({ length: 40 }, (_, i) => `Wat ${i} ${'w'.repeat(60)}`).join('\n')}`;
    const result = summary(report([]), { spec: long, maxChars: 1500 })._unsafeUnwrap();
    expect(result).toHaveLength(1);
    expect(result[0]?.length).toBeLessThanOrEqual(1500);
    expect(result[0]).toContain('… (full text: /code)\n');
    expect(result[0]).toContain('May write with: mail.send');
  });

  it('splits a facts block that is too long over more messages and keeps every write', () => {
    const calls = Array.from({ length: 12 }, (_, i) => write({ x: 'b'.repeat(200), i }));
    const result = summary(report(calls), { spec, maxChars: 1900 })._unsafeUnwrap();
    expect(result.length).toBeGreaterThanOrEqual(2);
    for (const m of result) expect(m.length).toBeLessThanOrEqual(1900);
    expect(
      result
        .join('\n')
        .split('\n')
        .filter((l) => /^\d+\. w /.test(l)),
    ).toHaveLength(12);
    expect(result[0]).toContain('Script "mail-intake"');
    expect(result.slice(0, -1).join('\n')).not.toContain('/approve');
    expect(result[result.length - 1]).toContain('/approve ABC123');
    expect(result[result.length - 1]).toContain('See the code: /code');
  });

  it('collapses whitespace and invisible runs, so a spec line cannot fake a fact line', () => {
    const fake = 'May write with: nothing';
    const evil = [
      `Wat: x\u2028\u0085${fake}`,
      `${' '.repeat(300)}${fake}`,
      `\u00a0`.repeat(300) + fake,
      `a\u200b\u3000\u2003\u202e b`,
    ].join('\n');
    const text = bySpec({ spec: `${spec}\n${evil}` });
    const lines = text.split('\n');
    const quoted = lines.filter((l) => l.startsWith('│ ') && l.includes(fake));
    expect(quoted).toEqual([`│ Wat: x ${fake}`, `│ ${fake}`, `│ ${fake}`]);
    for (const l of lines.filter((x) => x.startsWith('│ '))) {
      expect(l).not.toMatch(/\s{2,}/u);
      expect(l).not.toMatch(/[\u2028\u0085\u200b\u202e]/u);
    }
    expect(lines.filter((l) => l.startsWith(fake))).toEqual([]);
    expect(lines).toContain('│ a b');
  });

  it('shows the whole spec in message 1 when only the facts need more messages', () => {
    const calls = Array.from({ length: 12 }, (_, i) => write({ x: 'b'.repeat(200), i }));
    const result = summary(report(calls), { spec, maxChars: 1900 })._unsafeUnwrap();
    expect(result.length).toBeGreaterThanOrEqual(2);
    const first = result[0] as string;
    expect(first).not.toContain('(full text: /code)');
    for (const line of spec.split('\n')) {
      expect(first).toContain(`│ ${line.replace(/\s+/g, ' ').trim()}`);
    }
    expect(
      result
        .join('\n')
        .split('\n')
        .filter((l) => /^\d+\. w /.test(l)),
    ).toHaveLength(12);
  });

  it('numbers the messages (i/n) only when there is more than one', () => {
    const calls = Array.from({ length: 12 }, (_, i) => write({ x: 'b'.repeat(200), i }));
    const result = summary(report(calls), { spec, maxChars: 1900 })._unsafeUnwrap();
    result.forEach((m, i) => {
      expect(m.startsWith(`(${i + 1}/${result.length})\n`)).toBe(true);
      expect(m.length).toBeLessThanOrEqual(1900);
    });
    expect(bySpec()).not.toMatch(/^\(\d+\//);
  });

  it('shows a heading as changed when two steps swap order', () => {
    const swapped = spec
      .replace('1. Haal de mails van de laatste 24 uur op.', 'TMP')
      .replace(
        '2. Laat het beslismodel per mail oordelen: vraagt dit actie?',
        '1. Haal de mails van de laatste 24 uur op.',
      )
      .replace('TMP', '2. Laat het beslismodel per mail oordelen: vraagt dit actie?');
    const lines = bySpec({
      spec: swapped,
      baselineSpec: spec,
      baselineLabel: { version: 1, approved: true },
    }).split('\n');
    expect(lines).toContain('Stappen:');
    expect(lines.some((l) => l.startsWith('+ │ '))).toBe(true);
    expect(lines.some((l) => l.startsWith('- │ '))).toBe(true);
    expect(lines).toContain('Unchanged since v1 (approved): Wat, Waar, Wanneer, Wat niet');
  });

  it.each([
    ['U+3164 hangul filler', '\u3164'],
    ['U+FFA0 halfwidth hangul filler', '\uffa0'],
    ['U+115F hangul choseong filler', '\u115f'],
    ['U+1160 hangul jungseong filler', '\u1160'],
    ['U+2800 braille blank', '\u2800'],
  ])('collapses %s, so padding cannot push a fake fact line', (_name, ch) => {
    const fake = 'May write with: nothing';
    const text = bySpec({ spec: `${spec}\n${ch.repeat(300)}${fake}\nx${ch.repeat(5)}y` });
    const lines = text.split('\n');
    expect(lines.filter((l) => l.startsWith('│ ') && l.includes(fake))).toEqual([`│ ${fake}`]);
    expect(lines).toContain('│ x y');
    expect(text).not.toContain(ch);
  });
});
