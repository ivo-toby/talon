import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok, type Result } from 'neverthrow';
import { BackgroundAgentError } from '../core/errors/error-types.js';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentProvider, AgentRunInput, AgentStreamEvent } from './provider.js';
import type {
  AgentUsage,
  CanonicalMcpServer,
  ContextUsage,
  PreparedProviderInvocation,
  ProviderName,
  ProviderResult,
  ProviderSpawnInput,
} from './provider-types.js';
import type { ProviderConfig } from '../core/config/config-types.js';

export class ClaudeCodeProvider implements AgentProvider {
  readonly name: ProviderName;
  readonly skillLoaderTransport = 'in-process' as const;
  readonly enforcesMcpAllowedTools = false;

  constructor(
    private readonly config: ProviderConfig,
    name: ProviderName = 'claude-code',
  ) {
    this.name = name;
  }

  /**
   * Resolve the executable for background (subprocess) invocations.
   *
   * Foreground turns run through the Agent SDK in-process, but background
   * runs spawn the Claude Code CLI as a subprocess.
   *
   * An explicitly configured `command` (anything other than the default
   * bare `claude`) is honored verbatim — an operator who set a specific
   * path or wrapper did so deliberately.
   *
   * For the default `claude`, we resolve the native Claude Code binary that
   * ships with `@anthropic-ai/claude-agent-sdk` as a per-platform optional
   * dependency (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>[-musl]`)
   * and spawn it directly. That makes background runs work without a
   * `claude` binary on PATH (e.g. inside the docker image, where only the
   * SDK dependency is present) and keeps the CLI version matched to the SDK
   * the foreground path uses. Falls back to bare `claude` if no matching
   * platform package is installed (e.g. `npm install --omit=optional`).
   */
  private resolveBackgroundCommand(): { command: string; prefixArgs: string[] } {
    if (this.config.command !== 'claude') {
      return { command: this.config.command, prefixArgs: [] };
    }
    const nativeBinary = resolveSdkNativeBinary();
    if (nativeBinary) {
      return { command: nativeBinary, prefixArgs: [] };
    }
    return { command: this.config.command, prefixArgs: [] };
  }

  createExecutionStrategy() {
    return {
      type: 'sdk' as const,
      supportsSessionResumption: true as const,
      supportsSteering: true,
      run: (input: AgentRunInput): AsyncIterable<AgentStreamEvent> => this.runSdkStrategy(input),
    };
  }

  prepareBackgroundInvocation(
    input: ProviderSpawnInput,
  ): Result<PreparedProviderInvocation, BackgroundAgentError> {
    let tempDir: string | undefined;

    try {
      tempDir = join(tmpdir(), `talon-provider-claude-code-${randomUUID()}`);
      mkdirSync(tempDir, { recursive: true, mode: 0o700 });

      const mcpConfigPath = join(tempDir, 'mcp-config.json');
      writeFileSync(
        mcpConfigPath,
        JSON.stringify({ mcpServers: this.toClaudeMcpServers(input.mcpServers) }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );

      const args = [
        '--print',
        '--output-format',
        'json',
        '--append-system-prompt',
        input.systemPrompt,
        '--mcp-config',
        mcpConfigPath,
        '--strict-mcp-config',
        ...(input.disableNativeShellAndFilesystemTools
          ? ['--tools', 'WebSearch,WebFetch']
          : []),
        '--dangerously-skip-permissions',
        '--no-session-persistence',
      ];

      if (input.model) {
        args.push('--model', input.model);
      }

      const { command, prefixArgs } = this.resolveBackgroundCommand();

      return ok({
        command,
        args: [...prefixArgs, ...args],
        stdin: input.prompt,
        env: input.traceparent ? { TALOND_TRACEPARENT: input.traceparent } : undefined,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        cleanupPaths: [tempDir],
      });
    } catch (cause) {
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }

      return err(
        new BackgroundAgentError(
          `Claude Code: failed to prepare background invocation: ${String(cause)}`,
          cause instanceof Error ? cause : undefined,
        ),
      );
    }
  }

