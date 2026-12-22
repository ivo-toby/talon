import { type ProviderErrorDiagnostic } from './openai-compatible/agent-cli/error-diagnostics.js';
import type { Result } from 'neverthrow';
import type { BackgroundAgentError } from '../core/errors/error-types.js';
import type { ReasoningEffort } from '../core/config/config-types.js';
import type {
  AgentUsage,
  CanonicalMcpServer,
  ContextUsage,
  PreparedProviderInvocation,
  PreparedProviderResultFiles,
  ProviderName,
  ProviderResult,
  ProviderSpawnInput,
} from './provider-types.js';

export interface AgentRunInput {
  threadId: string;
  prompt: string;
  /**
   * Optional structured form of `prompt`: the same content split at its section
   * boundaries, most stable section first. The separators between parts are not
   * part of them: a consumer that joins the parts uses a blank line, which can
   * add one newline compared with `prompt` inside the history block. Only the
   * openai-compatible provider uses it: it keeps the system message stable and,
   * with `options.splitHistoryMessages`, sends one user message per section so a
   * server with per-message prefix-cache checkpoints can resume at the first
   * changed section. Every other provider ignores it.
   */
  promptParts?: readonly string[];
  systemPrompt: string;
  mcpServers: Record<string, CanonicalMcpServer>;
  cwd: string;
  model: string;
  maxTurns: number;
  timeoutMs: number;
  sessionId?: string;
  reasoningEffort?: ReasoningEffort;
  /** Disable provider-native shell and filesystem tools for OAuth-authenticated MCP runs. */
  disableNativeShellAndFilesystemTools?: boolean;
  /**
   * Fires when the run is stopped (`/stop`, `talonctl run cancel`, an A2A
   * cancel) or timed out. Providers must stop their work: the SDK query is
   * aborted, a CLI child process is killed.
   */
  abortSignal?: AbortSignal;
  /**
   * Steering channel, passed only to strategies with `supportsSteering`:
   * messages the user sends while this run is working, to be taken into
   * account mid-run.
   */
  steering?: RunSteering;
}

/** A chat message handed to a running run (already framed for the model). */
export interface SteeringMessage {
  /** Stable ID; Claude uses it as the SDK user-message uuid. */
  id: string;
  content: string;
}

/**
 * Provider side of steering. The provider calls `attach` once it can take
 * messages, reports every message the model has actually seen with
 * `consumed`, and calls `close` as soon as it can take no more (the run is
 * finishing). A message that is never reported consumed is not lost: it stays
 * queued and runs on its own after this run.
 */
export interface RunSteering {
  attach(deliver: (message: SteeringMessage) => void): void;
  consumed(id: string): void;
  close(): void;
}

export interface AgentRunResult {
  output: string;
  sessionId?: string;
  /**
   * Cumulative token usage for the whole run — used for telemetry and
   * `runs` table accounting (what the user was billed for).
   */
  usage: AgentUsage;
  /**
   * Per-step usage from the FINAL model turn, when the provider can report
   * it. For multi-turn agent loops this is the prompt size of the last
   * model call rather than the sum across all tool-call iterations. Use
   * for context-rotation gating; falls back to `usage` when absent.
   */
  lastStepUsage?: AgentUsage;
  isError: boolean;
}

export type AgentStreamEvent =
  | { type: 'text'; content: string }
  | {
      type: 'tool_event';
      messageType: string;
      tool?: string;
      toolUseId?: string;
      input?: unknown;
      output?: unknown;
      isError?: boolean;
      subtype?: string;
      serverName?: string;
      /**
       * Tool-output excerpting telemetry (openai-compatible provider, stage
       * 1 — specs/2026-04-20-tool-output-excerpting-stage1.md). Set when the
       * tool result was truncated before entering the agent's message
       * history so downstream observability can count truncation rate and
       * see the original payload size without having to retain the full
       * blob.
       */
      truncated?: boolean;
      originalChars?: number;
      excerptChars?: number;
    }
  | { type: 'result'; result: AgentRunResult }
  /**
   * A query that answers several messages (steering) finished one of its
   * turns; the runner delivers that turn's text as its own block.
   */
  | { type: 'turn_end' }
  | { type: 'error'; message: string; diagnostic?: ProviderErrorDiagnostic };

