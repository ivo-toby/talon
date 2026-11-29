import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok, type Result } from 'neverthrow';
import { BackgroundAgentError } from '../core/errors/error-types.js';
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

    const agentQuery = query({
      prompt: input.prompt,
      options: options,
    });

    try {
      for await (const message of agentQuery) {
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
          };

          yield {
            type: 'result',
            result: {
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
            },
          };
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
    } finally {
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