  parseBackgroundResult(raw: {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timedOut: boolean;
  }): ProviderResult {
    let output = raw.stdout;
    let usage: AgentUsage | undefined;

    try {
      const parsed = JSON.parse(raw.stdout) as {
        result?: string;
        total_cost_usd?: number;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };

      if (typeof parsed.result === 'string' && parsed.result.length > 0) {
        output = parsed.result;
      }

      if (parsed.usage) {
        usage = {
          inputTokens: parsed.usage.input_tokens ?? 0,
          outputTokens: parsed.usage.output_tokens ?? 0,
          cacheReadTokens: parsed.usage.cache_read_input_tokens,
          cacheWriteTokens: parsed.usage.cache_creation_input_tokens,
          totalCostUsd: parsed.total_cost_usd,
        };
      }
    } catch {
      // Plain-text output is valid fallback behavior.
    }

    return {
      output,
      stderr: raw.stderr,
      exitCode: raw.exitCode,
      timedOut: raw.timedOut,
      usage,
    };
  }

  estimateContextUsage(usage: AgentUsage): ContextUsage {
    const cacheReadTokens = usage.cacheReadTokens ?? 0;
    const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
    return {
      inputTokens: usage.inputTokens,
      metrics: {
        input_tokens: usage.inputTokens,
        cache_read_input_tokens: cacheReadTokens,
        cache_creation_input_tokens: cacheWriteTokens,
        cache_total_input_tokens: cacheReadTokens + cacheWriteTokens,
      },
    };
  }