export interface SDKExecutionStrategy {
  /** True when the strategy takes `AgentRunInput.steering` messages mid-run. */
  readonly supportsSteering?: boolean;
  readonly type: 'sdk';
  readonly supportsSessionResumption: true;
  readonly requiresContinuationAfterContextRotation?: boolean;
  run(input: AgentRunInput): AsyncIterable<AgentStreamEvent>;
}

export interface StatelessSDKExecutionStrategy {
  /** True when the strategy takes `AgentRunInput.steering` messages mid-run. */
  readonly supportsSteering?: boolean;
  readonly type: 'sdk';
  readonly supportsSessionResumption: false;
  readonly requiresContinuationAfterContextRotation?: boolean;
  run(input: AgentRunInput): AsyncIterable<AgentStreamEvent>;
}

export interface CLIExecutionStrategy {
  /** True when the strategy takes `AgentRunInput.steering` messages mid-run. */
  readonly supportsSteering?: boolean;
  readonly type: 'cli';
  readonly supportsSessionResumption: true;
  readonly requiresContinuationAfterContextRotation?: boolean;
  run(input: AgentRunInput): Promise<AgentRunResult>;
}

export interface StatelessCLIExecutionStrategy {
  /** True when the strategy takes `AgentRunInput.steering` messages mid-run. */
  readonly supportsSteering?: boolean;
  readonly type: 'cli';
  readonly supportsSessionResumption: false;
  readonly requiresContinuationAfterContextRotation?: boolean;
  run(input: AgentRunInput): Promise<AgentRunResult>;
}

export type ExecutionStrategy =
  | SDKExecutionStrategy
  | StatelessSDKExecutionStrategy
  | CLIExecutionStrategy
  | StatelessCLIExecutionStrategy;

/**
 * How a provider receives the `skill_load` tool.
 *
 * - `in-process`: the agent-runner constructs the skill-loader server via
 *   `@anthropic-ai/claude-agent-sdk`'s `createSdkMcpServer` and hands it to
 *   the provider as a `transport: 'sdk'` entry. Only providers running on
 *   the Anthropic SDK runtime can host this (currently `claude-code`).
 * - `stdio`: the agent-runner spawns `dist/tools/skill-loader-mcp-server.js`
 *   as a stdio MCP child process; the provider proxies it through its own
 *   MCP layer like any other stdio server. Required for every provider
 *   whose runtime can't host the in-process SDK server — including CLI-
 *   strategy providers (gemini-cli) AND SDK-strategy providers that
 *   delegate MCP to a child wrapper (codex-cli, openai-compatible).
 *
 * Decoupled from `ExecutionStrategy['type']` because the run-loop interface
 * (`'sdk'` returns AsyncIterable, `'cli'` returns Promise) is orthogonal to
 * how the provider hosts MCP servers. Conflating the two left codex-cli
 * and openai-compatible silently without `skill_load`.
 */
export type SkillLoaderTransport = 'in-process' | 'stdio';

export interface AgentProvider {
  readonly name: ProviderName;
  readonly skillLoaderTransport: SkillLoaderTransport;
  /**
   * Whether the provider applies `allowedTools` from canonical MCP server
   * entries. When false, every tool of such a server reaches the model and
   * the runners log a warning (see `warnIfMcpAllowedToolsIgnored`).
   */
  readonly enforcesMcpAllowedTools: boolean;
  /**
   * Whether the provider's MCP client applies the `timeoutMs` of a canonical
   * MCP server entry. Only then can a host tool call block as long as the
   * longest host tool (a waited `background_agent` spawn). Unset means no.
   */
  readonly honorsMcpServerTimeout?: boolean;
  createExecutionStrategy(): ExecutionStrategy;
  prepareBackgroundInvocation(
    input: ProviderSpawnInput,
  ): Result<PreparedProviderInvocation, BackgroundAgentError>;
  parseBackgroundResult(
    raw: {
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
    },
    resultFiles?: PreparedProviderResultFiles,
  ): ProviderResult;
  estimateContextUsage(usage: AgentUsage): ContextUsage;
}
