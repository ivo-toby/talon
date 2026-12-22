import { describe, it, expect } from 'vitest';
import {
  A2AConfigSchema,
  TalondConfigSchema,
  LangfuseConfigSchema,
  StorageConfigSchema,
  SandboxConfigSchema,
  ExecutionEnvResourceLimitsSchema,
  CapabilitiesSchema,
  MountConfigSchema,
  PersonaConfigSchema,
  SpritesConfigSchema,
  ChannelConfigSchema,
  IpcConfigSchema,
  QueueConfigSchema,
  SchedulerConfigSchema,
  AuthConfigSchema,
  VoiceConfigSchema,
  AgentRunnerConfigSchema,
  BackgroundAgentConfigSchema,
  ProviderConfigSchema,
  ImagesConfigSchema,
} from '../../../../src/core/config/config-schema.js';

// ---------------------------------------------------------------------------
// LangfuseConfigSchema
// ---------------------------------------------------------------------------

describe('LangfuseConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = LangfuseConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        enabled: false,
        publicKey: '',
        secretKey: '',
        baseUrl: 'https://cloud.langfuse.com',
        environment: 'production',
        exportMode: 'batched',
        flushAt: 20,
        flushIntervalSeconds: 5,
      });
    }
  });

  it('accepts a valid explicit config', () => {
    const result = LangfuseConfigSchema.safeParse({
      enabled: true,
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'https://us.cloud.langfuse.com',
      environment: 'staging',
      release: 'git-sha-123',
      exportMode: 'immediate',
      flushAt: 5,
      flushIntervalSeconds: 1,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.release).toBe('git-sha-123');
      expect(result.data.exportMode).toBe('immediate');
    }
  });

  it('rejects enabled=true without both API keys', () => {
    expect(
      LangfuseConfigSchema.safeParse({
        enabled: true,
        publicKey: '',
        secretKey: 'sk-lf-test',
      }).success,
    ).toBe(false);
    expect(
      LangfuseConfigSchema.safeParse({
        enabled: true,
        publicKey: 'pk-lf-test',
        secretKey: '',
      }).success,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// StorageConfigSchema
// ---------------------------------------------------------------------------

describe('StorageConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = StorageConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('sqlite');
      expect(result.data.path).toBe('data/talond.sqlite');
    }
  });

  it('accepts a valid explicit config', () => {
    const result = StorageConfigSchema.safeParse({ type: 'sqlite', path: '/tmp/test.db' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.path).toBe('/tmp/test.db');
    }
  });

  it('rejects an unknown storage type', () => {
    const result = StorageConfigSchema.safeParse({ type: 'postgres' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// SandboxConfigSchema
// ---------------------------------------------------------------------------

describe('SandboxConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = SandboxConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.runtime).toBe('docker');
      expect(result.data.image).toBe('talon-sandbox:latest');
      expect(result.data.maxConcurrent).toBe(3);
      expect(result.data.networkDefault).toBe('off');
      expect(result.data.idleTimeoutMs).toBe(30 * 60 * 1000);
      expect(result.data.hardTimeoutMs).toBe(60 * 60 * 1000);
      expect(result.data.resourceLimits.memoryMb).toBe(1024);
      expect(result.data.resourceLimits.cpus).toBe(1);
      expect(result.data.resourceLimits.pidsLimit).toBe(256);
    }
  });

  it('accepts apple-container runtime', () => {
    const result = SandboxConfigSchema.safeParse({ runtime: 'apple-container' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.runtime).toBe('apple-container');
    }
  });

  it('rejects an unknown runtime', () => {
    const result = SandboxConfigSchema.safeParse({ runtime: 'lxc' });
    expect(result.success).toBe(false);
  });

  it('rejects maxConcurrent below 1', () => {
    const result = SandboxConfigSchema.safeParse({ maxConcurrent: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects negative idleTimeoutMs', () => {
    const result = SandboxConfigSchema.safeParse({ idleTimeoutMs: -1 });
    expect(result.success).toBe(false);
  });

  it('accepts custom resourceLimits', () => {
    const result = SandboxConfigSchema.safeParse({
      resourceLimits: { memoryMb: 2048, cpus: 2, pidsLimit: 512 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resourceLimits.memoryMb).toBe(2048);
    }
  });
});

// ---------------------------------------------------------------------------
// CapabilitiesSchema
// ---------------------------------------------------------------------------

describe('CapabilitiesSchema', () => {
  it('parses an empty object with empty arrays', () => {
    const result = CapabilitiesSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.allow).toEqual([]);
      expect(result.data.requireApproval).toEqual([]);
    }
  });

  it('accepts allow and requireApproval lists', () => {
    const result = CapabilitiesSchema.safeParse({
      allow: ['read_file', 'list_dir'],
      requireApproval: ['write_file'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.allow).toContain('read_file');
      expect(result.data.requireApproval).toContain('write_file');
    }
  });

  it('rejects non-string items in allow', () => {
    const result = CapabilitiesSchema.safeParse({ allow: [42] });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// MountConfigSchema
// ---------------------------------------------------------------------------

describe('MountConfigSchema', () => {
  it('requires source and target', () => {
    expect(MountConfigSchema.safeParse({}).success).toBe(false);
    expect(MountConfigSchema.safeParse({ source: '/src' }).success).toBe(false);
    expect(MountConfigSchema.safeParse({ target: '/dst' }).success).toBe(false);
  });

  it('defaults mode to ro', () => {
    const result = MountConfigSchema.safeParse({ source: '/src', target: '/dst' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.mode).toBe('ro');
    }
  });

  it('accepts rw mode', () => {
    const result = MountConfigSchema.safeParse({ source: '/src', target: '/dst', mode: 'rw' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.mode).toBe('rw');
    }
  });

  it('rejects an invalid mode', () => {
    const result = MountConfigSchema.safeParse({ source: '/src', target: '/dst', mode: 'exec' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// PersonaConfigSchema
// ---------------------------------------------------------------------------

describe('PersonaConfigSchema', () => {
  it('requires a non-empty name', () => {
    expect(PersonaConfigSchema.safeParse({}).success).toBe(false);
    expect(PersonaConfigSchema.safeParse({ name: '' }).success).toBe(false);
  });

  it('parses a minimal persona with defaults', () => {
    const result = PersonaConfigSchema.safeParse({ name: 'assistant' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.model).toBe('claude-sonnet-5-5');
      expect(result.data.skills).toEqual([]);
      expect(result.data.capabilities.allow).toEqual([]);
      expect(result.data.mounts).toEqual([]);
      expect(result.data.systemPromptFile).toBeUndefined();
      expect(result.data.queryTimeoutMinutes).toBe(10);
      expect(result.data.maxConcurrent).toBeUndefined();
      expect(result.data.executionEnv).toBeUndefined();
      // Unset stays unset (personaAllowsNativeTools treats it as off).
      expect(result.data.nativeTools).toBeUndefined();
      expect(Object.keys(result.data)).not.toContain('reasoningEffort');
    }
  });

  it('accepts all supported persona reasoningEffort values', () => {
    const values = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

    for (const reasoningEffort of values) {
      const result = PersonaConfigSchema.safeParse({ name: 'assistant', reasoningEffort });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.reasoningEffort).toBe(reasoningEffort);
      }
    }
  });

  it('rejects unsupported persona reasoningEffort values', () => {
    expect(
      PersonaConfigSchema.safeParse({ name: 'assistant', reasoningEffort: 'extreme' }).success,
    ).toBe(false);
    expect(
      PersonaConfigSchema.safeParse({ name: 'assistant', reasoningEffort: 'gpt-5.4:xhigh' })
        .success,
    ).toBe(false);
  });

  it('accepts a fully-specified persona', () => {
    const result = PersonaConfigSchema.safeParse({
      name: 'researcher',
      model: 'claude-opus-4-6',
      provider: 'gemini-cli',
      reasoningEffort: 'high',
      systemPromptFile: '/prompts/researcher.md',
      queryTimeoutMinutes: 45,
      skills: ['web-search', 'code-runner'],
      capabilities: { allow: ['read_file'], requireApproval: [] },
      mounts: [{ source: '/data', target: '/workspace', mode: 'rw' }],
      maxConcurrent: 2,
      executionEnv: {
        sandboxDefault: true,
        baseSnapshot: 'node-22-bookworm',
        workingDirectory: '/workspace',
        resourceLimits: {
          cpus: 4,
          memoryMb: 8192,
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.name).toBe('researcher');
      expect(result.data.provider).toBe('gemini-cli');
      expect(result.data.reasoningEffort).toBe('high');
      expect(result.data.queryTimeoutMinutes).toBe(45);
      expect(result.data.maxConcurrent).toBe(2);
      expect(result.data.mounts).toHaveLength(1);
      expect(result.data.executionEnv).toEqual({
        sandboxDefault: true,
        baseSnapshot: 'node-22-bookworm',
        workingDirectory: '/workspace',
        resourceLimits: {
          cpus: 4,
          memoryMb: 8192,
          diskGb: 20,
        },
      });
    }
  });

  it('rejects maxConcurrent below 1', () => {
    const result = PersonaConfigSchema.safeParse({ name: 'bot', maxConcurrent: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects queryTimeoutMinutes outside the supported range', () => {
    expect(PersonaConfigSchema.safeParse({ name: 'bot', queryTimeoutMinutes: 0 }).success).toBe(
      false,
    );
    expect(PersonaConfigSchema.safeParse({ name: 'bot', queryTimeoutMinutes: 481 }).success).toBe(
      false,
    );
  });

  describe('PersonaConfigSchema — background overrides', () => {
    it('accepts optional backgroundProvider and backgroundModel', () => {
      const parsed = PersonaConfigSchema.parse({
        name: 'assistant',
        backgroundProvider: 'claude-code',
        backgroundModel: 'claude-sonnet-4-6',
      });
      expect(parsed.backgroundProvider).toBe('claude-code');
      expect(parsed.backgroundModel).toBe('claude-sonnet-4-6');
    });

    it('leaves backgroundProvider and backgroundModel absent from parsed output when omitted', () => {
      const parsed = PersonaConfigSchema.parse({ name: 'assistant' });
      expect(Object.keys(parsed)).not.toContain('backgroundProvider');
      expect(Object.keys(parsed)).not.toContain('backgroundModel');
    });

    it('rejects empty string backgroundProvider', () => {
      expect(() =>
        PersonaConfigSchema.parse({ name: 'assistant', backgroundProvider: '   ' }),
      ).toThrow();
    });

    it('rejects empty string backgroundModel', () => {
      expect(() => PersonaConfigSchema.parse({ name: 'assistant', backgroundModel: '' })).toThrow();
    });

    it('accepts backgroundModel without backgroundProvider at the schema level (cross-validation deferred to TalondConfigSchema)', () => {
      expect(() =>
        PersonaConfigSchema.parse({ name: 'assistant', backgroundModel: 'claude-sonnet-4-6' }),
      ).not.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// ExecutionEnvResourceLimitsSchema
// ---------------------------------------------------------------------------

describe('ExecutionEnvResourceLimitsSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = ExecutionEnvResourceLimitsSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        cpus: 2,
        memoryMb: 4096,
        diskGb: 20,
      });
    }
  });

  it('rejects invalid limits', () => {
    expect(ExecutionEnvResourceLimitsSchema.safeParse({ cpus: 0 }).success).toBe(false);
    expect(ExecutionEnvResourceLimitsSchema.safeParse({ memoryMb: 128 }).success).toBe(false);
    expect(ExecutionEnvResourceLimitsSchema.safeParse({ diskGb: 0 }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ChannelConfigSchema
// ---------------------------------------------------------------------------

describe('ChannelConfigSchema', () => {
  it('requires type and name', () => {
    expect(ChannelConfigSchema.safeParse({}).success).toBe(false);
    expect(ChannelConfigSchema.safeParse({ type: 'telegram' }).success).toBe(false);
    expect(ChannelConfigSchema.safeParse({ name: 'main' }).success).toBe(false);
  });

  it('defaults enabled to true and config to {}', () => {
    const result = ChannelConfigSchema.safeParse({ type: 'telegram', name: 'main' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.enabled).toBe(true);
      expect(result.data.config).toEqual({});
      expect(result.data.tokenRef).toBeUndefined();
    }
  });

  it('accepts all supported channel types', () => {
    const types = ['telegram', 'whatsapp', 'slack', 'email', 'discord'] as const;
    for (const type of types) {
      const result = ChannelConfigSchema.safeParse({ type, name: type });
      expect(result.success).toBe(true);
    }
  });

  it('rejects an unknown channel type', () => {
    const result = ChannelConfigSchema.safeParse({ type: 'signal', name: 'signal' });
    expect(result.success).toBe(false);
  });

  it('rejects an empty name', () => {
    const result = ChannelConfigSchema.safeParse({ type: 'telegram', name: '' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// IpcConfigSchema
// ---------------------------------------------------------------------------

describe('IpcConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = IpcConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.pollIntervalMs).toBe(500);
      expect(result.data.daemonSocketDir).toBe('data/ipc/daemon');
    }
  });

  it('rejects pollIntervalMs below 100', () => {
    const result = IpcConfigSchema.safeParse({ pollIntervalMs: 99 });
    expect(result.success).toBe(false);
  });

  it('accepts pollIntervalMs of exactly 100', () => {
    const result = IpcConfigSchema.safeParse({ pollIntervalMs: 100 });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// QueueConfigSchema
// ---------------------------------------------------------------------------

describe('QueueConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = QueueConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxAttempts).toBe(3);
      expect(result.data.backoffBaseMs).toBe(1000);
      expect(result.data.backoffMaxMs).toBe(60000);
      expect(result.data.concurrencyLimit).toBe(5);
    }
  });

  it('rejects maxAttempts below 1', () => {
    const result = QueueConfigSchema.safeParse({ maxAttempts: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects concurrencyLimit below 1', () => {
    const result = QueueConfigSchema.safeParse({ concurrencyLimit: 0 });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// SchedulerConfigSchema
// ---------------------------------------------------------------------------

describe('SchedulerConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = SchedulerConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.tickIntervalMs).toBe(5000);
    }
  });

  it('rejects tickIntervalMs below 1000', () => {
    const result = SchedulerConfigSchema.safeParse({ tickIntervalMs: 999 });
    expect(result.success).toBe(false);
  });

  it('accepts tickIntervalMs of exactly 1000', () => {
    const result = SchedulerConfigSchema.safeParse({ tickIntervalMs: 1000 });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AuthConfigSchema
// ---------------------------------------------------------------------------

describe('AuthConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = AuthConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.mode).toBe('subscription');
      expect(result.data.apiKey).toBeUndefined();
    }
  });

  it('accepts api_key mode with an apiKey', () => {
    const result = AuthConfigSchema.safeParse({ mode: 'api_key', apiKey: 'sk-test-abc123' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.mode).toBe('api_key');
      expect(result.data.apiKey).toBe('sk-test-abc123');
    }
  });

  it('accepts subscription mode without apiKey', () => {
    const result = AuthConfigSchema.safeParse({ mode: 'subscription' });
    expect(result.success).toBe(true);
  });

  it('rejects an unknown auth mode', () => {
    const result = AuthConfigSchema.safeParse({ mode: 'oauth' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// VoiceConfigSchema
// ---------------------------------------------------------------------------

describe('VoiceConfigSchema', () => {
  it('leaves the operator voice rate optional without a default', () => {
    const result = VoiceConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.usdPerMinute).toBeUndefined();
  });

  it('accepts zero and finite non-negative rates', () => {
    expect(VoiceConfigSchema.safeParse({ usdPerMinute: 0 }).success).toBe(true);
    expect(VoiceConfigSchema.safeParse({ usdPerMinute: 0.06 }).success).toBe(true);
  });

  it('rejects negative and non-finite rates', () => {
    expect(VoiceConfigSchema.safeParse({ usdPerMinute: -0.01 }).success).toBe(false);
    expect(VoiceConfigSchema.safeParse({ usdPerMinute: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(VoiceConfigSchema.safeParse({ usdPerMinute: Number.NaN }).success).toBe(false);
  });
});

describe('AgentRunnerConfigSchema default provider', () => {
  const claude = { enabled: true, command: 'claude' };
  const openai = { enabled: true, command: '' };

  it('resolves an empty config to claude-code', () => {
    expect(AgentRunnerConfigSchema.parse({}).defaultProvider).toBe('claude-code');
  });

  it('resolves to claude-code when nothing is enabled', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        providers: { 'claude-code': { enabled: false, command: 'claude' } },
      }).defaultProvider,
    ).toBe('claude-code');
  });

  it('resolves to the first enabled provider when only another one is enabled', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        providers: {
          'claude-code': { enabled: false, command: 'claude' },
          'gemini-cli': { enabled: true, command: 'gemini' },
        },
      }).defaultProvider,
    ).toBe('gemini-cli');
  });

  it('resolves to openai-compatible when it is enabled and no default is set', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        providers: { 'claude-code': claude, 'openai-compatible': openai },
      }).defaultProvider,
    ).toBe('openai-compatible');
  });

  it('resolves to an enabled alias whose type is openai-compatible', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        providers: {
          'claude-code': claude,
          'ollama-mac': { ...openai, type: 'openai-compatible' },
        },
      }).defaultProvider,
    ).toBe('ollama-mac');
  });

  it('prefers the provider named openai-compatible over an alias', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        providers: {
          'ollama-mac': { ...openai, type: 'openai-compatible' },
          'openai-compatible': openai,
        },
      }).defaultProvider,
    ).toBe('openai-compatible');
  });

  it('ignores a disabled alias', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        providers: {
          'claude-code': claude,
          'ollama-mac': { ...openai, enabled: false, type: 'openai-compatible' },
        },
      }).defaultProvider,
    ).toBe('claude-code');
  });

  it('keeps an explicit default that is not the resolver pick', () => {
    expect(
      AgentRunnerConfigSchema.parse({
        defaultProvider: 'gemini-cli',
        providers: {
          'gemini-cli': { enabled: true, command: 'gemini' },
          'openai-compatible': openai,
        },
      }).defaultProvider,
    ).toBe('gemini-cli');
  });
});

describe('TalondConfigSchema persona checks use the resolved agentRunner default', () => {
  it('rejects reasoningEffort when the resolved default is openai-compatible in chat mode', () => {
    const result = TalondConfigSchema.safeParse({
      personas: [{ name: 'a', reasoningEffort: 'high' }],
      agentRunner: {
        providers: {
          'claude-code': { enabled: true, command: 'claude' },
          'openai-compatible': { enabled: true, command: 'node' },
        },
      },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toMatch(/reasoningEffort/);
  });

  it('checks the persona against the pinned provider when the default is explicit', () => {
    const result = TalondConfigSchema.safeParse({
      personas: [{ name: 'a', reasoningEffort: 'high' }],
      agentRunner: {
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': { enabled: true, command: 'claude' },
          'openai-compatible': { enabled: true, command: 'node' },
        },
      },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toMatch(/provider \\"claude-code\\"/);
  });

  it('rejects a codex-cli default that cannot disable native tools', () => {
    const result = TalondConfigSchema.safeParse({
      personas: [{ name: 'a' }],
      agentRunner: {
        providers: { 'codex-cli': { enabled: true, command: 'codex' } },
      },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toMatch(/codex-cli/);
  });
});

// ---------------------------------------------------------------------------
// BackgroundAgentConfigSchema
// ---------------------------------------------------------------------------

describe('BackgroundAgentConfigSchema', () => {
  it('defaults the background provider to claude-code when openai-compatible is not enabled', () => {
    expect(BackgroundAgentConfigSchema.parse({}).defaultProvider).toBe('claude-code');
    expect(
      BackgroundAgentConfigSchema.parse({
        providers: {
          'claude-code': { enabled: true, command: 'claude' },
          'openai-compatible': { enabled: false, command: '' },
        },
      }).defaultProvider,
    ).toBe('claude-code');
  });

  it('defaults the background provider to openai-compatible when it is enabled', () => {
    expect(
      BackgroundAgentConfigSchema.parse({
        providers: {
          'claude-code': { enabled: true, command: 'claude' },
          'openai-compatible': { enabled: true, command: '' },
        },
      }).defaultProvider,
    ).toBe('openai-compatible');
  });

  it('defaults to the first enabled provider when only another one is enabled', () => {
    expect(
      BackgroundAgentConfigSchema.parse({
        providers: { 'gemini-cli': { enabled: true, command: 'gemini' } },
      }).defaultProvider,
    ).toBe('gemini-cli');
  });

  it('defaults the background provider to an enabled alias of type openai-compatible', () => {
    expect(
      BackgroundAgentConfigSchema.parse({
        providers: {
          'claude-code': { enabled: true, command: 'claude' },
          'ollama-mac': { enabled: true, command: 'node', type: 'openai-compatible' },
        },
      }).defaultProvider,
    ).toBe('ollama-mac');
  });

  it('keeps an explicit background default provider', () => {
    expect(
      BackgroundAgentConfigSchema.parse({
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': { enabled: true, command: 'claude' },
          'openai-compatible': { enabled: true, command: '' },
        },
      }).defaultProvider,
    ).toBe('claude-code');
  });

  it('parses an empty object with defaults', () => {
    const result = BackgroundAgentConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        enabled: true,
        maxConcurrent: 3,
        defaultTimeoutMinutes: 30,
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': {
            enabled: true,
            command: 'claude',
            contextWindowTokens: 200000,
          },
        },
      });
    }
  });

  it('accepts explicit overrides', () => {
    const result = BackgroundAgentConfigSchema.safeParse({
      enabled: false,
      maxConcurrent: 5,
      defaultTimeoutMinutes: 120,
      defaultProvider: 'claude-code',
      providers: {
        'claude-code': {
          enabled: true,
          command: '/usr/local/bin/claude',
          contextWindowTokens: 250000,
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.enabled).toBe(false);
      expect(result.data.maxConcurrent).toBe(5);
      expect(result.data.defaultTimeoutMinutes).toBe(120);
      expect(result.data.defaultProvider).toBe('claude-code');
      expect(result.data.providers['claude-code']).toEqual({
        enabled: true,
        command: '/usr/local/bin/claude',
        contextWindowTokens: 250000,
      });
    }
  });

  it('rejects maxConcurrent below 1', () => {
    const result = BackgroundAgentConfigSchema.safeParse({ maxConcurrent: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects maxConcurrent above 10', () => {
    const result = BackgroundAgentConfigSchema.safeParse({ maxConcurrent: 11 });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// SpritesConfigSchema
// ---------------------------------------------------------------------------

describe('SpritesConfigSchema', () => {
  it('parses an empty object with defaults', () => {
    const result = SpritesConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        enabled: false,
        token: '',
        apiBaseUrl: 'https://api.sprites.dev',
        workingDirectory: '/workspace',
        createTimeoutMs: 60_000,
        execTimeoutMs: 20 * 60 * 1000,
        autoDestroyOnCompletion: true,
        resourceLimits: {
          cpus: 2,
          memoryMb: 4096,
          diskGb: 20,
        },
      });
      expect(result.data.defaultBaseSnapshot).toBeUndefined();
    }
  });

  it('requires token when sprites are enabled', () => {
    const result = SpritesConfigSchema.safeParse({
      enabled: true,
      token: '',
    });
    expect(result.success).toBe(false);
  });

  it('accepts a fully-specified sprites config', () => {
    const result = SpritesConfigSchema.safeParse({
      enabled: true,
      token: 'sprites-token',
      apiBaseUrl: 'https://sprites.internal',
      defaultBaseSnapshot: 'node-22-bookworm',
      workingDirectory: '/workspace/app',
      createTimeoutMs: 75_000,
      execTimeoutMs: 42_000,
      autoDestroyOnCompletion: false,
      resourceLimits: {
        cpus: 4,
        memoryMb: 8192,
        diskGb: 40,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.defaultBaseSnapshot).toBe('node-22-bookworm');
      expect(result.data.resourceLimits.cpus).toBe(4);
      expect(result.data.autoDestroyOnCompletion).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// ProviderConfigSchema / AgentRunnerConfigSchema
// ---------------------------------------------------------------------------

describe('ProviderConfigSchema', () => {
  it('accepts a boolean options.splitHistoryMessages and rejects other types', () => {
    const parse = (value: unknown) =>
      ProviderConfigSchema.safeParse({
        command: 'node',
        options: { splitHistoryMessages: value },
      });
    expect(parse(true).success).toBe(true);
    expect(parse(false).success).toBe(true);
    expect(parse('yes').success).toBe(false);
  });

  it('parses provider defaults', () => {
    const result = ProviderConfigSchema.safeParse({ command: 'claude' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        enabled: false,
        command: 'claude',
        contextWindowTokens: 200000,
      });
    }
  });

  it('accepts an implementation type for provider aliases', () => {
    const result = ProviderConfigSchema.safeParse({
      enabled: true,
      type: 'openai-compatible',
      command: 'node',
      contextWindowTokens: 128000,
      options: {
        baseUrl: 'http://mac.local:11434/v1',
        defaultModel: 'qwen3-coder:30b',
        providerId: 'ollama-mac',
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('openai-compatible');
      expect(result.data.options?.providerId).toBe('ollama-mac');
    }
  });

  it('rejects an empty implementation type', () => {
    const result = ProviderConfigSchema.safeParse({
      type: '   ',
      command: 'node',
    });
    expect(result.success).toBe(false);
  });
});

describe('AgentRunnerConfigSchema', () => {
  it('parses defaults with a Claude provider', () => {
    const result = AgentRunnerConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        defaultProvider: 'claude-code',
        steering: true,
        providers: {
          'claude-code': {
            enabled: true,
            command: 'claude',
            contextWindowTokens: 200000,
            contextManagement: {
              enabled: true,
              triggerMetric: 'cache_read_input_tokens',
              thresholdRatio: 0.5,
              recentMessageCount: 10,
              summarizer: 'session-summarizer',
              reflectionThresholdChars: 40_000,
            },
          },
        },
      });
    }
  });

  it('accepts explicit contextManagement overrides', () => {
    const result = AgentRunnerConfigSchema.safeParse({
      defaultProvider: 'claude-code',
      providers: {
        'claude-code': {
          enabled: true,
          command: '/usr/local/bin/claude',
          contextWindowTokens: 1000000,
          contextManagement: {
            enabled: true,
            triggerMetric: 'cache_read_input_tokens',
            thresholdRatio: 0.5,
            recentMessageCount: 12,
            summarizer: 'session-summarizer',
          },
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.providers['claude-code']).toEqual({
        enabled: true,
        command: '/usr/local/bin/claude',
        contextWindowTokens: 1000000,
        contextManagement: {
          enabled: true,
          triggerMetric: 'cache_read_input_tokens',
          thresholdRatio: 0.5,
          recentMessageCount: 12,
          summarizer: 'session-summarizer',
          reflectionThresholdChars: 40_000,
        },
      });
    }
  });

  it('accepts cache creation and total trigger metrics', () => {
    const creationMetricResult = AgentRunnerConfigSchema.safeParse({
      providers: {
        'claude-code': {
          enabled: true,
          command: 'claude',
          contextWindowTokens: 200000,
          contextManagement: {
            enabled: true,
            triggerMetric: 'cache_creation_input_tokens',
            thresholdRatio: 0.5,
            recentMessageCount: 10,
            summarizer: 'session-summarizer',
          },
        },
      },
    });
    expect(creationMetricResult.success).toBe(true);

    const totalMetricResult = AgentRunnerConfigSchema.safeParse({
      providers: {
        'claude-code': {
          enabled: true,
          command: 'claude',
          contextWindowTokens: 200000,
          contextManagement: {
            enabled: true,
            triggerMetric: 'cache_total_input_tokens',
            thresholdRatio: 0.5,
            recentMessageCount: 10,
            summarizer: 'session-summarizer',
          },
        },
      },
    });
    expect(totalMetricResult.success).toBe(true);
  });

  it('rejects invalid contextManagement.thresholdRatio values', () => {
    expect(
      AgentRunnerConfigSchema.safeParse({
        providers: {
          'claude-code': {
            enabled: true,
            command: 'claude',
            contextWindowTokens: 200000,
            contextManagement: {
              enabled: true,
              triggerMetric: 'cache_read_input_tokens',
              thresholdRatio: -0.1,
              recentMessageCount: 10,
              summarizer: 'session-summarizer',
            },
          },
        },
      }).success,
    ).toBe(false);

    expect(
      AgentRunnerConfigSchema.safeParse({
        providers: {
          'claude-code': {
            enabled: true,
            command: 'claude',
            contextWindowTokens: 200000,
            contextManagement: {
              enabled: true,
              triggerMetric: 'cache_read_input_tokens',
              thresholdRatio: 1.1,
              recentMessageCount: 10,
              summarizer: 'session-summarizer',
            },
          },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects unsupported contextManagement.triggerMetric values', () => {
    const result = AgentRunnerConfigSchema.safeParse({
      providers: {
        'claude-code': {
          enabled: true,
          command: 'claude',
          contextWindowTokens: 200000,
          contextManagement: {
            enabled: true,
            triggerMetric: 'cache_write_input_tokens',
            thresholdRatio: 0.4,
            recentMessageCount: 10,
            summarizer: 'session-summarizer',
          },
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects enabled contextManagement without a summarizer', () => {
    const result = AgentRunnerConfigSchema.safeParse({
      providers: {
        'claude-code': {
          enabled: true,
          command: 'claude',
          contextWindowTokens: 200000,
          contextManagement: {
            enabled: true,
            triggerMetric: 'cache_read_input_tokens',
            thresholdRatio: 0.4,
            recentMessageCount: 10,
          },
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects enabled contextManagement with a whitespace-only summarizer', () => {
    const result = AgentRunnerConfigSchema.safeParse({
      providers: {
        'claude-code': {
          enabled: true,
          command: 'claude',
          contextWindowTokens: 200000,
          contextManagement: {
            enabled: true,
            triggerMetric: 'cache_read_input_tokens',
            thresholdRatio: 0.5,
            recentMessageCount: 10,
            summarizer: '   ',
          },
        },
      },
    });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ImagesConfigSchema
// ---------------------------------------------------------------------------

describe('ImagesConfigSchema', () => {
  it('parses an empty object with the approved defaults', () => {
    const result = ImagesConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxInputBytes).toBe(10485760);
      expect(result.data.maxPerMessage).toBe(5);
      expect(result.data.maxPerInspection).toBe(5);
      expect(result.data.maxEdge).toBe(4096);
      expect(result.data.jpegQuality).toBe(85);
      expect(result.data.retentionHours).toBe(24);
      expect(result.data).toEqual({
        maxInputBytes: 10485760,
        maxPerMessage: 5,
        maxPerInspection: 5,
        maxEdge: 4096,
        jpegQuality: 85,
        maxInputPixels: 100_000_000,
        maxNormalizedBytes: 3_750_000,
        retentionHours: 24,
      });
    }
  });

  it('accepts explicit overrides for every field', () => {
    const result = ImagesConfigSchema.safeParse({
      maxInputBytes: 5242880,
      maxPerMessage: 10,
      maxPerInspection: 3,
      maxEdge: 2048,
      jpegQuality: 92,
      maxInputPixels: 20_000_000,
      maxNormalizedBytes: 1_000_000,
      retentionHours: 6,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        maxInputBytes: 5242880,
        maxPerMessage: 10,
        maxPerInspection: 3,
        maxEdge: 2048,
        jpegQuality: 92,
        maxInputPixels: 20_000_000,
        maxNormalizedBytes: 1_000_000,
        retentionHours: 6,
      });
    }
  });

  it('accepts the lower boundary of every positive-integer field', () => {
    const result = ImagesConfigSchema.safeParse({
      maxInputBytes: 1,
      maxPerMessage: 1,
      maxPerInspection: 1,
      maxEdge: 1,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxInputBytes).toBe(1);
      expect(result.data.maxPerMessage).toBe(1);
      expect(result.data.maxPerInspection).toBe(1);
      expect(result.data.maxEdge).toBe(1);
    }
  });

  it('rejects zero, negative, and fractional maxInputBytes', () => {
    expect(ImagesConfigSchema.safeParse({ maxInputBytes: 0 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxInputBytes: -1 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxInputBytes: -10485760 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxInputBytes: 1048576.5 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxInputBytes: '10485760' }).success).toBe(false);
  });

  it('caps maxInputPixels at sharp\'s own default limit', () => {
    expect(ImagesConfigSchema.safeParse({ maxInputPixels: 268_402_689 }).success).toBe(true);
    expect(ImagesConfigSchema.safeParse({ maxInputPixels: 268_402_690 }).success).toBe(false);
  });

  it('rejects zero, negative, and fractional maxInputPixels and maxNormalizedBytes', () => {
    for (const key of ['maxInputPixels', 'maxNormalizedBytes']) {
      expect(ImagesConfigSchema.safeParse({ [key]: 0 }).success).toBe(false);
      expect(ImagesConfigSchema.safeParse({ [key]: -1 }).success).toBe(false);
      expect(ImagesConfigSchema.safeParse({ [key]: 1.5 }).success).toBe(false);
    }
  });

  it('rejects zero, negative, and fractional maxPerMessage', () => {
    expect(ImagesConfigSchema.safeParse({ maxPerMessage: 0 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxPerMessage: -3 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxPerMessage: 2.5 }).success).toBe(false);
  });

  it('rejects zero, negative, and fractional maxPerInspection', () => {
    expect(ImagesConfigSchema.safeParse({ maxPerInspection: 0 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxPerInspection: -1 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxPerInspection: 5.5 }).success).toBe(false);
  });

  it('keeps upload slots and Inspection counts independent', () => {
    const narrowInspection = ImagesConfigSchema.safeParse({
      maxPerMessage: 5,
      maxPerInspection: 1,
    });
    expect(narrowInspection.success).toBe(true);
    if (narrowInspection.success) {
      expect(narrowInspection.data.maxPerMessage).toBe(5);
      expect(narrowInspection.data.maxPerInspection).toBe(1);
    }

    const narrowUploads = ImagesConfigSchema.safeParse({
      maxPerMessage: 1,
      maxPerInspection: 12,
    });
    expect(narrowUploads.success).toBe(true);
    if (narrowUploads.success) {
      expect(narrowUploads.data.maxPerMessage).toBe(1);
      expect(narrowUploads.data.maxPerInspection).toBe(12);
    }
  });

  it('rejects zero, negative, and fractional maxEdge', () => {
    expect(ImagesConfigSchema.safeParse({ maxEdge: 0 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxEdge: -4096 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ maxEdge: 4095.5 }).success).toBe(false);
  });

  it('accepts JPEG quality at both ends of 1-100', () => {
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 1 }).success).toBe(true);
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 85 }).success).toBe(true);
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 100 }).success).toBe(true);
  });

  it('rejects JPEG quality outside 1-100 and non-integer quality', () => {
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 0 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ jpegQuality: -1 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 101 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 85.5 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ jpegQuality: 'high' }).success).toBe(false);
  });

  it('rejects zero and negative retentionHours', () => {
    expect(ImagesConfigSchema.safeParse({ retentionHours: 0 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ retentionHours: -24 }).success).toBe(false);
    expect(ImagesConfigSchema.safeParse({ retentionHours: '24' }).success).toBe(false);
  });

  it('accepts fractional retentionHours (retention is positive hours, not an integer count)', () => {
    const result = ImagesConfigSchema.safeParse({ retentionHours: 0.5 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.retentionHours).toBe(0.5);
    }
  });

  it('strips unknown images fields', () => {
    const result = ImagesConfigSchema.safeParse({ maxInputBytes: 1024, unknownLimit: 7 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxInputBytes).toBe(1024);
      expect((result.data as Record<string, unknown>)['unknownLimit']).toBeUndefined();
    }
  });

  it('is registered in TalondConfigSchema with defaults', () => {
    const result = TalondConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.images).toEqual({
        maxInputBytes: 10485760,
        maxPerMessage: 5,
        maxPerInspection: 5,
        maxEdge: 4096,
        jpegQuality: 85,
        maxInputPixels: 100_000_000,
        maxNormalizedBytes: 3_750_000,
        retentionHours: 24,
      });
    }
  });

  it('merges a partial images override with the remaining defaults', () => {
    const result = TalondConfigSchema.safeParse({
      images: { maxPerMessage: 2, jpegQuality: 70 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.images.maxPerMessage).toBe(2);
      expect(result.data.images.jpegQuality).toBe(70);
      expect(result.data.images.maxInputBytes).toBe(10485760);
      expect(result.data.images.maxPerInspection).toBe(5);
      expect(result.data.images.maxEdge).toBe(4096);
      expect(result.data.images.retentionHours).toBe(24);
    }
  });

  it('rejects an invalid images override at the root', () => {
    expect(TalondConfigSchema.safeParse({ images: { jpegQuality: 0 } }).success).toBe(false);
    expect(TalondConfigSchema.safeParse({ images: { maxEdge: -1 } }).success).toBe(false);
    expect(TalondConfigSchema.safeParse({ images: { retentionHours: 0 } }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TalondConfigSchema (root)
// ---------------------------------------------------------------------------

describe('TalondConfigSchema built-in profile names', () => {
  it('accepts a persona named after a built-in profile', () => {
    for (const name of ['researcher', 'script-writer']) {
      const r = TalondConfigSchema.safeParse({
        personas: [{ name, model: 'claude-sonnet-4-6' }],
      });
      expect(r.success).toBe(true);
    }
  });
});

describe('TalondConfigSchema', () => {
  it('parses an empty object — all defaults applied', () => {
    const result = TalondConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.logLevel).toBe('info');
      expect(result.data.dataDir).toBe('data');
      expect(result.data.channels).toEqual([]);
      expect(result.data.personas).toEqual([]);
      expect(result.data.storage.type).toBe('sqlite');
      expect(result.data.ipc.pollIntervalMs).toBe(500);
      expect(result.data.queue.maxAttempts).toBe(3);
      expect(result.data.scheduler.tickIntervalMs).toBe(5000);
      expect(result.data.auth.mode).toBe('subscription');
      expect(result.data.agentRunner).toEqual({
        defaultProvider: 'claude-code',
        steering: true,
        providers: {
          'claude-code': {
            enabled: true,
            command: 'claude',
            contextWindowTokens: 200000,
            contextManagement: {
              enabled: true,
              triggerMetric: 'cache_read_input_tokens',
              thresholdRatio: 0.5,
              recentMessageCount: 10,
              summarizer: 'session-summarizer',
              reflectionThresholdChars: 40_000,
            },
          },
        },
      });
      expect(result.data.backgroundAgent).toEqual({
        enabled: true,
        maxConcurrent: 3,
        defaultTimeoutMinutes: 30,
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': {
            enabled: true,
            command: 'claude',
            contextWindowTokens: 200000,
          },
        },
      });
      expect(result.data.sprites).toEqual({
        enabled: false,
        token: '',
        apiBaseUrl: 'https://api.sprites.dev',
        workingDirectory: '/workspace',
        createTimeoutMs: 60_000,
        execTimeoutMs: 20 * 60 * 1000,
        autoDestroyOnCompletion: true,
        resourceLimits: {
          cpus: 2,
          memoryMb: 4096,
          diskGb: 20,
        },
      });
      expect(result.data.langfuse).toEqual({
        enabled: false,
        publicKey: '',
        secretKey: '',
        baseUrl: 'https://cloud.langfuse.com',
        environment: 'production',
        exportMode: 'batched',
        flushAt: 20,
        flushIntervalSeconds: 5,
      });
    }
  });

  it('accepts a fully-specified configuration', () => {
    const result = TalondConfigSchema.safeParse({
      logLevel: 'debug',
      dataDir: '/var/lib/talon',
      storage: { type: 'sqlite', path: '/var/lib/talon/db.sqlite' },
      sandbox: { runtime: 'docker', maxConcurrent: 5 },
      channels: [{ type: 'telegram', name: 'main', tokenRef: 'TELEGRAM_TOKEN' }],
      personas: [{ name: 'helper', model: 'claude-sonnet-4-6' }],
      ipc: { pollIntervalMs: 250 },
      queue: { maxAttempts: 5 },
      scheduler: { tickIntervalMs: 10000 },
      auth: { mode: 'api_key', apiKey: 'sk-ant-test' },
      agentRunner: {
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': {
            enabled: true,
            command: '/opt/bin/claude-sdk',
            contextWindowTokens: 220000,
            contextManagement: {
              enabled: true,
              triggerMetric: 'cache_read_input_tokens',
              thresholdRatio: 0.6,
              recentMessageCount: 8,
              summarizer: 'session-summarizer',
            },
          },
        },
      },
      backgroundAgent: {
        enabled: false,
        maxConcurrent: 2,
        defaultTimeoutMinutes: 45,
        defaultProvider: 'claude-code',
        providers: {
          'claude-code': {
            enabled: true,
            command: '/opt/bin/claude',
            contextWindowTokens: 220000,
          },
        },
      },
      sprites: {
        enabled: true,
        token: 'sprites-token',
        defaultBaseSnapshot: 'node-22-bookworm',
        workingDirectory: '/workspace',
        resourceLimits: {
          cpus: 4,
          memoryMb: 8192,
          diskGb: 40,
        },
      },
      langfuse: {
        enabled: true,
        publicKey: 'pk-lf-prod',
        secretKey: 'sk-lf-prod',
        baseUrl: 'https://us.cloud.langfuse.com',
        environment: 'staging',
        release: 'abcdef1234',
        exportMode: 'immediate',
        flushAt: 3,
        flushIntervalSeconds: 1,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.logLevel).toBe('debug');
      expect(result.data.channels).toHaveLength(1);
      expect(result.data.personas).toHaveLength(1);
      expect(result.data.backgroundAgent.enabled).toBe(false);
      expect(result.data.sprites.enabled).toBe(true);
      expect(result.data.sprites.resourceLimits.diskGb).toBe(40);
      expect(result.data.langfuse.release).toBe('abcdef1234');
    }
  });

  it('rejects an ordinary browser-voice channel when voice is enabled', () => {
    const result = TalondConfigSchema.safeParse({
      voice: { enabled: true },
      channels: [{ type: 'terminal', name: 'browser-voice' }],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ['channels', 0, 'name'] }),
      );
    }
  });

  it('allows an ordinary browser-voice channel while voice is disabled', () => {
    const result = TalondConfigSchema.safeParse({
      voice: { enabled: false },
      channels: [{ type: 'terminal', name: 'browser-voice' }],
    });

    expect(result.success).toBe(true);
  });

  it('accepts openai-compatible provider options for both main and background agents', () => {
    const result = TalondConfigSchema.safeParse({
      agentRunner: {
        defaultProvider: 'openai-compatible',
        providers: {
          'openai-compatible': {
            enabled: true,
            command: 'node',
            contextWindowTokens: 256000,
            contextManagement: {
              enabled: true,
              triggerMetric: 'input_tokens',
              thresholdRatio: 0.75,
              recentMessageCount: 10,
              summarizer: 'session-summarizer',
            },
            options: {
              defaultModel: 'qwen3-coder:30b',
              baseUrl: 'http://127.0.0.1:11434/v1',
            },
          },
        },
      },
      backgroundAgent: {
        defaultProvider: 'openai-compatible',
        providers: {
          'openai-compatible': {
            enabled: true,
            command: 'node',
            contextWindowTokens: 256000,
            options: {
              defaultModel: 'qwen3-coder:30b',
              baseUrl: 'http://127.0.0.1:11434/v1',
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agentRunner.defaultProvider).toBe('openai-compatible');
      expect(result.data.backgroundAgent.defaultProvider).toBe('openai-compatible');
      expect(result.data.agentRunner.providers['openai-compatible']?.options).toEqual({
        defaultModel: 'qwen3-coder:30b',
        baseUrl: 'http://127.0.0.1:11434/v1',
      });
      expect(result.data.backgroundAgent.providers['openai-compatible']?.options).toEqual({
        defaultModel: 'qwen3-coder:30b',
        baseUrl: 'http://127.0.0.1:11434/v1',
      });
    }
  });

  it('rejects an invalid logLevel', () => {
    const result = TalondConfigSchema.safeParse({ logLevel: 'verbose' });
    expect(result.success).toBe(false);
  });

  it('accepts all valid logLevel values', () => {
    const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
    for (const level of levels) {
      const result = TalondConfigSchema.safeParse({ logLevel: level });
      expect(result.success).toBe(true);
    }
  });

  it('ignores extra top-level fields (strips by default)', () => {
    const result = TalondConfigSchema.safeParse({ unknownField: 'value' });
    // Zod strips unknown fields by default — parse should still succeed
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>)['unknownField']).toBeUndefined();
    }
  });

  describe('TalondConfigSchema — nativeTools provider validation', () => {
    it('accepts nativeTools: false with an openai-compatible provider', () => {
      const parsed = TalondConfigSchema.parse({
        personas: [{ name: 'public-bot', provider: 'local-llm', nativeTools: false }],
        agentRunner: {
          defaultProvider: 'local-llm',
          providers: {
            'local-llm': { enabled: true, type: 'openai-compatible', command: 'node' },
          },
        },
      });
      expect(parsed.personas[0]!.nativeTools).toBe(false);
    });

    it('rejects codex-cli when native tools are off by default', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'coder', provider: 'codex-work' }],
          agentRunner: {
            defaultProvider: 'codex-work',
            providers: {
              'codex-work': { enabled: true, type: 'codex-cli', command: 'codex' },
            },
          },
        }),
      ).toThrow(/Add `nativeTools: true` to this persona/);
    });

    it('rejects nativeTools: false when the foreground provider resolves to codex-cli', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'public-bot', provider: 'codex-work', nativeTools: false }],
          agentRunner: {
            defaultProvider: 'codex-work',
            providers: {
              'codex-work': { enabled: true, type: 'codex-cli', command: 'codex' },
            },
          },
        }),
      ).toThrow(/provider \\"codex-work\\" \(type \\"codex-cli\\"\) cannot disable/i);
    });

    it('rejects nativeTools: false when the backgroundProvider is codex-cli', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'public-bot', nativeTools: false, backgroundProvider: 'codex-cli' }],
          backgroundAgent: {
            providers: {
              'codex-cli': { enabled: true, command: 'codex' },
            },
          },
        }),
      ).toThrow(/backgroundProvider \\"codex-cli\\" \(type \\"codex-cli\\"\) cannot disable/i);
    });

    it('says when a persona set nativeTools: false explicitly', () => {
      const parsed = TalondConfigSchema.safeParse({
        personas: [{ name: 'coder', provider: 'codex-cli', nativeTools: false }],
        agentRunner: {
          defaultProvider: 'codex-cli',
          providers: { 'codex-cli': { enabled: true, command: 'codex' } },
        },
      });
      expect(parsed.success).toBe(false);
      const message = parsed.error!.issues.map((issue) => issue.message).join('\n');
      expect(message).toContain('this persona sets `nativeTools: false`');
      expect(message).not.toContain('off by default');
    });

    describe('implicit background provider', () => {
      const codexDefault = {
        backgroundAgent: {
          defaultProvider: 'codex-cli',
          providers: {
            'codex-cli': { enabled: true, command: 'codex' },
            'claude-code': { enabled: true, command: 'claude' },
          },
        },
      };

      it('rejects a background-capable persona that would fall back to a codex-cli default', () => {
        const parsed = TalondConfigSchema.safeParse({
          personas: [{ name: 'bot', capabilities: { allow: ['subagent.background'] } }],
          ...codexDefault,
        });
        expect(parsed.success).toBe(false);
        const issue = parsed.error!.issues.find((i) => i.path.join('.') === 'personas.0.backgroundProvider');
        expect(issue?.message).toMatch(
          /background runs fall back to backgroundAgent\.defaultProvider "codex-cli".*native tools are off by default/,
        );
      });

      it('checks the first enabled provider when an explicit default is not enabled', () => {
        const parsed = TalondConfigSchema.safeParse({
          personas: [{ name: 'bot', capabilities: { allow: ['subagent.background'] } }],
          backgroundAgent: {
            defaultProvider: 'claude-code',
            providers: { 'codex-cli': { enabled: true, command: 'codex' } },
          },
        });
        expect(parsed.success).toBe(false);
        const issue = parsed.error!.issues.find((i) => i.path.join('.') === 'personas.0.backgroundProvider');
        expect(issue?.message).toMatch(/fall back to the first enabled background provider "codex-cli"/);
      });

      it('rejects a persona whose own provider is a codex-cli background provider', () => {
        const parsed = TalondConfigSchema.safeParse({
          personas: [
            {
              name: 'bot',
              provider: 'codex-work',
              nativeTools: false,
              capabilities: { requireApproval: ['subagent.background'] },
            },
          ],
          agentRunner: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': { enabled: true, command: 'claude' },
              'codex-work': { enabled: true, type: 'claude-code', command: 'claude' },
            },
          },
          backgroundAgent: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': { enabled: true, command: 'claude' },
              'codex-work': { enabled: true, type: 'codex-cli', command: 'codex' },
            },
          },
        });
        expect(parsed.success).toBe(false);
        expect(parsed.error!.issues.map((i) => i.message).join('\n')).toMatch(
          /fall back to its own provider "codex-work".*this persona sets `nativeTools: false`/,
        );
      });

      it('does not check personas that cannot start background runs', () => {
        expect(() =>
          TalondConfigSchema.parse({ personas: [{ name: 'bot' }], ...codexDefault }),
        ).not.toThrow();
      });

      it('accepts an explicit non-codex backgroundProvider or nativeTools: true', () => {
        expect(() =>
          TalondConfigSchema.parse({
            personas: [
              {
                name: 'bot',
                backgroundProvider: 'claude-code',
                capabilities: { allow: ['subagent.background'] },
              },
              { name: 'coder', nativeTools: true, capabilities: { allow: ['subagent.background'] } },
            ],
            ...codexDefault,
          }),
        ).not.toThrow();
      });
    });

    it('allows codex-cli for personas that explicitly enable native tools', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'coder', provider: 'codex-cli', nativeTools: true }],
          agentRunner: {
            defaultProvider: 'codex-cli',
            providers: { 'codex-cli': { enabled: true, command: 'codex' } },
          },
        }),
      ).not.toThrow();
    });
  });

  describe('TalondConfigSchema — backgroundProvider cross-validation', () => {
    function baseConfig() {
      return {
        personas: [{ name: 'assistant' }],
        backgroundAgent: {
          enabled: true,
          providers: {
            'claude-code': { enabled: true, command: 'claude', contextWindowTokens: 200_000 },
          },
        },
      };
    }

    it('accepts a persona whose backgroundProvider is enabled', () => {
      const cfg = baseConfig();
      cfg.personas[0] = { name: 'assistant', backgroundProvider: 'claude-code' } as any;
      expect(() => TalondConfigSchema.parse(cfg)).not.toThrow();
    });

    it('rejects a persona whose backgroundProvider is not in backgroundAgent.providers', () => {
      const cfg = baseConfig();
      cfg.personas[0] = { name: 'assistant', backgroundProvider: 'openai-compatible' } as any;
      // ZodError serialises issue messages as JSON, so " becomes \" in the thrown message string
      expect(() => TalondConfigSchema.parse(cfg)).toThrow(
        /backgroundProvider \\"openai-compatible\\" is not enabled/i,
      );
    });

    it('rejects a persona whose backgroundProvider is registered but disabled', () => {
      const cfg = baseConfig();
      (cfg.backgroundAgent.providers as any)['codex-cli'] = {
        enabled: false,
        command: 'codex',
        contextWindowTokens: 200_000,
      };
      cfg.personas[0] = { name: 'assistant', backgroundProvider: 'codex-cli' } as any;
      expect(() => TalondConfigSchema.parse(cfg)).toThrow(
        /backgroundProvider \\"codex-cli\\" is not enabled/i,
      );
    });

    it('rejects backgroundModel set without backgroundProvider', () => {
      const cfg = baseConfig();
      cfg.personas[0] = { name: 'assistant', backgroundModel: 'claude-opus-4-7' } as any;
      expect(() => TalondConfigSchema.parse(cfg)).toThrow(
        /backgroundModel requires backgroundProvider/i,
      );
    });

    it('reports the failing persona name in the error', () => {
      const cfg = baseConfig();
      cfg.personas = [
        { name: 'good', backgroundProvider: 'claude-code' },
        { name: 'bad', backgroundProvider: 'openai-compatible' },
      ] as any;
      // ZodError serialises issue messages as JSON, so " becomes \" in the thrown message string
      expect(() => TalondConfigSchema.parse(cfg)).toThrow(/persona \\"bad\\"/i);
    });

    it('rejects invalid backgroundProvider even when backgroundAgent.enabled is false', () => {
      const cfg = baseConfig();
      cfg.backgroundAgent.enabled = false;
      cfg.personas[0] = { name: 'assistant', backgroundProvider: 'openai-compatible' } as any;
      // ZodError serialises issue messages as JSON, so " becomes \" in the thrown message string
      expect(() => TalondConfigSchema.parse(cfg)).toThrow(
        /backgroundProvider \\"openai-compatible\\" is not enabled/i,
      );
    });

    it('includes "(none)" in the error message when backgroundAgent.providers is empty', () => {
      const cfg = baseConfig();
      cfg.backgroundAgent.providers = {} as any;
      cfg.personas[0] = { name: 'assistant', backgroundProvider: 'claude-code' } as any;
      expect(() => TalondConfigSchema.parse(cfg)).toThrow(/Enabled providers:.*?\(none\)/i);
    });
  });

  describe('TalondConfigSchema — reasoningEffort cross-validation', () => {
    it('rejects reasoningEffort for unsupported provider implementations', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'assistant', provider: 'gemini-cli', reasoningEffort: 'high' }],
          agentRunner: {
            defaultProvider: 'gemini-cli',
            providers: {
              'gemini-cli': { enabled: true, command: 'gemini' },
            },
          },
        }),
      ).toThrow(/reasoningEffort is not supported by provider/i);
    });

    it('resolves aliased provider implementations when validating reasoningEffort', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [
            { name: 'assistant', provider: 'codex-work', reasoningEffort: 'high', nativeTools: true },
          ],
          agentRunner: {
            defaultProvider: 'codex-work',
            providers: {
              'codex-work': { enabled: true, type: 'codex-cli', command: 'codex' },
            },
          },
        }),
      ).not.toThrow();
    });

    it('rejects reasoningEffort none for Codex CLI', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'assistant', provider: 'codex-cli', reasoningEffort: 'none' }],
          agentRunner: {
            defaultProvider: 'codex-cli',
            providers: {
              'codex-cli': { enabled: true, command: 'codex' },
            },
          },
        }),
      ).toThrow(/reasoningEffort \\"none\\" is not supported by provider \\"codex-cli\\"/i);
    });

    it('requires Responses mode for OpenAI-compatible reasoningEffort', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [
            { name: 'assistant', provider: 'openai-compatible', reasoningEffort: 'medium' },
          ],
          agentRunner: {
            defaultProvider: 'openai-compatible',
            providers: {
              'openai-compatible': { enabled: true, command: 'openai-compatible' },
            },
          },
        }),
      ).toThrow(/requires openai-compatible options.apiMode: responses/i);
    });

    it('accepts reasoningEffort none for OpenAI-compatible Responses mode', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [
            { name: 'assistant', provider: 'openai-compatible', reasoningEffort: 'none' },
          ],
          agentRunner: {
            defaultProvider: 'openai-compatible',
            providers: {
              'openai-compatible': {
                enabled: true,
                command: 'openai-compatible',
                options: { apiMode: 'responses' },
              },
            },
          },
        }),
      ).not.toThrow();
    });

    it('accepts codex-cli reasoningEffort values max and ultra', () => {
      for (const reasoningEffort of ['max', 'ultra'] as const) {
        expect(() =>
          TalondConfigSchema.parse({
            personas: [{ name: 'assistant', provider: 'codex-cli', reasoningEffort, nativeTools: true }],
            agentRunner: {
              defaultProvider: 'codex-cli',
              providers: {
                'codex-cli': { enabled: true, command: 'codex' },
              },
            },
          }),
        ).not.toThrow();
      }
    });

    it('accepts openai-compatible Responses reasoningEffort values max and ultra', () => {
      for (const reasoningEffort of ['max', 'ultra'] as const) {
        expect(() =>
          TalondConfigSchema.parse({
            personas: [
              { name: 'assistant', provider: 'openai-compatible', reasoningEffort },
            ],
            agentRunner: {
              defaultProvider: 'openai-compatible',
              providers: {
                'openai-compatible': {
                  enabled: true,
                  command: 'openai-compatible',
                  options: { apiMode: 'responses' },
                },
              },
            },
          }),
        ).not.toThrow();
      }
    });

    it('still rejects reasoningEffort for claude-code (unchanged)', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [{ name: 'assistant', provider: 'claude-code', reasoningEffort: 'high' }],
          agentRunner: {
            defaultProvider: 'claude-code',
            providers: {
              'claude-code': { enabled: true, command: 'claude' },
            },
          },
        }),
      ).toThrow(/reasoningEffort is not supported by provider \\"claude-code\\"/i);
    });

    it('rejects reasoningEffort when a configured backgroundProvider cannot consume it', () => {
      expect(() =>
        TalondConfigSchema.parse({
          personas: [
            {
              name: 'assistant',
              provider: 'codex-cli',
              reasoningEffort: 'high',
              backgroundProvider: 'claude-code',
            },
          ],
          agentRunner: {
            defaultProvider: 'codex-cli',
            providers: {
              'codex-cli': { enabled: true, command: 'codex' },
            },
          },
          backgroundAgent: {
            providers: {
              'claude-code': { enabled: true, command: 'claude' },
            },
          },
        }),
      ).toThrow(/reasoningEffort is not supported by backgroundProvider/i);
    });
  });
});

