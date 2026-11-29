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
 * compact their own sessions and get no fallback; neither does Gemini. A
 * summarizer that resolves, or that has an override under `subagents:` (even
 * an unresolvable one), is never replaced.
 *
 * The fallback reuses the provider's base URL, credential, `options.headers`
 * and `options.providerOptions` exactly as the runtime reads them, but always
 * calls the Chat Completions API (`@ai-sdk/openai-compatible`), also for a
 * provider configured with `apiMode: responses`. Resolution is a config
 * check at startup, not a network call; a failing endpoint shows up as
 * summarizer errors at rotation time.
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
  /** Flat request-body fields from `options.providerOptions`, if any. */
  providerOptions?: Record<string, unknown>;
  /** True when the provider itself uses the Responses API. */
  usesResponsesApi: boolean;
}

export type ProviderFallbackResolution =
  | { ok: true; fallback: ProviderFallbackModel }
  | { ok: false; reason: 'not_openai_compatible' | 'no_base_url' | 'no_default_model' };

interface ProviderConfigLike {
  type?: string;
  options?: Record<string, unknown>;
}

/** Same rule as the runtime's `readStringOption`: non-blank, value kept as-is. */
function stringOption(
  options: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = options?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function stringRecordOption(
  options: Record<string, unknown> | undefined,
  key: string,
): Record<string, string> | undefined {
  const value = options?.[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, entry]) => typeof entry === 'string') as Array<
    [string, string]
  >;
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function recordOption(
  options: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = options?.[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The main-model endpoint of an openai-compatible provider, read like its
 * runtime does: credentials from `auth.providers.<options.providerId>`, else
 * `auth.providers.openai-compatible`; `options.baseUrl` before the
 * credential's `baseURL`; `options.headers` and `options.providerOptions`.
 */
export function resolveProviderFallbackModel(
  providerName: string,
  providerConfig: ProviderConfigLike,
  authProviders: Readonly<Record<string, { apiKey?: string; baseURL?: string } | undefined>>,
): ProviderFallbackResolution {
  const type = providerConfig.type ?? providerName;
  if (type !== 'openai-compatible') return { ok: false, reason: 'not_openai_compatible' };

  const options = providerConfig.options;
  const providerId = stringOption(options, 'providerId');
  const creds =
    (providerId ? authProviders[providerId] : undefined) ?? authProviders['openai-compatible'];
  const baseURL = stringOption(options, 'baseUrl') ?? creds?.baseURL;
  if (!baseURL) return { ok: false, reason: 'no_base_url' };
  const modelName = stringOption(options, 'defaultModel');
  if (!modelName) return { ok: false, reason: 'no_default_model' };

  const headers = stringRecordOption(options, 'headers');
  const providerOptions = recordOption(options, 'providerOptions');
  const apiMode = stringOption(options, 'apiMode');
  return {
    ok: true,
    fallback: {
      providerName,
      endpoint: {
        baseURL,
        ...(creds?.apiKey ? { apiKey: creds.apiKey } : {}),
        ...(headers ? { headers } : {}),
      },
      modelProvider: `${AGENT_PROVIDER_MODEL_PREFIX}${providerName}`,
      modelName,
      ...(providerOptions ? { providerOptions } : {}),
      usesResponsesApi: apiMode === 'responses' || options?.omlxResponses === true,
    },
  };
}

/** Human-readable reason for a missing fallback, for the startup warning. */
export function describeNoFallback(
  reason: Extract<ProviderFallbackResolution, { ok: false }>['reason'],
): string {
  switch (reason) {
    case 'not_openai_compatible':
      return 'only openai-compatible providers fall back to their main model';
    case 'no_base_url':
      return 'the provider has no base URL (options.baseUrl or auth.providers.<providerId>.baseURL)';
    case 'no_default_model':
      return 'the provider has no options.defaultModel to fall back to';
  }
}

/**
 * Output budget for a summarizer on the main model: the manifest's
 * `maxTokens`, capped at a quarter of the provider's context window so a
 * small local model is not asked for more output than it can hold next to
 * the transcript.
 */
export function fallbackMaxTokens(manifestMaxTokens: number, contextWindowTokens: number): number {
  return Math.max(1024, Math.min(manifestMaxTokens, Math.floor(contextWindowTokens / 4)));
}