  private async *runSdkStrategy(input: AgentRunInput): AsyncIterable<AgentStreamEvent> {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const options: Record<string, unknown> = {
      model: input.model,
      systemPrompt: input.systemPrompt,
      permissionMode: 'bypassPermissions' as const,
      allowDangerouslySkipPermissions: true,
      cwd: input.cwd,
      maxTurns: input.maxTurns,
      ...(input.disableNativeShellAndFilesystemTools
        ? { tools: ['WebSearch', 'WebFetch'] }
        : {}),
    };

    if (Object.keys(input.mcpServers).length > 0) {
      options.mcpServers = this.toClaudeMcpServers(input.mcpServers);
    }

    if (input.sessionId) {
      options.resume = input.sessionId;
    }

    // A stopped or timed-out run aborts the SDK query, which ends the Claude
    // Code process and its tool calls.
    const abortController = new AbortController();
    const onAbort = (): void => abortController.abort();
    if (input.abortSignal?.aborted) {
      abortController.abort();
    } else {
      input.abortSignal?.addEventListener('abort', onAbort, { once: true });
    }
    options.abortController = abortController;

    // Steering runs the query in streaming-input mode: the prompt is the first
    // message of an input stream that stays open while the run works, and a
    // message the user sends meanwhile is pushed with priority 'next', so
    // Claude folds it in between tool rounds (or answers it in a follow-up
    // turn of this query). The stream is closed once every pushed message has
    // been answered; until then the query keeps running.
    const steering = input.steering;
    const inputStream = steering ? new SdkInputStream() : null;
    const pendingSteers = new Set<string>();
    let steeringGuard: ReturnType<typeof setTimeout> | undefined;
    const clearSteeringGuard = (): void => {
      if (steeringGuard) clearTimeout(steeringGuard);
      steeringGuard = undefined;
    };
    const finishInput = (): void => {
      clearSteeringGuard();
      steering?.close();
      inputStream?.end();
    };
    // Consumption is read from `user_message_uuids`, with the singular
    // `user_message_uuid` as fallback for producers that send only that.
    const markConsumed = (frame: { user_message_uuids?: unknown; user_message_uuid?: unknown }): void => {
      if (!steering) return;
      const uuids = Array.isArray(frame.user_message_uuids)
        ? frame.user_message_uuids
        : [frame.user_message_uuid];
      for (const uuid of uuids) {
        if (typeof uuid === 'string' && pendingSteers.delete(uuid)) steering.consumed(uuid);
      }
    };
    if (steering && inputStream) {
      // A client uuid on the prompt makes the CLI echo the uuids a turn
      // consumed (`user_message_uuids`) on its frames and result.
      inputStream.push({
        type: 'user',
        message: { role: 'user', content: input.prompt },
        parent_tool_use_id: null,
        uuid: randomUUID(),
      });
      steering.attach((steer) => {
        pendingSteers.add(steer.id);
        inputStream.push({
          type: 'user',
          message: { role: 'user', content: steer.content },
          parent_tool_use_id: null,
          // Talon message IDs are UUIDs, which the SDK echoes back in results.
          uuid: steer.id as SDKUserMessage['uuid'],
          priority: 'next',
          // Chat text the user typed: no slash-command dispatch, no @path expansion.
          client_composed: true,
        });
      });
    }

    const agentQuery = query({
      prompt: inputStream ?? input.prompt,
      options: options,
    });

    // One query can answer several messages (steering), each turn ending in
    // its own result; the run reports them as one result.
    const results: Array<Extract<AgentStreamEvent, { type: 'result' }>['result']> = [];

    try {
      for await (const message of agentQuery) {
        if (message.type === 'assistant') {
          // A turn is running: the follow-up guard is no longer needed.
          // Other frames (system, hooks, tasks) do not count as a turn.
          clearSteeringGuard();
          markConsumed(message);
        }
        if (message.type === 'assistant' && message.message?.content) {
          for (const block of this.getContentBlocks(message.message.content)) {
            const textEvent = this.toTextEvent(block);
            if (textEvent) {
              yield textEvent;
            }

            const toolEvent = this.toToolEvent(block);
            if (toolEvent) {
              yield toolEvent;
            }
          }
          continue;
        }

        if (message.type === 'user' && message.message?.content) {
          for (const block of this.getContentBlocks(message.message.content)) {
            const toolEvent = this.toToolEvent(block);
            if (toolEvent) {
              yield toolEvent;
            }
          }
          continue;
        }

        if (message.type === 'result') {
          const result = message as {
            result?: string;
            session_id?: string;
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
            total_cost_usd?: number;
            is_error?: boolean;
            user_message_uuids?: unknown;
            user_message_uuid?: unknown;
          };

          results.push({
            output: result.result ?? '',
            sessionId: result.session_id,
            usage: {
              inputTokens: result.usage?.input_tokens ?? 0,
              outputTokens: result.usage?.output_tokens ?? 0,
              cacheReadTokens: result.usage?.cache_read_input_tokens,
              cacheWriteTokens: result.usage?.cache_creation_input_tokens,
              totalCostUsd: result.total_cost_usd,
            },
            isError: result.is_error ?? false,
          });

          if (inputStream) {
            markConsumed(result);
            if (pendingSteers.size === 0 || result.is_error) {
              // Everything sent has been answered (or the turn failed): end
              // the query. Messages offered from now on stay queued. Closing
              // before turn_end tells the runner this was the last turn.
              finishInput();
            } else {
              // A message arrived too late for this turn; Claude starts a
              // follow-up turn for it. If none starts, end the query and let
              // the message run from the queue.
              steeringGuard = setTimeout(finishInput, STEERING_FOLLOW_UP_TIMEOUT_MS);
            }
            // Each turn's answer is delivered when the turn ends. An error turn
            // answered nothing, which the runner must know.
            yield result.is_error ? { type: 'turn_end', isError: true } : { type: 'turn_end' };
          }
          continue;
        }

        const toolMessage = message as {
          type?: string;
          tool?: string;
          name?: string;
          tool_name?: string;
          tool_use_id?: string;
          input?: unknown;
          content?: unknown;
          is_error?: boolean;
          subtype?: string;
          server_name?: string;
        };
        if (
          toolMessage.type &&
          toolMessage.type !== 'assistant' &&
          toolMessage.type !== 'result' &&
          toolMessage.type !== 'user'
        ) {
          yield {
            type: 'tool_event',
            messageType: toolMessage.type,
            tool: toolMessage.tool ?? toolMessage.name ?? toolMessage.tool_name,
            toolUseId: toolMessage.tool_use_id,
            input: toolMessage.input,
            output: this.isToolResultMessageType(toolMessage.type)
              ? toolMessage.content
              : undefined,
            isError: this.isToolResultMessageType(toolMessage.type)
              ? (toolMessage.is_error ?? false)
              : undefined,
            subtype: toolMessage.subtype,
            serverName: toolMessage.server_name,
          };
        }
      }

      const combined = combineResults(results);
      if (combined) yield { type: 'result', result: combined };
    } finally {
      finishInput();
      input.abortSignal?.removeEventListener('abort', onAbort);
      if (typeof agentQuery.return === 'function') {
        agentQuery.return(undefined).catch(() => {});
      }
    }
  }