describe('scripts section', () => {
  it('defaults to disabled at the root', () => {
    expect(TalondConfigSchema.parse({}).scripts.enabled).toBe(false);
  });

  it('accepts any image while disabled, also the empty string', () => {
    expect(TalondConfigSchema.safeParse({ scripts: { image: 'node:22' } }).success).toBe(true);
  });

  it('accepts an enabled section with a digest-pinned image', () => {
    const image = `registry.local/node@sha256:${'0'.repeat(64)}`;
    expect(TalondConfigSchema.safeParse({ scripts: { enabled: true, image } }).success).toBe(true);
  });

  it.each(['', 'node:22', `node@sha256:${'0'.repeat(63)}`, `Node@sha256:${'0'.repeat(64)}`])(
    'rejects enabled with the image %j',
    (image) => {
      const result = TalondConfigSchema.safeParse({ scripts: { enabled: true, image } });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain('scripts');
    },
  );
});

describe('A2AConfigSchema.notifyBatchWindowSeconds', () => {
  it('defaults to 20 seconds', () => {
    expect(A2AConfigSchema.parse({}).notifyBatchWindowSeconds).toBe(20);
  });

  it('accepts 0 and 600 and rejects out-of-range or non-integer values', () => {
    expect(A2AConfigSchema.parse({ notifyBatchWindowSeconds: 0 }).notifyBatchWindowSeconds).toBe(0);
    expect(A2AConfigSchema.parse({ notifyBatchWindowSeconds: 600 }).notifyBatchWindowSeconds).toBe(
      600,
    );
    expect(() => A2AConfigSchema.parse({ notifyBatchWindowSeconds: -1 })).toThrow();
    expect(() => A2AConfigSchema.parse({ notifyBatchWindowSeconds: 601 })).toThrow();
    expect(() => A2AConfigSchema.parse({ notifyBatchWindowSeconds: 1.5 })).toThrow();
  });
});
