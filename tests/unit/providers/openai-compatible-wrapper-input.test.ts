import { describe, expect, it } from 'vitest';
import {
  buildChatPrompt,
  isWrapperInput,
  parseInput,
} from '../../../src/providers/openai-compatible/agent-cli/wrapper-input.js';

const base = {
  systemPrompt: 'SYS',
  cwd: '/work',
  model: 'm',
  baseUrl: 'http://127.0.0.1:1/v1',
  mcpServers: {},
};

describe('wrapper input', () => {
  it('accepts a prompt, or parts without a prompt', () => {
    expect(isWrapperInput({ ...base, prompt: 'p' })).toBe(true);
    expect(isWrapperInput({ ...base, promptParts: ['a', 'b'] })).toBe(true);
    expect(isWrapperInput({ ...base, prompt: 'p', promptParts: ['a'] })).toBe(true);
  });

  it('rejects input without a prompt, with empty or non-string parts, or a non-string prompt', () => {
    expect(isWrapperInput({ ...base })).toBe(false);
    expect(isWrapperInput({ ...base, promptParts: [] })).toBe(false);
    expect(isWrapperInput({ ...base, promptParts: ['a', 1] })).toBe(false);
    expect(isWrapperInput({ ...base, promptParts: 'a' })).toBe(false);
    expect(isWrapperInput({ ...base, prompt: 5, promptParts: ['a'] })).toBe(false);
  });

  it('keeps promptParts when parsing and joins them into prompt when prompt is absent', () => {
    const parsed = parseInput(JSON.stringify({ ...base, promptParts: ['a\nb', 'c'] }));
    expect(parsed.promptParts).toEqual(['a\nb', 'c']);
    expect(parsed.prompt).toBe('a\nb\n\nc');
    const withPrompt = parseInput(JSON.stringify({ ...base, prompt: 'whole', promptParts: ['a'] }));
    expect(withPrompt.prompt).toBe('whole');
    expect(parseInput(JSON.stringify({ ...base, prompt: 'p' }))).not.toHaveProperty('promptParts');
  });

  it('builds one user message per part when splitHistoryMessages is on, workspace instructions on the last', () => {
    const split = { prompt: 'p', splitHistoryMessages: true };
    expect(buildChatPrompt({ ...split, promptParts: ['a', 'b', 'c'] }, ['WS1', 'WS2'])).toEqual([
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' },
      { role: 'user', content: 'c\n\nWS1\n\nWS2' },
    ]);
    expect(buildChatPrompt({ ...split, promptParts: ['a', 'b'] }, [])).toEqual([
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' },
    ]);
  });

  it('joins the parts into one user message by default, workspace instructions at the end', () => {
    expect(buildChatPrompt({ prompt: 'p', promptParts: ['a', 'b', 'c'] }, ['WS'])).toBe(
      'a\n\nb\n\nc\n\nWS',
    );
    expect(buildChatPrompt({ prompt: 'p', promptParts: ['a', 'b'], splitHistoryMessages: false }, [])).toBe(
      'a\n\nb',
    );
  });

  it('parses and validates splitHistoryMessages', () => {
    expect(parseInput(JSON.stringify({ ...base, promptParts: ['a'], splitHistoryMessages: true }))
      .splitHistoryMessages).toBe(true);
    expect(parseInput(JSON.stringify({ ...base, promptParts: ['a'] }))).not.toHaveProperty(
      'splitHistoryMessages',
    );
    expect(isWrapperInput({ ...base, promptParts: ['a'], splitHistoryMessages: 'yes' })).toBe(false);
  });

  it('passes a single part or no parts as one string', () => {
    expect(buildChatPrompt({ prompt: 'p', promptParts: ['only'], splitHistoryMessages: true }, ['WS'])).toBe(
      'only\n\nWS',
    );
    expect(buildChatPrompt({ prompt: 'whole' }, ['WS'])).toBe('whole');
  });
});
