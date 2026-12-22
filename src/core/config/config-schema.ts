/**
 * Zod schemas for the talond configuration file.
 *
 * Every top-level schema has sensible defaults so a minimal config file
 * (or even an empty one) results in a valid, usable configuration.
 *
 * Schemas are kept internal to this file; callers should import the
 * inferred TypeScript types from `config-types.ts` and load configs
 * via `config-loader.ts`.
 */

import { z } from 'zod';
import { SCRIPT_IMAGE_DIGEST_RE } from './script-image.js';
import { isUnsafeCodexSandboxToken } from '../../subagents/codex-sandbox-protocol.js';
import {
  INFERENCE_PROVIDERS,
  SUBSCRIPTION_CLI_PROVIDERS,
  SANDBOXED_SUBSCRIPTION_PROVIDERS,
  isInferenceProvider,
} from '../../subagents/model-resolver.js';
import { VISION_SUBAGENT_NAME } from '../../subagents/subagent-model-chain.js';
import { checkContextBudget } from './context-budget.js';

import {
  MAX_HOPS,
  MAX_CONCURRENT_PER_TARGET,
  DEFAULT_A2A_MAX_ATTEMPTS,
  DEFAULT_A2A_MAX_QUEUED_PER_TARGET,
  DEFAULT_A2A_TASK_TTL_MINUTES,
  DEFAULT_A2A_NOTIFY_BATCH_WINDOW_SECONDS,
} from '../../a2a/a2a-types.js';

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export const StorageConfigSchema = z.object({
  type: z.enum(['sqlite']).default('sqlite'),
  path: z.string().default('data/talond.sqlite'),
});

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

const ResourceLimitsSchema = z.object({
  memoryMb: z.number().int().default(1024),
  cpus: z.number().default(1),
  pidsLimit: z.number().int().default(256),
});

export const SandboxConfigSchema = z.object({
  runtime: z.enum(['docker', 'apple-container']).default('docker'),
  image: z.string().default('talon-sandbox:latest'),
  maxConcurrent: z.number().int().min(1).default(3),
  networkDefault: z.enum(['off', 'on']).default('off'),
  idleTimeoutMs: z
    .number()
    .int()
    .min(0)
    .default(30 * 60 * 1000),
  hardTimeoutMs: z
    .number()
    .int()
    .min(0)
    .default(60 * 60 * 1000),
  resourceLimits: ResourceLimitsSchema.default(() => ResourceLimitsSchema.parse({})),
});

export const ExecutionEnvResourceLimitsSchema = z.object({
  cpus: z.number().min(0.25).default(2),
  memoryMb: z.number().int().min(256).default(4096),
  diskGb: z.number().int().min(1).default(20),
});

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

export const CapabilitiesSchema = z.object({
  allow: z.array(z.string()).default([]),
  requireApproval: z.array(z.string()).default([]),
});

// ---------------------------------------------------------------------------
// Mounts
// ---------------------------------------------------------------------------

export const MountConfigSchema = z.object({
  source: z.string(),
  target: z.string(),
  mode: z.enum(['ro', 'rw']).default('ro'),
});

// ---------------------------------------------------------------------------
// Persona
// ---------------------------------------------------------------------------

export const ReasoningEffortSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

const REASONING_EFFORT_BY_PROVIDER_TYPE: Record<
  string,
  ReadonlyArray<z.infer<typeof ReasoningEffortSchema>>
> = {
  'codex-cli': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'openai-compatible': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
};

const PersonaExecutionEnvSchema = z.object({
  sandboxDefault: z.boolean().default(false),
  baseSnapshot: z.string().optional(),
  workingDirectory: z.string().default('/workspace'),
  resourceLimits: ExecutionEnvResourceLimitsSchema.partial().default({}),
});

