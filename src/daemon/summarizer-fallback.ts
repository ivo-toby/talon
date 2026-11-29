/**
 * Summarizer fallback to the main model of an openai-compatible provider.
 *
 * Context rotation needs its summarizer sub-agents (`session-observer` plus
 * `session-reflector`, or the legacy `session-summarizer`). Their manifests
 * default to a hosted model, so an installation that only configured its
 * main provider had no resolvable summarizer and silently never rotated.
 *
 * For an openai-compatible provider, Talon then binds the missing summarizer
 * to that provider's own endpoint and `options.defaultModel`, so rotation
 * works without any cost beyond the main model. Claude Code and Codex
 * compact their own sessions and get no fallback; neither does Gemini.
 * A summarizer whose own chain resolves, or that has an override under
 * `subagents:`, is never replaced.
 */

import type { AgentProviderEndpoint } from '../subagents/model-resolver.js';
import { AGENT_PROVIDER_MODEL_PREFIX } from '../subagents/model-resolver.js';

/** Registry key of a summarizer bound to a provider's main model. */
export function providerFallbackSummarizerKey(
  summarizerName: string,
  providerName: string,
): string {
  return `${summarizerName}@${providerName}`;
}

/** Summarizers a provider's context management needs. */
export function requiredSummarizers(summarizer: string): string[] {
  return summarizer === 'session-observer'
    ? ['session-observer', 'session-reflector']
    : [summarizer];
}

/** What a provider's fallback binds to. */
export interface ProviderFallbackModel {
  providerName: string;
  endpoint: AgentProviderEndpoint;
  /** Sub-agent model provider string for the chain entry. */
  modelProvider: string;
  modelName: string;
}

interface ProviderConfigLike {
  type?: string;
  options?: Record<string, unknown>;
}

function stringOption(
  options: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = options?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The main-model endpoint of an openai-compatible provider, resolved exactly
 * like its runtime: credentials from `auth.providers.<options.providerId>`,
 * else `auth.providers.openai-compatible`; `options.baseUrl` before the
 * credential's `baseURL`. Null for any other provider type, or when the
 * endpoint or `defaultModel` is not configured.
 */
export function resolveProviderFallbackModel(
  providerName: string,
  providerConfig: ProviderConfigLike,
  authProviders: Readonly<Record<string, { apiKey?: string; baseURL?: string } | undefined>>,
): ProviderFallbackModel | null {
  const type = providerConfig.type ?? providerName;
  if (type !== 'openai-compatible') return null;

  const providerId = stringOption(providerConfig.options, 'providerId');
  const creds =
    (providerId ? authProviders[providerId] : undefined) ?? authProviders['openai-compatible'];
  const baseURL = stringOption(providerConfig.options, 'baseUrl') ?? creds?.baseURL;
  const modelName = stringOption(providerConfig.options, 'defaultModel');
  if (!baseURL || !modelName) return null;

  return {
    providerName,
    endpoint: { baseURL, ...(creds?.apiKey ? { apiKey: creds.apiKey } : {}) },
    modelProvider: `${AGENT_PROVIDER_MODEL_PREFIX}${providerName}`,
    modelName,
  };
}