  private toClaudeMcpServers(
    mcpServers: Record<string, CanonicalMcpServer>,
  ): Record<string, unknown> {
    const nativeServers: Record<string, unknown> = {};

    for (const [name, server] of Object.entries(mcpServers)) {
      if (server.transport === 'sdk') {
        nativeServers[name] = server.instance;
        continue;
      }

      if (server.transport === 'stdio') {
        nativeServers[name] = {
          type: 'stdio',
          command: server.command,
          args: server.args,
          ...(server.env ? { env: server.env } : {}),
        };
        continue;
      }

      nativeServers[name] = {
        type: server.transport,
        url: server.url,
        ...(server.headers ? { headers: server.headers } : {}),
      };
    }

    return nativeServers;
  }

  private getContentBlocks(content: unknown): unknown[] {
    return Array.isArray(content) ? content : [];
  }

  private toTextEvent(block: unknown): Extract<AgentStreamEvent, { type: 'text' }> | null {
    if (
      typeof block === 'object' &&
      block !== null &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      return { type: 'text', content: block.text };
    }

    return null;
  }

  private toToolEvent(block: unknown): Extract<AgentStreamEvent, { type: 'tool_event' }> | null {
    if (typeof block !== 'object' || block === null || !('type' in block)) {
      return null;
    }

    const messageType = block.type;
    if (typeof messageType !== 'string') {
      return null;
    }

    if (this.isToolUseMessageType(messageType)) {
      const tool = 'name' in block && typeof block.name === 'string' ? block.name : undefined;
      const toolUseId = 'id' in block && typeof block.id === 'string' ? block.id : undefined;
      const serverName =
        'server_name' in block && typeof block.server_name === 'string'
          ? block.server_name
          : undefined;

      return {
        type: 'tool_event',
        messageType,
        tool,
        toolUseId,
        input: 'input' in block ? block.input : undefined,
        serverName,
        subtype: undefined,
      };
    }

    if (!this.isToolResultMessageType(messageType)) {
      return null;
    }

    return {
      type: 'tool_event',
      messageType,
      toolUseId:
        'tool_use_id' in block && typeof block.tool_use_id === 'string'
          ? block.tool_use_id
          : undefined,
      output: 'content' in block ? block.content : undefined,
      isError: this.readToolResultError(block),
      subtype: undefined,
    };
  }

  private isToolUseMessageType(messageType: string): boolean {
    return (
      messageType === 'tool_use' ||
      messageType === 'server_tool_use' ||
      messageType === 'mcp_tool_use'
    );
  }

  private isToolResultMessageType(messageType: string): boolean {
    return (
      messageType === 'tool_result' ||
      messageType === 'mcp_tool_result' ||
      messageType.endsWith('_tool_result')
    );
  }

  private readToolResultError(block: Record<string, unknown>): boolean {
    if ('is_error' in block && typeof block.is_error === 'boolean') {
      return block.is_error;
    }

    const content = 'content' in block ? block.content : undefined;
    if (
      typeof content === 'object' &&
      content !== null &&
      'type' in content &&
      typeof content.type === 'string'
    ) {
      return content.type.endsWith('_error');
    }

    return false;
  }
}