export const PersonaConfigSchema = z.object({
  name: z.string().min(1),
  model: z.string().default('claude-sonnet-5-5'),
  provider: z.string().trim().min(1).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  /**
   * Optional override: when set, background agents spawned by this persona use
   * this provider instead of the persona's foreground `provider`. Cross-validated
   * against `backgroundAgent.providers` at root config level.
   */
  backgroundProvider: z.string().trim().min(1).optional(),
  /**
   * Optional model override paired with `backgroundProvider`. When
   * `backgroundProvider` is absent, this field is ignored by the runtime
   * resolution chain (prevents forwarding a non-matching model name like
   * `gpt-oss` to a claude-code background provider).
   */
  backgroundModel: z.string().trim().min(1).optional(),
  systemPromptFile: z.string().optional(),
  /**
   * Maximum time in minutes the agent runner will wait for a single query to complete.
   * Increase for personas that run long Codex tasks or deep research. Defaults to 10.
   */
  queryTimeoutMinutes: z.number().int().min(1).max(480).default(10),
  skills: z.array(z.string()).default([]),
  subagents: z.array(z.string()).default([]),
  capabilities: CapabilitiesSchema.default(() => CapabilitiesSchema.parse({})),
  mounts: z.array(MountConfigSchema).default([]),
  maxConcurrent: z.number().int().min(1).optional(),
  executionEnv: PersonaExecutionEnvSchema.optional(),
  /**
   * Provider-native shell and filesystem tools (Bash/Read/Write, Mastra
   * workspace tools, Gemini core tools) run on the host with the daemon's
   * authority. Off by default (secure by default): set `true` only for
   * personas that need a host shell and talk to trusted people only. When off
   * they are disabled for every run of this persona — foreground, background,
   * and runs it delegates — regardless of OAuth MCP usage. codex-cli cannot
   * disable its native tools, so it requires `nativeTools: true`.
   */
  // No schema default: leaving it unset and writing `false` both mean off
  // (see personaAllowsNativeTools), but validation messages tell them apart.
  nativeTools: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Channel
// ---------------------------------------------------------------------------

export const ChannelConfigSchema = z.object({
  type: z.enum([
    'telegram',
    'whatsapp',
    'whatsappBusiness',
    'whatsappBaileys',
    'slack',
    'email',
    'discord',
    'terminal',
  ]),
  name: z.string().min(1),
  config: z.record(z.string(), z.unknown()).default({}),
  tokenRef: z.string().optional(),
  enabled: z.boolean().default(true),
  showToolCalls: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Bindings
// ---------------------------------------------------------------------------

export const BindingConfigSchema = z.object({
  persona: z.string().min(1),
  channel: z.string().min(1),
  isDefault: z.boolean().default(false),
  /**
   * Binds the persona to ONE conversation on the channel instead of the whole
   * channel: the channel-specific thread ID, e.g. a Telegram chat ID
   * (`'-1001234567890'`) or a forum topic (`'-1001234567890:42'`). A
   * thread-scoped binding wins over the channel's default binding. Quote the
   * value in YAML; a bare chat ID that parses as a number is accepted too.
   */
  thread: z
    .union([z.string().trim().min(1), z.number().int()])
    .transform((value) => String(value))
    .optional(),
});

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

export const IpcConfigSchema = z.object({
  pollIntervalMs: z.number().int().min(100).default(500),
  daemonSocketDir: z.string().default('data/ipc/daemon'),
});

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export const QueueConfigSchema = z.object({
  maxAttempts: z.number().int().min(1).default(3),
  backoffBaseMs: z.number().int().default(1000),
  backoffMaxMs: z.number().int().default(60000),
  concurrencyLimit: z.number().int().min(1).default(5),
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export const SchedulerConfigSchema = z.object({
  tickIntervalMs: z.number().int().min(1000).default(5000),
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export const ProviderAuthSchema = z.object({
  apiKey: z.string().optional(),
  baseURL: z.string().optional(),
});

export const AuthConfigSchema = z.object({
  mode: z.enum(['subscription', 'api_key']).default('subscription'),
  apiKey: z.string().optional(),
  providers: z.record(z.string(), ProviderAuthSchema).default({}),
});

// ---------------------------------------------------------------------------
// Browser voice
// ---------------------------------------------------------------------------

const BROWSER_VOICE_CHANNEL_NAME = 'browser-voice';

/** Opt-in browservoice runtime. Secrets are resolved here, never copied into channels. */
export const VoiceConfigSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(0).max(65_535).default(0),
  publicHost: z.string().trim().min(1).optional(),
  accessToken: z.string().optional(),
  accessTokenRef: z.string().trim().min(1).default('voice'),
  liveApiKeyRef: z.string().trim().min(1).default('openai'),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  persona: z.string().trim().min(1).optional(),
  voice: z.string().trim().min(1).default('marin'),
  usdPerMinute: z.number().finite().nonnegative().optional(),
  instructions: z.string().default('You are Talon, a helpful voice assistant.'),
  allowedTransportTypes: z.array(z.string().trim().min(1)).min(1).default(['webrtc']),
  allowedOrigins: z.array(z.string().url()).default([]),
  allowedToolNames: z.array(z.string().trim().min(1)).default([]),
  allowedMcpServerNames: z.array(z.string().trim().min(1)).default([]),
  maxSessionLifetimeMs: z
    .number()
    .int()
    .min(1_000)
    .default(15 * 60 * 1000),
  maxContextChars: z.number().int().min(256).max(256_000).default(32_000),
  maxConcurrentSessions: z.number().int().min(1).default(1),
  maxSessionCreations: z.number().int().min(1).default(5),
  sessionCreationWindowMs: z.number().int().min(1_000).default(60_000),
  heartbeatIntervalMs: z.number().int().min(1_000).default(15_000),
});

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

// Keep the bounds in sync with src/providers/openai-compatible/agent-cli/runtime-limits.ts
// (standalone subprocess entrypoint, cannot import from src/core).
const MAX_RUNTIME_LIMIT_SECONDS = 86_400;

/** Validates the openai-compatible long-running limit options when present. */
function validateRuntimeLimitOptions(options: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const check = (key: string, min: number, hint: string): void => {
    const value = options[key];
    if (value === undefined) return;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < min ||
      value > MAX_RUNTIME_LIMIT_SECONDS
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `options.${key} must be an integer between ${min} and ${MAX_RUNTIME_LIMIT_SECONDS} seconds${hint}`,
      });
    }
  };
  check('requestIdleTimeoutSeconds', 0, ' (0 = no limit)');
  check('commandTimeoutSeconds', 1, '');
  if (options.splitHistoryMessages !== undefined && typeof options.splitHistoryMessages !== 'boolean') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['splitHistoryMessages'],
      message: 'options.splitHistoryMessages must be a boolean',
    });
  }
}

