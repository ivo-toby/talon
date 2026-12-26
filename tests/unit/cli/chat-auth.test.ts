import { describe, it, expect } from 'vitest';
import { authOkLines } from '../../../src/cli/commands/chat-auth.js';

describe('authOkLines', () => {
  it('shows server-confirmed persona, not requested', () => {
    expect(authOkLines({ type: 'auth_ok', persona: 'ai-therapist' }, 'ai-therapist')).toEqual(['Persona: ai-therapist']);
  });
  it('shows confirmed persona even if it differs from requested', () => {
    expect(authOkLines({ type: 'auth_ok', persona: 'assistant' }, 'ai-therapist')).toEqual(['Persona: assistant']);
  });
  it('warns when server confirms nothing but persona was requested', () => {
    const lines = authOkLines({ type: 'auth_ok' }, 'ai-therapist');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Warning.*did not confirm.*ai-therapist/i);
  });
  it('shows nothing when no persona requested', () => {
    expect(authOkLines({ type: 'auth_ok' }, undefined)).toEqual([]);
    expect(authOkLines({ type: 'auth_ok', persona: 'assistant' }, undefined)).toEqual(['Persona: assistant']);
  });
});
