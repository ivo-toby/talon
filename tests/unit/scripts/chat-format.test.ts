import { describe, expect, it } from 'vitest';
import { ChannelConfigSchema } from '../../../src/core/config/config-schema.js';
import { chunkBlocks, rulesFor } from '../../../src/scripts/chat-format.js';
import { markdownToTelegram } from '../../../src/channels/connectors/telegram/telegram-format.js';

describe('rulesFor', () => {
  it.each([
    ['telegram', 3900],
    ['discord', 1900],
    ['slack', 2900],
    ['whatsappBusiness', 3900],
    ['whatsappBaileys', 3900],
    ['email', 100000],
    ['terminal', 100000],
    ['carrier-pigeon', 1900],
  ])('%s has maxChars %i', (type, max) => {
    expect(rulesFor(type).maxChars).toBe(max);
  });

  it.each(ChannelConfigSchema.shape.type.options)(
    'config channel type %s has its own rules, not the unknown fallback',
    (type) => {
      expect(rulesFor(type)).not.toBe(rulesFor('carrier-pigeon'));
    },
  );

  it('uses the small limit for an unknown channel type', () => {
    expect(rulesFor(undefined).maxChars).toBe(1900);
  });

  it('escapes backticks and backslashes in a Telegram code block', () => {
    const block = rulesFor('telegram').codeBlock('script.ts', 'const a = `x\\y`;\n```\nend');
    expect(block).toContain('\\`x\\\\y\\`');
    expect(block.match(/^```/gm)).toHaveLength(2);
  });

  it('passes the Telegram code block through the connector formatter unchanged', () => {
    const block = rulesFor('telegram').codeBlock('script.ts', 'a = `x\\y`;\n```\nend');
    expect(markdownToTelegram(block)).toBe(block);
  });

  it('breaks a triple backtick at line start in a Markdown fence', () => {
    const block = rulesFor('discord').codeBlock('s.ts', 'a\n```\nb');
    expect(block.match(/^```$/gm)).toHaveLength(2);
    expect(block).toContain('a\n``\u200b`\nb');
  });

  it('breaks a mid-line triple backtick in a Markdown fence', () => {
    const block = rulesFor('discord').codeBlock('s.ts', 's = "```||hidden||```"');
    expect(block.match(/```/g)).toHaveLength(2);
  });

  it.each([3, 4, 5, 6, 7, 8])('leaves no triple backtick in a run of %i backticks', (n) => {
    for (const channel of ['discord', 'slack', 'whatsappBaileys']) {
      const block = rulesFor(channel).codeBlock('s.ts', `a${'`'.repeat(n)}b`);
      const inner = block.slice('```\n'.length, -'\n```'.length);
      expect(inner).not.toContain('```');
    }
  });

  it('indents email and terminal code under the file name', () => {
    expect(rulesFor('email').codeBlock('s.ts', 'a\nb')).toBe('s.ts\n    a\n    b');
    expect(rulesFor('terminal').codeBlock('s.ts', 'a')).toBe('s.ts\n    a');
  });
});

describe('chunkBlocks', () => {
  it('never splits inside a line and numbers the messages', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const r = chunkBlocks([`script.ts\n${lines}`], 1000, 12);
    expect(r.messages.length).toBeGreaterThan(1);
    expect(r.messages[0]).toMatch(/\(1\/\d+\)/);
    for (const m of r.messages) expect(m.length).toBeLessThanOrEqual(1000);
    expect(r.messages.join('\n')).toContain('line 49');
    expect(r.truncated).toBe(false);
    for (const m of r.messages) expect(m).toContain('script.ts');
  });

  it('stops at maxMessages and reports truncated', () => {
    const r = chunkBlocks(
      Array.from({ length: 40 }, () => 'y'.repeat(900)),
      1000,
      12,
    );
    expect(r.messages).toHaveLength(12);
    expect(r.truncated).toBe(true);
    for (const m of r.messages) expect(m.length).toBeLessThanOrEqual(1000);
  });

  it('packs small blocks into one unnumbered message', () => {
    const r = chunkBlocks(['a', 'b', 'c'], 1000, 12);
    expect(r.messages).toEqual(['a\n\nb\n\nc']);
    expect(r.truncated).toBe(false);
  });

  it('returns no messages for no blocks', () => {
    expect(chunkBlocks([], 1000, 12)).toEqual({ messages: [], truncated: false });
  });

  it('formats every part so each Telegram message keeps its own fence within the limit', () => {
    const lines = Array.from(
      { length: 80 },
      (_, i) => `const v${i} = \`${'x'.repeat(50)}\\\`;`,
    ).join('\n');
    const format = (h: string, b: string): string => rulesFor('telegram').codeBlock(h, b);
    const r = chunkBlocks([`script.ts\n${lines}`], 1000, 20, format);
    expect(r.messages.length).toBeGreaterThan(1);
    expect(r.truncated).toBe(false);
    for (const m of r.messages) {
      expect(m.length).toBeLessThanOrEqual(1000);
      expect(m.match(/^```$/gm)).toHaveLength(2);
      expect(m).toContain('script.ts');
    }
  });

  it('keeps a long line whole when the formatted part fits', () => {
    const line = 'z'.repeat(300);
    const r = chunkBlocks([`h\n${line}\n${line}\n${line}`], 400, 10, (h, b) => `${h}\n${b}`);
    expect(r.messages.every((m) => m.includes(line))).toBe(true);
  });

  it('terminates for a tiny limit', () => {
    const r = chunkBlocks(['h\nabcdef'], 5, 3);
    expect(r.messages.length).toBeLessThanOrEqual(3);
  });
});