export const ProviderConfigSchema = z.object({
  enabled: z.boolean().default(false),
  type: z.string().trim().min(1).optional(),
  command: z.string(),
  contextWindowTokens: z.number().int().min(1000).default(200_000),
  options: z.record(z.string(), z.unknown()).superRefine(validateRuntimeLimitOptions).optional(),
});

export const ContextManagementConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    triggerMetric: z
      .enum([
        'input_tokens',
        'cache_read_input_tokens',
        'cache_creation_input_tokens',
        'cache_total_input_tokens',
      ])
      .optional(),
    thresholdRatio: z.number().min(0).max(1).optional(),
    recentMessageCount: z.number().int().min(0).default(10),
    summarizer: z.string().trim().min(1).optional(),
    // Max combined size, in characters, of the per-thread observation log
    // before the reflector sub-agent is invoked to consolidate it. Only
    // applies when `summarizer` is `session-observer` (observational memory
    // path). Defaults to 40_000 (~10K tokens).
    reflectionThresholdChars: z.number().int().min(1000).default(40_000),
  })
  .superRefine((value, ctx) => {
    if (!value.enabled) {
      return;
    }

    if (!value.triggerMetric) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['triggerMetric'],
        message: 'triggerMetric is required when contextManagement.enabled is true',
      });
    }

    if (value.thresholdRatio === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['thresholdRatio'],
        message: 'thresholdRatio is required when contextManagement.enabled is true',
      });
    }

    // recentMessageCount has a schema default(10), so it's always defined.

    if (!value.summarizer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summarizer'],
        message: 'summarizer is required when contextManagement.enabled is true',
      });
    }
  });

export const AgentRunnerProviderConfigSchema = ProviderConfigSchema.extend({
  contextManagement: ContextManagementConfigSchema.default(() =>
    ContextManagementConfigSchema.parse({}),
  ),
});

function defaultClaudeProviderConfig(): z.infer<typeof ProviderConfigSchema> {
  return ProviderConfigSchema.parse({
    enabled: true,
    command: 'claude',
    contextWindowTokens: 200_000,
  });
}

function defaultClaudeAgentRunnerProviderConfig(): z.infer<typeof AgentRunnerProviderConfigSchema> {
  return AgentRunnerProviderConfigSchema.parse({
    enabled: true,
    command: 'claude',
    contextWindowTokens: 200_000,
    contextManagement: {
      enabled: true,
      triggerMetric: 'cache_read_input_tokens',
      thresholdRatio: 0.5,
      recentMessageCount: 10,
      summarizer: 'session-summarizer',
    },
  });
}

/**
 * The default provider when `agentRunner.defaultProvider` or
 * `backgroundAgent.defaultProvider` is not set: the provider named
 * `openai-compatible` if enabled, else the first enabled provider whose `type`
 * is `openai-compatible`, else an enabled `claude-code`, else the first enabled
 * provider in config order (the one the registry falls back to). With nothing
 * enabled, `claude-code`.
 */
export function resolveUnsetDefaultProvider(
  providers: Readonly<Record<string, { enabled?: boolean; type?: string }>>,
): string {
  if (providers['openai-compatible']?.enabled) return 'openai-compatible';
  const byType = Object.entries(providers).find(
    ([, p]) => p.enabled && p.type === 'openai-compatible',
  );
  if (byType) return byType[0];
  if (providers['claude-code']?.enabled) return 'claude-code';
  return Object.entries(providers).find(([, p]) => p.enabled)?.[0] ?? 'claude-code';
}

