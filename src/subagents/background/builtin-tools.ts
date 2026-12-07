import { err, ok, type Result } from 'neverthrow';
import type { ScriptError, ScriptToolInfo } from '../../scripts/types.js';

export type ResolvedToolName =
  | { ok: true; server: string; tool: string; scriptName: string }
  | { ok: false; reason: 'unknown' | 'ambiguous' };

const CLAUDE_PREFIX = 'mcp__';

/** Servers whose name is a prefix of `name` followed by `separator`, with a non-empty tool part. */
function matchPrefix(
  rest: string,
  serverNames: readonly string[],
  separator: string,
): { server: string; tool: string }[] {
  const matches: { server: string; tool: string }[] = [];
  for (const server of serverNames) {
    const prefix = server + separator;
    if (rest.startsWith(prefix) && rest.length > prefix.length) {
      matches.push({ server, tool: rest.slice(prefix.length) });
    }
  }
  return matches;
}

function fromMatches(matches: { server: string; tool: string }[]): ResolvedToolName {
  const only = matches[0];
  if (only === undefined) return { ok: false, reason: 'unknown' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
  return {
    ok: true,
    server: only.server,
    tool: only.tool,
    scriptName: `${only.server}.${only.tool}`,
  };
}

/**
 * Resolve a tool name as written by a user or a model into `<server>.<tool>`.
 * Accepts the script form, the Claude form `mcp__<server>__<tool>`, and the
 * joined form `<server>_<tool>`, in that order.
 */
export function resolveToolName(name: string, serverNames: readonly string[]): ResolvedToolName {
  const dot = name.indexOf('.');
  if (dot !== -1) {
    const server = name.slice(0, dot);
    const tool = name.slice(dot + 1);
    if (!serverNames.includes(server) || tool === '') return { ok: false, reason: 'unknown' };
    return { ok: true, server, tool, scriptName: `${server}.${tool}` };
  }

  if (name.startsWith(CLAUDE_PREFIX)) {
    const claude = fromMatches(matchPrefix(name.slice(CLAUDE_PREFIX.length), serverNames, '__'));
    if (claude.ok) return claude;
  }

  return fromMatches(matchPrefix(name, serverNames, '_'));
}

export interface ResearcherTool {
  server: string;
  tool: string;
  scriptName: string;
}

const MAX_RESEARCHER_TOOLS = 10;

/**
 * Check that every named tool resolves to a distinct existing read tool.
 * Duplicate names count once.
 */
export async function checkResearcherTools(input: {
  names: readonly string[];
  serverNames: readonly string[];
  describe: (scriptName: string) => Promise<Result<ScriptToolInfo[], ScriptError>>;
}): Promise<Result<ResearcherTool[], string>> {
  const unique = [...new Set(input.names)];
  if (unique.length < 1 || unique.length > MAX_RESEARCHER_TOOLS) {
    return err(`tools must hold 1 to ${MAX_RESEARCHER_TOOLS} tool names`);
  }

  const tools: ResearcherTool[] = [];
  const seen = new Set<string>();
  for (const name of unique) {
    const resolved = resolveToolName(name, input.serverNames);
    if (!resolved.ok) {
      if (resolved.reason === 'ambiguous') {
        return err(`ambiguous tool name: ${name}; use <server>.<tool>`);
      }
      return err(`unknown tool: ${name}`);
    }
    // The tool name becomes an allowedTools pattern, so pattern characters are refused.
    if (/[*?]/.test(resolved.scriptName) || resolved.tool.startsWith('!')) {
      return err(`${name} is not a valid tool name for a researcher`);
    }
    if (seen.has(resolved.scriptName)) continue;
    seen.add(resolved.scriptName);

    const described = await input.describe(resolved.scriptName);
    if (described.isErr()) return err(`unknown tool: ${name}`);
    const info = described.value.find((t) => t.name === resolved.scriptName);
    if (!info) return err(`unknown tool: ${name}`);
    if (info.toolClass !== 'read') {
      return err(
        `${resolved.scriptName} is not a read tool; a researcher can only call read tools`,
      );
    }
    tools.push({
      server: resolved.server,
      tool: resolved.tool,
      scriptName: resolved.scriptName,
    });
  }
  return ok(tools);
}
