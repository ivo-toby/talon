import type { JSONObject } from '@ai-sdk/provider';
import { isSerializableMcpServer, type SerializableMcpServer } from './mcp-tool-limits.js';

// Parsing and validation of the JSON the host writes to the wrapper's stdin.
// Kept apart from index.ts so it can be tested without starting the wrapper.

export type OpenAiCompatibleApiMode = 'chat-completions' | 'responses';
export type OpenAiCompatibleSessionMode = 'none' | 'previous_response_id';
// Keep in sync with ReasoningEffortSchema in src/core/config/config-schema.ts — this
// file is a standalone subprocess entrypoint and cannot import from src/core.
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface WrapperInput {
  /** The whole prompt. The host omits it when it sends `promptParts`; parseInput then joins them. */
  prompt: string;
  /**
   * Ordered sections of the prompt. Present means the host wants a stable
   * system message: chat-completions sends one user message per part and moves
   * the workspace instructions (they name the thread's directory) into the last one.
   */
  promptParts?: string[];
  /** With parts: true sends one user message per part, otherwise one joined message. */
  splitHistoryMessages?: boolean;
  systemPrompt: string;
  threadId?: string;
  cwd: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  providerOptions?: ProviderOptionsPayload;
  reasoningEffort?: ReasoningEffort;
  headers?: Record<string, string>;
  mcpServers: Record<string, SerializableMcpServer>;
  disableNativeShellAndFilesystemTools?: boolean;
  streamEvents?: boolean;
  outputFilePath?: string;
  /**
   * Use the OpenAI-compatible Responses endpoint instead of the default
   * Mastra chat-completions stream.
   */
  apiMode?: OpenAiCompatibleApiMode;
  /**
   * Cross-run session resumption mode. `previous_response_id` stores and
   * resumes the prior response id when the endpoint supports stateful
   * Responses chains.
   */
  sessionMode?: OpenAiCompatibleSessionMode;
  /** @deprecated Use apiMode: responses + sessionMode: previous_response_id. */
  omlxResponses?: boolean;
  /** Prior response id to resume with `previous_response_id`. */
  previousResponseId?: string;
  /** High safety net for model/tool-call steps. Defaults to DEFAULT_MAX_STEPS. */
  maxSteps?: number;
  /**
   * Provider fallback cap: max chars of tool output allowed into the agent's
   * message history. A head/tail excerpt is injected and the full output is
   * kept in-memory for the run so the agent can re-fetch ranges via
   * fetch_tool_output. Per-server mcpServers[*].toolOutputCap values override
   * this fallback; 0 disables only this fallback (positive per-server caps
   * still apply). Defaults to DEFAULT_TOOL_OUTPUT_CAP when omitted.
   */
  toolOutputCap?: number;
  /** Idle limit (s) for response headers / body chunks; 0 = no limit. Default 1800. */
  requestIdleTimeoutSeconds?: number;
  /** Default `execute_command` timeout (s). Default 30; agents may still pass `timeout`. */
  commandTimeoutSeconds?: number;
}

export type ProviderOptionsPayload = Record<string, JSONObject>;

export function isApiMode(value: unknown): value is OpenAiCompatibleApiMode {
  return value === 'chat-completions' || value === 'responses';
}

export function isSessionMode(value: unknown): value is OpenAiCompatibleSessionMode {
  return value === 'none' || value === 'previous_response_id';
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    value === 'none' ||
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max' ||
    value === 'ultra'
  );
}

export function resolveApiMode(input: WrapperInput): OpenAiCompatibleApiMode {
  return input.apiMode ?? (input.omlxResponses === true ? 'responses' : 'chat-completions');
}

export function resolveSessionMode(input: WrapperInput): OpenAiCompatibleSessionMode {
  return input.sessionMode ?? (input.omlxResponses === true ? 'previous_response_id' : 'none');
}