export const AgentRunnerConfigSchema = z
  .object({
    /**
     * Not set: an enabled `openai-compatible` provider (by name or `type`), else
     * an enabled `claude-code`, else the first enabled provider. An explicit
     * value is kept as it is.
     */
    defaultProvider: z.string().optional(),
    providers: z
      .record(z.string(), AgentRunnerProviderConfigSchema)
      .default(() => ({ 'claude-code': defaultClaudeAgentRunnerProviderConfig() })),
    /**
     * Steering: a chat message that arrives while a foreground run of the same
     * conversation is working is handed to that run, so the agent takes it
     * into account mid-turn ("put 5 milk on the list… oh wait, make that 2").
     * Only providers that can take a message mid-run steer (claude-code,
     * openai-compatible); for the others, and when this is false, the message
     * waits in the queue and runs next.
     */
    steering: z.boolean().default(true),
  })
  .transform((value) => ({
    ...value,
    defaultProvider: value.defaultProvider ?? resolveUnsetDefaultProvider(value.providers),
  }));

// ---------------------------------------------------------------------------
// Background agent
// ---------------------------------------------------------------------------

export const BackgroundAgentConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    maxConcurrent: z.number().int().min(1).max(10).default(3),
    defaultTimeoutMinutes: z.number().int().min(15).max(480).default(30),
    /**
     * Not set: an enabled `openai-compatible` provider (by name or `type`),
     * else an enabled `claude-code`, else the first enabled provider. An
     * explicit value is kept as it is.
     */
    defaultProvider: z.string().optional(),
    providers: z
      .record(z.string(), ProviderConfigSchema)
      .default(() => ({ 'claude-code': defaultClaudeProviderConfig() })),
    claudePath: z.string().optional(),
  })
  .transform((value) => ({
    ...value,
    defaultProvider:
      value.defaultProvider ?? resolveUnsetDefaultProvider(value.providers),
  }));

export const SpritesConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    token: z.string().default(''),
    apiBaseUrl: z.string().url().default('https://api.sprites.dev'),
    defaultBaseSnapshot: z.string().optional(),
    workingDirectory: z.string().default('/workspace'),
    createTimeoutMs: z.number().int().min(1000).default(60_000),
    execTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .default(20 * 60 * 1000),
    autoDestroyOnCompletion: z.boolean().default(true),
    resourceLimits: ExecutionEnvResourceLimitsSchema.default(() =>
      ExecutionEnvResourceLimitsSchema.parse({}),
    ),
  })
  .superRefine((value, ctx) => {
    if (!value.enabled) {
      return;
    }

    if (value.token.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['token'],
        message: 'token is required when sprites.enabled is true',
      });
    }
  });

// ---------------------------------------------------------------------------
// Langfuse observability
// ---------------------------------------------------------------------------

export const LangfuseConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    publicKey: z.string().default(''),
    secretKey: z.string().default(''),
    baseUrl: z.string().url().default('https://cloud.langfuse.com'),
    environment: z.string().default('production'),
    release: z.string().optional(),
    owner: z.string().optional(),
    exportMode: z.enum(['batched', 'immediate']).default('batched'),
    flushAt: z.number().int().min(1).default(20),
    flushIntervalSeconds: z.number().int().min(1).default(5),
  })
  .superRefine((value, ctx) => {
    if (!value.enabled) {
      return;
    }

    if (value.publicKey.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['publicKey'],
        message: 'publicKey is required when langfuse.enabled is true',
      });
    }

    if (value.secretKey.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['secretKey'],
        message: 'secretKey is required when langfuse.enabled is true',
      });
    }
  });

// ---------------------------------------------------------------------------
// A2A (agent-to-agent) limits
// ---------------------------------------------------------------------------

