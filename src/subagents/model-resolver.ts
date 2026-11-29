import type { LanguageModel } from 'ai';
import { ok, err, type Result } from 'neverthrow';
import { ConfigError } from '../core/errors/index.js';
import type { SubAgentCliConfig, SubAgentSandboxConfig } from '../core/config/config-types.js';
import { CodexSandboxLanguageModel } from './codex-sandbox-language-model.js';
import {
  SubscriptionCliLanguageModel,
  type SubscriptionCliProvider,
} from './subscription-cli-language-model.js';

interface ProviderCredentials {
  apiKey?: string;
  baseURL?: string;
}

/**
 * Prefix of a sub-agent model provider that reuses an agent-runner provider's
 * own endpoint: `agent-provider:<providerName>`. Bound by the daemon as the
 * summarizer fallback (`src/daemon/summarizer-fallback.ts`); it reaches only
 * endpoints the operator already configured for an openai-compatible provider.
 */
export const AGENT_PROVIDER_MODEL_PREFIX = 'agent-provider:';

/** OpenAI-compatible endpoint of an agent-runner provider. */
export interface AgentProviderEndpoint {
  baseURL: string;
  apiKey?: string;
  /** Extra request headers, as the provider's runtime sends them. */
  headers?: Record<string, string>;
}

interface ModelConfig {
  provider: string;
  name: string;
  maxTokens: number;
}

/*
 * Provider classification is defined exactly once here. Consumers that need
 * to know which adapters may receive image parts (vision chain validation,
 * config load checks) must reuse these exports instead of maintaining a
 * second allowlist.
 */

/** API-credential inference adapters. The only adapters vision may use. */
export const INFERENCE_PROVIDERS = ['anthropic', 'openai', 'google', 'ollama'] as const;
/** Subscription-authenticated CLI adapters; text-only, run in the daemon. */
export const SUBSCRIPTION_CLI_PROVIDERS = ['claude-code'] as const;
/** Externally contained subscription adapters; text-only, unchanged containment. */
export const SANDBOXED_SUBSCRIPTION_PROVIDERS = ['codex-sandbox'] as const;

export function isInferenceProvider(
  provider: string,
): provider is (typeof INFERENCE_PROVIDERS)[number] {
  return (INFERENCE_PROVIDERS as readonly string[]).includes(provider);
}

export function isSubscriptionCliProvider(
  provider: string,
): provider is (typeof SUBSCRIPTION_CLI_PROVIDERS)[number] {
  return (SUBSCRIPTION_CLI_PROVIDERS as readonly string[]).includes(provider);
}

export function isSandboxedSubscriptionProvider(
  provider: string,
): provider is (typeof SANDBOXED_SUBSCRIPTION_PROVIDERS)[number] {
  return (SANDBOXED_SUBSCRIPTION_PROVIDERS as readonly string[]).includes(provider);
}

export class ModelResolver {
  constructor(
    private readonly providers: Record<string, ProviderCredentials>,
    private readonly subscriptionCli: SubAgentCliConfig = {
      claudeCode: { enabled: false, command: 'claude' },
    },
    private readonly sandbox: SubAgentSandboxConfig = {
      codex: { enabled: false, endpoint: 'http://codex-runner:9700', startupTimeoutMs: 30_000 },
    },
    private readonly agentProviderEndpoints: Readonly<Record<string, AgentProviderEndpoint>> = {},
  ) {}

  async resolve(config: ModelConfig): Promise<Result<LanguageModel, ConfigError>> {
    if (config.provider.startsWith(AGENT_PROVIDER_MODEL_PREFIX)) {
      return this.resolveAgentProvider(
        config.provider.slice(AGENT_PROVIDER_MODEL_PREFIX.length),
        config.name,
      );
    }

    if (isSubscriptionCliProvider(config.provider)) {
      return this.resolveSubscriptionCli(config.provider, config.name);
    }

    if (isSandboxedSubscriptionProvider(config.provider)) {
      return this.resolveCodexSandbox(config.name);
    }

    if (!isInferenceProvider(config.provider)) {
      return err(
        new ConfigError(
          `Unsupported sub-agent model provider "${config.provider}". ` +
            `Supported providers: ${[
              ...INFERENCE_PROVIDERS,
              ...SUBSCRIPTION_CLI_PROVIDERS,
              ...SANDBOXED_SUBSCRIPTION_PROVIDERS,
            ].join(', ')}. ` +
            'Use "ollama" for OpenAI-compatible sub-agent endpoints.',
        ),
      );
    }

    const creds = this.providers[config.provider];
    if (!creds) {
      return err(
        new ConfigError(
          `No credentials for provider "${config.provider}". Add auth.providers.${config.provider} to talond.yaml`,
        ),
      );
    }

    // Validate that apiKey is present for providers that require it.
    if (config.provider !== 'ollama' && !creds.apiKey) {
      return err(
        new ConfigError(
          `Missing apiKey for provider "${config.provider}". Set auth.providers.${config.provider}.apiKey in talond.yaml`,
        ),
      );
    }

    try {
      const model = await this.createModel(config.provider, creds, config.name);
      return ok(model);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return err(
        new ConfigError(`Failed to create model for ${config.provider}/${config.name}: ${message}`),
      );
    }
  }

