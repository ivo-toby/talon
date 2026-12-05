import { describe, it, expect } from 'vitest';
import {
  checkContextBudget,
  compressionInputChars,
  DEFAULT_TRANSCRIPT_MAX_CHARS,
  observationReplayBudgetChars,
  observerTranscriptMaxChars,
} from '../../../../src/core/config/context-budget.js';
import { TalondConfigSchema } from '../../../../src/core/config/config-schema.js';

const omProvider = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  contextWindowTokens: 131_072,
  contextManagement: {
    enabled: true,
    triggerMetric: 'input_tokens',
    thresholdRatio: 0.7,
    recentMessageCount: 10,
    summarizer: 'session-observer',
    reflectionThresholdChars: 40_000,
    ...overrides,
  },
});

const subagents = (observerWindow?: number, reflectorWindow?: number) => ({
  'session-observer': {
    model: [{ provider: 'ollama', name: 'obs', ...(observerWindow ? { contextWindowTokens: observerWindow } : {}) }],
  },
  'session-reflector': {
    model: [{ provider: 'ollama', name: 'refl', ...(reflectorWindow ? { contextWindowTokens: reflectorWindow } : {}) }],
  },
});

describe('context budget', () => {
  it('derives the compression input budget from the smallest window in the chain', () => {
    const chain = {
      'session-observer': {
        model: [{ contextWindowTokens: 128_000 }, { contextWindowTokens: 32_000 }, {}],
      },
    };
    // 32,000 tokens × 3 chars × 0.75
    expect(compressionInputChars(chain, 'session-observer')).toBe(72_000);
  });

  it('returns undefined when no model declares a window', () => {
    expect(compressionInputChars({ 'session-observer': { model: [{}] } }, 'session-observer')).toBeUndefined();
    expect(compressionInputChars({}, 'session-observer')).toBeUndefined();
  });

  it('falls back to the fixed observer transcript cap', () => {
    expect(observerTranscriptMaxChars({}, 'session-observer')).toBe(DEFAULT_TRANSCRIPT_MAX_CHARS);
    expect(
      observerTranscriptMaxChars({ 'session-observer': { model: [{ contextWindowTokens: 200_000 }] } }, 'session-observer'),
    ).toBe(450_000);
  });

  it('never replays fewer observation chars than the reflection threshold', () => {
    expect(observationReplayBudgetChars(undefined)).toBe(20_000);
    expect(observationReplayBudgetChars(5_000)).toBe(20_000);
    expect(observationReplayBudgetChars(40_000)).toBe(40_000);
  });

  it('reports an error when the reflection threshold exceeds the reflector budget', () => {
    // reflector budget: 16,000 × 3 × 0.75 = 36,000 chars < 40,000
    const report = checkContextBudget({
      agentRunner: { providers: { titan: omProvider() } },
      subagents: subagents(128_000, 16_000),
    });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]!.path).toEqual([
      'agentRunner', 'providers', 'titan', 'contextManagement', 'reflectionThresholdChars',
    ]);
    expect(report.errors[0]!.message).toContain('36000');
  });

  it('warns about a risky threshold ratio and a missing compression window', () => {
    const report = checkContextBudget({
      agentRunner: { providers: { titan: omProvider({ thresholdRatio: 0.9 }) } },
      subagents: subagents(undefined, undefined),
    });
    expect(report.errors).toEqual([]);
    const messages = report.warnings.map((w) => w.message).join('\n');
    expect(messages).toContain('thresholdRatio 0.9');
    expect(messages).toContain('no contextWindowTokens');
  });

  it('warns when the rotation point is far beyond the observer budget', () => {
    // rotation: 1,000,000 × 0.8 × 3 = 2.4M chars; observer budget 8,000 × 2.25 = 18,000
    const report = checkContextBudget({
      agentRunner: {
        providers: { main: { ...omProvider({ thresholdRatio: 0.8 }), contextWindowTokens: 1_000_000 } },
      },
      subagents: subagents(8_000, 128_000),
    });
    expect(report.warnings.some((w) => w.message.includes('several rotations'))).toBe(true);
  });

  it('ignores disabled providers and providers without observational memory', () => {
    const report = checkContextBudget({
      agentRunner: {
        providers: {
          off: { ...omProvider({ thresholdRatio: 0.95 }), enabled: false },
          legacy: omProvider({ summarizer: 'session-summarizer' }),
        },
      },
      subagents: subagents(1_000, 1_000),
    });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('makes config validation fail on a reflection threshold that cannot fit', () => {
    const result = TalondConfigSchema.safeParse({
      agentRunner: { defaultProvider: 'titan', providers: { titan: { type: 'openai-compatible', command: 'node', ...omProvider() } } },
      subagents: subagents(128_000, 16_000),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes('reflectionThresholdChars'))).toBe(true);
    }
  });

  it('accepts contextWindowTokens on a subagent model', () => {
    const result = TalondConfigSchema.safeParse({ subagents: subagents(128_000, 128_000) });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.subagents['session-observer']!.model[0]!.contextWindowTokens).toBe(128_000);
    }
  });
});