export const A2AConfigSchema = z.object({
  /**
   * Maximum hop count before a chained A2A task is rejected. Guards against
   * runaway delegation loops. Submissions with `hopCount >= maxHops` fail.
   */
  maxHops: z.number().int().min(1).max(32).default(MAX_HOPS),
  /**
   * Maximum number of in-flight (submitted/working/input-required) A2A tasks
   * targeting a single persona that may RUN at once. Additional submissions wait
   * in a FIFO backlog (see maxQueuedPerTarget) until a slot frees up.
   */
  maxConcurrentPerTarget: z.number().int().min(1).max(100).default(MAX_CONCURRENT_PER_TARGET),
  /**
   * Max queue attempts for collaboration queue items before they move to the
   * dead-letter queue. Default 1: runs with side effects are not blindly re-run.
   */
  maxAttempts: z.number().int().min(1).max(20).default(DEFAULT_A2A_MAX_ATTEMPTS),
  /** Max tasks waiting (submitted) for a single target persona; further submissions are rejected. */
  maxQueuedPerTarget: z.number().int().min(0).max(1000).default(DEFAULT_A2A_MAX_QUEUED_PER_TARGET),
  /** Non-terminal tasks older than this many minutes are canceled by the reaper. */
  taskTtlMinutes: z.number().int().min(1).max(1440).default(DEFAULT_A2A_TASK_TTL_MINUTES),
  /**
   * Fixed batching window (seconds) for completion notifications: a source
   * thread is woken once its oldest unnotified finished task is this old.
   * 0 delivers on the next notifier tick. Fixed until restart.
   */
  notifyBatchWindowSeconds: z
    .number()
    .int()
    .min(0)
    .max(600)
    .default(DEFAULT_A2A_NOTIFY_BATCH_WINDOW_SECONDS),
});

// ---------------------------------------------------------------------------
// Sub-agent overrides
// ---------------------------------------------------------------------------

// Provider names come from the model-resolver classifications so config and
// resolution can never drift apart.
const SubAgentModelProviderSchema = z.enum([
  ...INFERENCE_PROVIDERS,
  ...SUBSCRIPTION_CLI_PROVIDERS,
  ...SANDBOXED_SUBSCRIPTION_PROVIDERS,
]);

const ClaudeCodeSubAgentCliSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.string().trim().min(1).default('claude'),
});

/**
 * Subscription-authenticated CLI configuration for bounded subagent runs.
 * This is intentionally separate from agentRunner/backgroundAgent providers:
 * it supplies a single generation only and never receives MCP or host tools.
 */
export const SubAgentCliConfigSchema = z.object({
  claudeCode: ClaudeCodeSubAgentCliSchema.default(() => ClaudeCodeSubAgentCliSchema.parse({})),
});

const CodexSandboxSubAgentConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    endpoint: z.string().url().default('http://codex-runner:9700'),
    /** Time the daemon waits for the supervised runner at boot. */
    startupTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
    /** Shared bearer token for Talon → runner traffic. Keep it out of the runner child. */
    token: z
      .string()
      .min(32)
      .refine((token) => !isUnsafeCodexSandboxToken(token), {
        message: 'token must be a unique random value, not the documented placeholder',
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.enabled && value.token === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['token'],
        message: 'token is required when subagentSandbox.codex is enabled',
      });
    }
  });

/**
 * Externally contained subscription adapters for bounded subagent runs.
 * The Codex process lives in a separately deployed runner container, not in
 * the daemon or the AgentProvider registry.
 */
export const SubAgentSandboxConfigSchema = z.object({
  codex: CodexSandboxSubAgentConfigSchema.default(() => CodexSandboxSubAgentConfigSchema.parse({})),
});

export const SubAgentModelOverrideSchema = z.object({
  provider: SubAgentModelProviderSchema,
  name: z.string().min(1),
  maxTokens: z.number().int().positive().optional(),
  /**
   * Context window of this model. On session-observer and session-reflector
   * models, Talon derives the observer transcript cap and checks the
   * reflection threshold from it (smallest window in the chain).
   */
  contextWindowTokens: z.number().int().positive().optional(),
  timeoutMs: z.number().int().min(1000).optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});

export const SubAgentOverrideSchema = z.object({
  model: z.array(SubAgentModelOverrideSchema).min(1),
});

export const SubAgentsConfigSchema = z.record(z.string(), SubAgentOverrideSchema);

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

/**
 * Limits and retention for image ingestion and normalization.
 *
 * Byte, count, and edge settings are positive integers; JPEG quality is an
 * integer from 1 to 100; retention is a positive number of hours. The upload
 * slot count (`maxPerMessage`) and the Inspection reference limit
 * (`maxPerInspection`) are independent settings.
 */