export function parseInput(raw: string): WrapperInput {
  const parsed: unknown = JSON.parse(raw);
  if (!isWrapperInput(parsed)) {
    throw new Error(
      'OpenAI-compatible wrapper requires prompt, systemPrompt, cwd, model, and baseUrl',
    );
  }

  return {
    prompt: typeof parsed.prompt === 'string' ? parsed.prompt : (parsed.promptParts ?? []).join('\n\n'),
    ...(parsed.promptParts ? { promptParts: parsed.promptParts } : {}),
    ...(parsed.splitHistoryMessages === true ? { splitHistoryMessages: true } : {}),
    systemPrompt: parsed.systemPrompt,
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    cwd: parsed.cwd,
    model: parsed.model,
    baseUrl: parsed.baseUrl,
    ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
    ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
    ...(parsed.providerOptions ? { providerOptions: parsed.providerOptions } : {}),
    ...(isReasoningEffort(parsed.reasoningEffort)
      ? { reasoningEffort: parsed.reasoningEffort }
      : {}),
    ...(parsed.headers ? { headers: parsed.headers } : {}),
    mcpServers: parsed.mcpServers ?? {},
    ...(parsed.disableNativeShellAndFilesystemTools === true
      ? { disableNativeShellAndFilesystemTools: true }
      : {}),
    ...(typeof parsed.streamEvents === 'boolean' ? { streamEvents: parsed.streamEvents } : {}),
    ...(typeof parsed.outputFilePath === 'string' && parsed.outputFilePath.length > 0
      ? { outputFilePath: parsed.outputFilePath }
      : {}),
    ...(isApiMode(parsed.apiMode) ? { apiMode: parsed.apiMode } : {}),
    ...(isSessionMode(parsed.sessionMode) ? { sessionMode: parsed.sessionMode } : {}),
    ...(typeof parsed.omlxResponses === 'boolean' ? { omlxResponses: parsed.omlxResponses } : {}),
    ...(typeof parsed.previousResponseId === 'string' && parsed.previousResponseId.length > 0
      ? { previousResponseId: parsed.previousResponseId }
      : {}),
    ...(typeof parsed.maxSteps === 'number' ? { maxSteps: parsed.maxSteps } : {}),
    ...(typeof parsed.toolOutputCap === 'number' ? { toolOutputCap: parsed.toolOutputCap } : {}),
    ...(typeof parsed.requestIdleTimeoutSeconds === 'number'
      ? { requestIdleTimeoutSeconds: parsed.requestIdleTimeoutSeconds }
      : {}),
    ...(typeof parsed.commandTimeoutSeconds === 'number'
      ? { commandTimeoutSeconds: parsed.commandTimeoutSeconds }
      : {}),
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

export function isWrapperInput(value: unknown): value is WrapperInput {
  if (!isRecord(value)) {
    return false;
  }

  if (
    (value.promptParts !== undefined &&
      (!Array.isArray(value.promptParts) ||
        value.promptParts.length === 0 ||
        !value.promptParts.every((part) => typeof part === 'string'))) ||
    (typeof value.prompt !== 'string' && value.promptParts === undefined) ||
    (value.prompt !== undefined && typeof value.prompt !== 'string') ||
    (value.splitHistoryMessages !== undefined && typeof value.splitHistoryMessages !== 'boolean') ||
    typeof value.systemPrompt !== 'string' ||
    (value.threadId !== undefined && typeof value.threadId !== 'string') ||
    typeof value.cwd !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.baseUrl !== 'string'
  ) {
    return false;
  }

  if (value.apiKey !== undefined && typeof value.apiKey !== 'string') {
    return false;
  }

  if (
    value.disableNativeShellAndFilesystemTools !== undefined &&
    typeof value.disableNativeShellAndFilesystemTools !== 'boolean'
  ) {
    return false;
  }

  if (value.providerId !== undefined && typeof value.providerId !== 'string') {
    return false;
  }

  if (value.headers !== undefined && !isStringRecord(value.headers)) {
    return false;
  }

  if (value.providerOptions !== undefined && !isProviderOptions(value.providerOptions)) {
    return false;
  }

  if (value.reasoningEffort !== undefined && !isReasoningEffort(value.reasoningEffort)) {
    return false;
  }

  if (!isRecord(value.mcpServers)) {
    return false;
  }

  if (value.streamEvents !== undefined && typeof value.streamEvents !== 'boolean') {
    return false;
  }

  if (value.outputFilePath !== undefined && typeof value.outputFilePath !== 'string') {
    return false;
  }

  if (value.apiMode !== undefined && !isApiMode(value.apiMode)) {
    return false;
  }

  if (value.sessionMode !== undefined && !isSessionMode(value.sessionMode)) {
    return false;
  }

  if (value.omlxResponses !== undefined && typeof value.omlxResponses !== 'boolean') {
    return false;
  }

  if (value.previousResponseId !== undefined && typeof value.previousResponseId !== 'string') {
    return false;
  }

  if (
    value.maxSteps !== undefined &&
    (typeof value.maxSteps !== 'number' || !Number.isInteger(value.maxSteps) || value.maxSteps <= 0)
  ) {
    return false;
  }

  return Object.values(value.mcpServers).every(isSerializableMcpServer);
}

export function isProviderOptions(value: unknown): value is ProviderOptionsPayload {
  return isRecord(value) && Object.values(value).every(isRecord);
}

/**
 * The prompt for the chat-completions stream: one user message per part when
 * `splitHistoryMessages` is set, otherwise the parts joined into one message, with
 * the workspace instructions (moved out of the system message) at the end of
 * the last one. Without parts the prompt is passed as it is.
 */
export function buildChatPrompt(
  input: Pick<WrapperInput, 'prompt' | 'promptParts' | 'splitHistoryMessages'>,
  workspaceInstructions: readonly string[],
): string | Array<{ role: 'user'; content: string }> {
  if (input.promptParts === undefined) return input.prompt;
  const parts = [...input.promptParts];
  const extra = workspaceInstructions.filter((text) => text !== '').join('\n\n');
  if (extra !== '') parts[parts.length - 1] = `${parts[parts.length - 1]}\n\n${extra}`;
  // Without splitHistoryMessages the parts go out as ONE user message, joined as parseInput
  // joins them for the responses path (templates that need strict alternation fail on several).
  return parts.length > 1 && input.splitHistoryMessages === true
    ? parts.map((content) => ({ role: 'user' as const, content }))
    : parts.join('\n\n');
}