/**
 * Locate the SDK's native Claude Code binary, mirroring the SDK's own lookup:
 * on Linux prefer the musl or glibc package matching the running libc, then
 * the other as a fallback; on other platforms the single matching package.
 */
function resolveSdkNativeBinary(): string | null {
  const platform = process.platform;
  const arch = process.arch;
  const prefix = '@anthropic-ai/claude-agent-sdk';
  const candidates =
    platform === 'linux'
      ? isMuslRuntime()
        ? [`${prefix}-linux-${arch}-musl`, `${prefix}-linux-${arch}`]
        : [`${prefix}-linux-${arch}`, `${prefix}-linux-${arch}-musl`]
      : [`${prefix}-${platform}-${arch}`];
  const executable = platform === 'win32' ? 'claude.exe' : 'claude';
  const require = createRequire(import.meta.url);
  for (const candidate of candidates) {
    try {
      const resolved = require.resolve(`${candidate}/${executable}`);
      if (existsSync(resolved)) {
        return resolved;
      }
    } catch {
      // Package not installed for this platform — try the next candidate.
    }
  }
  return null;
}

function isMuslRuntime(): boolean {
  if (process.platform !== 'linux') {
    return false;
  }
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  return report?.header?.glibcVersionRuntime === undefined;
}

/**
 * How long the query waits for Claude to start a follow-up turn for a steered
 * message that missed the previous turn, before ending the run and leaving the
 * message to the queue.
 */
const STEERING_FOLLOW_UP_TIMEOUT_MS = 15_000;

type SdkStreamedUserMessage = SDKUserMessage;

/** Push-based input stream for the SDK's streaming-input mode. */
class SdkInputStream implements AsyncIterable<SdkStreamedUserMessage> {
  private readonly buffer: SdkStreamedUserMessage[] = [];
  private waiting: ((result: IteratorResult<SdkStreamedUserMessage>) => void) | null = null;
  private ended = false;

  push(message: SdkStreamedUserMessage): void {
    if (this.ended) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: message, done: false });
    } else {
      this.buffer.push(message);
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SdkStreamedUserMessage> {
    return {
      next: (): Promise<IteratorResult<SdkStreamedUserMessage>> => {
        const next = this.buffer.shift();
        if (next) return Promise.resolve({ value: next, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
      return: (): Promise<IteratorResult<SdkStreamedUserMessage>> => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

type RunResult = Extract<AgentStreamEvent, { type: 'result' }>['result'];

/** Folds the results of one query's turns into one run result (usage summed). */
function combineResults(results: readonly RunResult[]): RunResult | null {
  if (results.length === 0) return null;
  if (results.length === 1) return results[0];
  const sum = (pick: (r: RunResult) => number | undefined): number | undefined => {
    let total: number | undefined;
    for (const r of results) {
      const value = pick(r);
      if (value !== undefined) total = (total ?? 0) + value;
    }
    return total;
  };
  const last = results[results.length - 1];
  // total_cost_usd is cumulative across the turns of one streaming-input
  // query (each result carries the running total), so the last value is the
  // run's cost; usage is per turn and is summed for accounting, while the
  // last turn's usage is what context rotation must gate on.
  const lastCost = [...results].reverse().find((r) => r.usage.totalCostUsd !== undefined)?.usage
    .totalCostUsd;
  return {
    output: results
      .map((r) => r.output)
      .filter((o) => o.length > 0)
      .join('\n\n'),
    sessionId: [...results].reverse().find((r) => r.sessionId)?.sessionId,
    usage: {
      inputTokens: sum((r) => r.usage.inputTokens) ?? 0,
      outputTokens: sum((r) => r.usage.outputTokens) ?? 0,
      cacheReadTokens: sum((r) => r.usage.cacheReadTokens),
      cacheWriteTokens: sum((r) => r.usage.cacheWriteTokens),
      ...(lastCost !== undefined ? { totalCostUsd: lastCost } : {}),
    },
    lastStepUsage: last.usage,
    isError: last.isError,
  };
}