export const ImagesConfigSchema = z.object({
  /** Maximum input bytes per Image; actual bytes are checked, not just declared ones. */
  maxInputBytes: z.number().int().min(1).default(10_485_760),
  /** Upload slots per message; eligible Attachments beyond this are Rejected/count_limit. */
  maxPerMessage: z.number().int().min(1).default(5),
  /** Maximum distinct current-thread Image IDs per Inspection. */
  maxPerInspection: z.number().int().min(1).default(5),
  /** Longest edge of a Normalized file in pixels; aspect ratio is preserved. */
  maxEdge: z.number().int().min(1).default(4096),
  /** JPEG quality for Normalized files. */
  jpegQuality: z.number().int().min(1).max(100).default(85),
  /**
   * Maximum decoded source pixels (width × height); larger sources are
   * Rejected/size_limit before decoding (decompression-bomb guard). Capped at
   * sharp's own default limit (16383 × 16383) so config can never raise it.
   */
  maxInputPixels: z.number().int().min(1).max(268_402_689).default(100_000_000),
  /**
   * Maximum bytes of a Normalized file. Larger encodes are retried at lower
   * quality, then a smaller edge; the default keeps the base64 form under the
   * 5 MB per-image limit of Anthropic's API.
   */
  maxNormalizedBytes: z.number().int().min(1).default(3_750_000),
  /**
   * How long Normalized files are retained; Image records and metadata survive.
   * Positive hours — fractional values are meaningful (e.g. 0.5), so this is the
   * one Images setting that is not required to be an integer.
   */
  retentionHours: z.number().positive().default(24),
});

// ---------------------------------------------------------------------------
// Scripts
// ---------------------------------------------------------------------------

export { SCRIPT_IMAGE_DIGEST_RE };

/** Model-written scripts that run in a hardened Docker container. Off by default. */
export const ScriptsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Directory of script files; relative paths resolve against the working directory. */
  root: z.string().default('data/scripts'),
  /** Digest-pinned Node.js image, `name@sha256:<64 hex>`. Required when enabled. */
  image: z.string().default(''),
  dockerSocket: z.string().default('/var/run/docker.sock'),
  runTimeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
  maxCallsPerRun: z.number().int().min(1).max(2000).default(200),
  judgeTimeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
  approvalTtlMinutes: z.number().int().min(5).max(10_080).default(1440),
  /**
   * Approved live runs of a script whose manifest sets `network: true` get the
   * default Docker bridge network. Unit cases and dry runs never have network.
   */
  network: z.boolean().default(true),
  /** Overrides the read/write class of an MCP tool by its script name `<server>.<tool>`. */
  toolClasses: z.record(z.string(), z.enum(['read', 'write'])).default({}),
});

export type ScriptsConfig = z.infer<typeof ScriptsConfigSchema>;

// ---------------------------------------------------------------------------
// Outbound attachments
// ---------------------------------------------------------------------------

/** Sniffed MIME types an agent may send by default. */
export const DEFAULT_OUTBOUND_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
] as const;

/**
 * Files an agent may attach to outbound messages (`channel_send`
 * `attachments`, gated by the `channel.attach` capability). See
 * `docs/adr/0003-outbound-attachments.md`.
 *
 * By default only the run's own thread artifacts directory is an allowed
 * root; `allowedRoots` adds more. With `threadArtifacts: false` and no
 * `allowedRoots` the feature is off. Every persona still needs the
 * `channel.attach` capability.
 */
export const OutboundAttachmentsConfigSchema = z.object({
  /**
   * Let a run attach files from its own thread's artifacts directory
   * (`<dataDir>/threads/<threadId>/artifacts/`). Scoped to the run's thread:
   * a run can never send another thread's artifacts.
   */
  threadArtifacts: z.boolean().default(true),
  /** Extra absolute directories files may be sent from. */
  allowedRoots: z
    .array(z.string().min(1).refine((p) => p.startsWith('/'), 'must be an absolute path'))
    .default([]),
  /**
   * Extra absolute path prefixes that are never sent, on top of the built-in
   * denylist (system directories, key and credential files, `.ssh`, `.git`,
   * …) and Talon's own data directory and config file.
   */
  deniedPaths: z
    .array(z.string().min(1).refine((p) => p.startsWith('/'), 'must be an absolute path'))
    .default([]),
  /** Per-file size cap in bytes; each connector may cap lower. */
  maxBytes: z.number().int().min(1).default(20_971_520),
  /** Maximum attachments per message; each connector may cap lower. */
  maxPerMessage: z.number().int().min(1).max(20).default(5),
  /** Sniffed MIME types that may be sent; the file extension is never trusted. */
  allowedMimeTypes: z
    .array(z.string().min(1).transform((m) => m.toLowerCase()))
    .default(() => [...DEFAULT_OUTBOUND_ATTACHMENT_MIME_TYPES]),
});

export const AttachmentsConfigSchema = z.object({
  outbound: OutboundAttachmentsConfigSchema.default(() => OutboundAttachmentsConfigSchema.parse({})),
});

// ---------------------------------------------------------------------------
// Root config
// ---------------------------------------------------------------------------

