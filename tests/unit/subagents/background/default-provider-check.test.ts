import { describe, expect, it, vi } from 'vitest';
import { TalondConfigSchema } from '../../../../src/core/config/config-schema.js';
import { warnIfDefaultBackgroundProviderDisabled } from '../../../../src/subagents/background/default-provider-check.js';

function registry(names: string[]) {
  return {
    hasProvider: (name: string) => names.includes(name),
    listEnabled: () => names,
  };
}

describe('warnIfDefaultBackgroundProviderDisabled', () => {
  it('warns when the default provider is not enabled', () => {
    const logger = { warn: vi.fn() };
    const warned = warnIfDefaultBackgroundProviderDisabled(
      { enabled: true, defaultProvider: 'openai-compatible' },
      registry(['claude-code']),
      logger,
    );
    expect(warned).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      {
        defaultProvider: 'openai-compatible',
        enabledProviders: ['claude-code'],
        fallbackProvider: 'claude-code',
      },
      expect.stringContaining('backgroundAgent.defaultProvider'),
    );
    const message = logger.warn.mock.calls[0][1] as string;
    expect(message).toContain('first enabled provider (claude-code)');
    expect(message).toContain('built-in profiles fail unless');
    expect(message).not.toContain('will fail');
  });

  it('stays quiet when the default provider is enabled', () => {
    const logger = { warn: vi.fn() };
    expect(
      warnIfDefaultBackgroundProviderDisabled(
        { enabled: true, defaultProvider: 'openai-compatible' },
        registry(['openai-compatible']),
        logger,
      ),
    ).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet when background agents are off', () => {
    const logger = { warn: vi.fn() };
    expect(
      warnIfDefaultBackgroundProviderDisabled(
        { enabled: false, defaultProvider: 'openai-compatible' },
        registry([]),
        logger,
      ),
    ).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet for an empty config, which resolves to claude-code', () => {
    const logger = { warn: vi.fn() };
    const { backgroundAgent } = TalondConfigSchema.parse({});
    expect(backgroundAgent.defaultProvider).toBe('claude-code');
    const enabled = Object.keys(backgroundAgent.providers).filter(
      (name) => backgroundAgent.providers[name]?.enabled,
    );
    expect(warnIfDefaultBackgroundProviderDisabled(backgroundAgent, registry(enabled), logger)).toBe(
      false,
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet when only gemini-cli is enabled and no default is set', () => {
    const logger = { warn: vi.fn() };
    const { backgroundAgent } = TalondConfigSchema.parse({
      backgroundAgent: { providers: { 'gemini-cli': { enabled: true, command: 'gemini' } } },
    });
    expect(backgroundAgent.defaultProvider).toBe('gemini-cli');
    expect(warnIfDefaultBackgroundProviderDisabled(backgroundAgent, registry(['gemini-cli']), logger)).toBe(
      false,
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