  private resolveSubscriptionCli(
    provider: SubscriptionCliProvider,
    modelName: string,
  ): Result<LanguageModel, ConfigError> {
    const cli = this.subscriptionCli.claudeCode;

    if (!cli.enabled) {
      return err(
        new ConfigError(
          `Subscription CLI provider "${provider}" is disabled. Enable subagentCli.claudeCode in talond.yaml.`,
        ),
      );
    }

    return ok(
      new SubscriptionCliLanguageModel({
        provider,
        modelName,
        command: cli.command,
      }),
    );
  }

  private resolveCodexSandbox(modelName: string): Result<LanguageModel, ConfigError> {
    const codex = this.sandbox.codex;
    if (!codex.enabled || codex.token === undefined) {
      return err(
        new ConfigError(
          'Sandboxed subscription provider "codex-sandbox" is disabled. Enable subagentSandbox.codex with a runner token in talond.yaml.',
        ),
      );
    }

    return ok(
      new CodexSandboxLanguageModel({
        modelName,
        endpoint: codex.endpoint,
        token: codex.token,
      }),
    );
  }

  /** An agent-runner provider's own OpenAI-compatible endpoint. */
  private async resolveAgentProvider(
    providerName: string,
    modelName: string,
  ): Promise<Result<LanguageModel, ConfigError>> {
    const endpoint = this.agentProviderEndpoints[providerName];
    if (!endpoint) {
      return err(
        new ConfigError(`No OpenAI-compatible endpoint registered for agent provider "${providerName}"`),
      );
    }
    try {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      return ok(
        createOpenAICompatible({
          name: providerName,
          baseURL: endpoint.baseURL,
          ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
          ...(endpoint.headers ? { headers: endpoint.headers } : {}),
        })(modelName),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return err(
        new ConfigError(`Failed to create model for agent provider ${providerName}/${modelName}: ${message}`),
      );
    }
  }

  private async createModel(
    provider: (typeof INFERENCE_PROVIDERS)[number],
    creds: ProviderCredentials,
    modelName: string,
  ): Promise<LanguageModel> {
    switch (provider) {
      case 'anthropic': {
        const { createAnthropic } = await import('@ai-sdk/anthropic');
        return createAnthropic({
          apiKey: creds.apiKey!,
          baseURL: creds.baseURL ?? 'https://api.anthropic.com/v1',
        })(modelName);
      }
      case 'openai': {
        const { createOpenAI } = await import('@ai-sdk/openai');
        return createOpenAI({ apiKey: creds.apiKey!, baseURL: creds.baseURL })(modelName);
      }
      case 'google': {
        const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
        return createGoogleGenerativeAI({ apiKey: creds.apiKey! })(modelName);
      }
      case 'ollama': {
        // Use @ai-sdk/openai-compatible so arbitrary request body fields
        // (e.g. Qwen's chat_template_kwargs.enable_thinking) can flow through
        // via providerOptions. The @ai-sdk/openai typed options do not allow
        // non-standard fields.
        //
        // `creds.apiKey` is forwarded when set (required for Ollama Cloud and
        // any authenticated OpenAI-compatible endpoint) and falls back to a
        // dummy 'ollama' value for local ollama / llama.cpp / vLLM which
        // either ignore auth or accept any token.
        const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
        const baseURL = creds.baseURL ?? 'http://localhost:11434/v1';
        return createOpenAICompatible({
          name: 'ollama',
          baseURL,
          apiKey: creds.apiKey ?? 'ollama',
        })(modelName);
      }
    }
  }
}