export const TalondConfigSchema = z
  .object({
    storage: StorageConfigSchema.default(() => StorageConfigSchema.parse({})),
    sandbox: SandboxConfigSchema.default(() => SandboxConfigSchema.parse({})),
    channels: z.array(ChannelConfigSchema).default([]),
    personas: z.array(PersonaConfigSchema).default([]),
    bindings: z.array(BindingConfigSchema).default([]),
    ipc: IpcConfigSchema.default(() => IpcConfigSchema.parse({})),
    queue: QueueConfigSchema.default(() => QueueConfigSchema.parse({})),
    scheduler: SchedulerConfigSchema.default(() => SchedulerConfigSchema.parse({})),
    auth: AuthConfigSchema.default(() => AuthConfigSchema.parse({})),
    voice: VoiceConfigSchema.default(() => VoiceConfigSchema.parse({})),
    agentRunner: AgentRunnerConfigSchema.default(() => AgentRunnerConfigSchema.parse({})),
    backgroundAgent: BackgroundAgentConfigSchema.default(() =>
      BackgroundAgentConfigSchema.parse({}),
    ),
    sprites: SpritesConfigSchema.default(() => SpritesConfigSchema.parse({})),
    langfuse: LangfuseConfigSchema.default(() => LangfuseConfigSchema.parse({})),
    subagentCli: SubAgentCliConfigSchema.default(() => SubAgentCliConfigSchema.parse({})),
    subagentSandbox: SubAgentSandboxConfigSchema.default(() =>
      SubAgentSandboxConfigSchema.parse({}),
    ),
    subagents: SubAgentsConfigSchema.default({}),
    a2a: A2AConfigSchema.default(() => A2AConfigSchema.parse({})),
    images: ImagesConfigSchema.default(() => ImagesConfigSchema.parse({})),
    scripts: ScriptsConfigSchema.default(() => ScriptsConfigSchema.parse({})),
    attachments: AttachmentsConfigSchema.default(() => AttachmentsConfigSchema.parse({})),
    logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    dataDir: z.string().default('data'),
  })
  .superRefine((value, ctx) => {
    if (value.scripts.enabled && !SCRIPT_IMAGE_DIGEST_RE.test(value.scripts.image)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scripts', 'image'],
        message:
          'scripts.image must be pinned by digest as name@sha256:<64 hex> when scripts are enabled',
      });
    }

    if (value.voice.enabled) {
      value.channels.forEach((channel, index) => {
        if (channel.name === BROWSER_VOICE_CHANNEL_NAME) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['channels', index, 'name'],
            message: `channel name "${BROWSER_VOICE_CHANNEL_NAME}" is reserved for browser voice`,
          });
        }
      });
    }

    for (const issue of checkContextBudget(value).errors) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
    }

    for (const [subAgentName, override] of Object.entries(value.subagents)) {
      if (
        !value.subagentSandbox.codex.enabled &&
        override.model.some((model) => model.provider === 'codex-sandbox')
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['subagentSandbox', 'codex', 'enabled'],
          message:
            `subagents.${subAgentName} selects codex-sandbox, but ` +
            'subagentSandbox.codex is disabled. Enable the contained runner first.',
        });
      }

      // The vision sub-agent is the only consumer of image parts; every
      // configured vision override entry must be a vision-capable inference
      // adapter. Classification is reused from the model-resolver — no
      // second provider allowlist here.
      if (subAgentName === VISION_SUBAGENT_NAME) {
        override.model.forEach((model, modelIndex) => {
          if (!isInferenceProvider(model.provider)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['subagents', subAgentName, 'model', modelIndex, 'provider'],
              message:
                `subagents.${VISION_SUBAGENT_NAME} is the vision sub-agent and may only use ` +
                `vision-capable inference providers (${INFERENCE_PROVIDERS.join(', ')}); ` +
                `"${model.provider}" is text-only and must stay out of the vision chain.`,
            });
          }
        });
      }
    }

    const enabledBackgroundProviders = new Set(
      Object.entries(value.backgroundAgent.providers)
        .filter(([, p]) => p.enabled)
        .map(([name]) => name),
    );

    value.personas.forEach((persona, index) => {
      if (persona.reasoningEffort) {
        const validateProvider = (
          providerName: string,
          provider: z.infer<typeof ProviderConfigSchema> | undefined,
          usage: string,
        ): void => {
          const providerType = provider?.type ?? providerName;
          const allowedValues = REASONING_EFFORT_BY_PROVIDER_TYPE[providerType];

          if (!allowedValues) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['personas', index, 'reasoningEffort'],
              message:
                `persona "${persona.name}": reasoningEffort is not supported by ${usage} ` +
                `"${providerName}" (type "${providerType}").`,
            });
            return;
          }

          if (!allowedValues.includes(persona.reasoningEffort!)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['personas', index, 'reasoningEffort'],
              message:
                `persona "${persona.name}": reasoningEffort "${persona.reasoningEffort}" is not ` +
                `supported by ${usage} "${providerName}" (type "${providerType}"); allowed: ` +
                `${allowedValues.join(', ')}.`,
            });
            return;
          }

          if (providerType === 'openai-compatible' && provider?.options?.apiMode !== 'responses') {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['personas', index, 'reasoningEffort'],
              message:
                `persona "${persona.name}": reasoningEffort requires openai-compatible ` +
                'options.apiMode: responses.',
            });
          }
        };

        const foregroundProviderName = persona.provider ?? value.agentRunner.defaultProvider;
        validateProvider(
          foregroundProviderName,
          value.agentRunner.providers[foregroundProviderName],
          'provider',
        );

        if (persona.backgroundProvider) {
          validateProvider(
            persona.backgroundProvider,
            value.backgroundAgent.providers[persona.backgroundProvider],
            'backgroundProvider',
          );
        }
      }

      if (persona.nativeTools !== true) {
        // codex-cli cannot switch its built-in shell and filesystem tools off,
        // so it can only serve personas that explicitly allow native tools.
        const why =
          persona.nativeTools === false
            ? 'this persona sets `nativeTools: false`'
            : 'native tools are off by default';
        const isCodex = (name: string, type: string | undefined): boolean =>
          (type ?? name) === 'codex-cli';
        const fix =
          'Add `nativeTools: true` to this persona to give it host shell access ' +
          '(trusted users only), or use claude-code, gemini-cli, or openai-compatible.';

        const checks: Array<[string, string | undefined, 'provider' | 'backgroundProvider']> = [
          [
            persona.provider ?? value.agentRunner.defaultProvider,
            value.agentRunner.providers[persona.provider ?? value.agentRunner.defaultProvider]?.type,
            'provider',
          ],
        ];
        if (persona.backgroundProvider) {
          checks.push([
            persona.backgroundProvider,
            value.backgroundAgent.providers[persona.backgroundProvider]?.type,
            'backgroundProvider',
          ]);
        }
        for (const [providerName, providerType, field] of checks) {
          if (isCodex(providerName, providerType)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['personas', index, field === 'provider' ? 'nativeTools' : field],
              message:
                `persona "${persona.name}": ${field} "${providerName}" (type "codex-cli") cannot ` +
                `disable its built-in shell and filesystem tools, and ${why}. ${fix}`,
            });
          }
        }

        // Without an explicit backgroundProvider, background runs use the
        // persona's own provider when it is enabled for background work, and
        // otherwise backgroundAgent.defaultProvider (the same order as the
        // background_agent tool). Only personas that can start background runs
        // (subagent.background) are checked.
        const canRunBackground = [
          ...persona.capabilities.allow,
          ...persona.capabilities.requireApproval,
        ].some((label) => label === 'subagent.background' || label.startsWith('subagent.background:'));
        if (value.backgroundAgent.enabled && !persona.backgroundProvider && canRunBackground) {
          const implicit =
            persona.provider && enabledBackgroundProviders.has(persona.provider)
              ? { name: persona.provider, via: 'its own provider' }
              : enabledBackgroundProviders.has(value.backgroundAgent.defaultProvider)
                ? {
                    name: value.backgroundAgent.defaultProvider,
                    via: 'backgroundAgent.defaultProvider',
                  }
                : {
                    // A default that is not enabled: the registry uses the first enabled provider.
                    name: [...enabledBackgroundProviders][0] ?? value.backgroundAgent.defaultProvider,
                    via: 'the first enabled background provider',
                  };
          if (isCodex(implicit.name, value.backgroundAgent.providers[implicit.name]?.type)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['personas', index, 'backgroundProvider'],
              message:
                `persona "${persona.name}": its background runs fall back to ${implicit.via} ` +
                `"${implicit.name}" (type "codex-cli"), which cannot disable its built-in shell and ` +
                `filesystem tools, and ${why}. Set \`backgroundProvider\` to a claude-code, ` +
                'gemini-cli or openai-compatible provider, or add `nativeTools: true` to this ' +
                'persona (trusted users only).',
            });
          }
        }
      }

      if (persona.backgroundProvider) {
        if (!enabledBackgroundProviders.has(persona.backgroundProvider)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['personas', index, 'backgroundProvider'],
            message:
              `persona "${persona.name}": backgroundProvider "${persona.backgroundProvider}" ` +
              `is not enabled in backgroundAgent.providers. ` +
              `Enabled providers: ${[...enabledBackgroundProviders].join(', ') || '(none)'}.`,
          });
        }
      } else if (persona.backgroundModel) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['personas', index, 'backgroundModel'],
          message: `persona "${persona.name}": backgroundModel requires backgroundProvider to be set.`,
        });
      }
    });
  });
