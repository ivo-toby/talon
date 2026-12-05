/**
 * Tool filtering based on persona capabilities.
 *
 * Maps capability labels from persona config to MCP tool names and provides
 * functions to determine which host tools a persona is allowed to use.
 *
 * Capability format: `<domain>.<action>` or `<domain>.<action>:<scope>`
 * Tool name format (MCP): `schedule_manage`, `channel_send`, etc.
 * Tool name format (internal): `schedule.manage`, `channel.send`, etc.
 *
 * The mapping uses the domain + action portion of the capability label to
 * match against known host tool names. The scope portion (after `:`) is
 * ignored for tool-level filtering — it is used for finer-grained access
 * control within handlers (e.g., which channels can be sent to). An unscoped
 * label grants the tool exactly like `:*` does. The one scope enforced today is
 * `persona.send:<persona-name>` (see `personas/persona-delegation.ts`).
 */

import type { ResolvedCapabilities } from '../personas/persona-types.js';

// ---------------------------------------------------------------------------
// Capability-to-tool mapping
// ---------------------------------------------------------------------------

/**
 * Single source of truth for the host tool registry.
 *
 * Each entry maps: capability prefix → internal name → MCP name.
 * The capability prefix is the `domain.action` part of a capability label
 * (e.g., `channel.send` from `channel.send:TalonMain`).
 *
 * Adding a new host tool requires only a single entry here.
 */
export const HOST_TOOL_REGISTRY: ReadonlyArray<{
  /** Capability prefix that grants access to this tool. */
  capabilityPrefix: string;
  /** Internal dot-notation tool name used by the bridge dispatcher. */
  internalName: string;
  /** MCP-style underscore tool name used in the MCP server protocol. */
  mcpName: string;
}> = [
  { capabilityPrefix: 'schedule.manage', internalName: 'schedule.manage', mcpName: 'schedule_manage' },
  { capabilityPrefix: 'script.manage', internalName: 'script.manage', mcpName: 'script_manage' },
  { capabilityPrefix: 'script.run', internalName: 'script.run', mcpName: 'script_run' },
  { capabilityPrefix: 'channel.send', internalName: 'channel.send', mcpName: 'channel_send' },
  { capabilityPrefix: 'channel.send', internalName: 'channel.list', mcpName: 'channel_list' },
  { capabilityPrefix: 'channel.send', internalName: 'channel.broadcast', mcpName: 'channel_broadcast' },
  // Emoji reactions in the run's own conversation. A separate capability from
  // channel.send: reacting never delivers text and never leaves the chat.
  { capabilityPrefix: 'channel.react', internalName: 'channel.react', mcpName: 'channel_react' },
  { capabilityPrefix: 'persona.send', internalName: 'persona.send', mcpName: 'persona_send' },
  { capabilityPrefix: 'persona.send', internalName: 'persona.task_status', mcpName: 'persona_task_status' },
  { capabilityPrefix: 'persona.send', internalName: 'persona.task_cancel', mcpName: 'persona_task_cancel' },
  { capabilityPrefix: 'persona.send', internalName: 'persona.list', mcpName: 'persona_list' },
  { capabilityPrefix: 'memory.access', internalName: 'memory.access', mcpName: 'memory_access' },
  { capabilityPrefix: 'net.http', internalName: 'net.http', mcpName: 'net_http' },
  { capabilityPrefix: 'db.query', internalName: 'db.query', mcpName: 'db_query' },
  { capabilityPrefix: 'execution.env', internalName: 'execution.env', mcpName: 'execution_env' },
  { capabilityPrefix: 'subagent.invoke', internalName: 'subagent.invoke', mcpName: 'subagent_invoke' },
  { capabilityPrefix: 'subagent.background', internalName: 'subagent.background', mcpName: 'background_agent' },
  // Text-only Image/Finding discovery. The capability prefix gates the tool;
  // the handler re-checks `image.read:thread` and the thread itself, so this
  // entry is exposure, not authorization.
  { capabilityPrefix: 'image.read', internalName: 'image.lookup', mcpName: 'image_lookup' },
];

/** Derived lookup: MCP tool name → internal tool name. Used by bridge and MCP server. */
export const MCP_TO_INTERNAL = new Map(
  HOST_TOOL_REGISTRY.map((e) => [e.mcpName, e.internalName]),
);

/** All known host tool names (internal format). */
export const ALL_HOST_TOOLS = HOST_TOOL_REGISTRY.map((e) => e.internalName);

/**
 * Capability prefixes that grant a permission inside another tool instead of
 * exposing a tool of their own. `channel.attach` lets `channel_send` (and a
 * run's own reply) carry file attachments; on its own it exposes nothing.
 */
export const MODIFIER_CAPABILITY_PREFIXES: ReadonlySet<string> = new Set(['channel.attach']);

/** Set of all known capability prefixes (domain.action). Used for validation. */
export const KNOWN_CAPABILITY_PREFIXES = new Set([
  ...HOST_TOOL_REGISTRY.map((e) => e.capabilityPrefix),
  ...MODIFIER_CAPABILITY_PREFIXES,
]);

// ---------------------------------------------------------------------------
// Capability descriptions (used by CLI tooling)
// ---------------------------------------------------------------------------

/**
 * Human-readable descriptions of all capability labels, grouped by tool.
 *
 * Used by `talonctl list-capabilities` and `set-capabilities` for display
 * and validation. Add new entries here when adding new host tools.
 */
export const CAPABILITY_DESCRIPTIONS: ReadonlyArray<{
  /** The tool's capability prefix (matches HOST_TOOL_REGISTRY capabilityPrefix). */
  toolPrefix: string;
  /** MCP tool name for display. */
  mcpName: string;
  /** Individual capability labels with descriptions. */
  labels: ReadonlyArray<{ label: string; description: string }>;
}> = [
  {
    toolPrefix: 'memory.access',
    mcpName: 'memory_access',
    labels: [
      { label: 'memory.access:thread', description: 'Read and write per-thread memory items' },
    ],
  },
  {
    toolPrefix: 'net.http',
    mcpName: 'net_http',
    labels: [
      { label: 'net.http:egress', description: 'Make outbound HTTP requests' },
    ],
  },
  {
    toolPrefix: 'channel.send',
    mcpName: 'channel_send',
    labels: [
      { label: 'channel.send:*', description: 'Send messages to any channel; also grants channel.list (discover targets) and channel.broadcast (fan out to all bound chats)' },
    ],
  },
  {
    toolPrefix: 'channel.attach',
    mcpName: 'channel_send',
    labels: [
      { label: 'channel.attach:*', description: 'Attach files (images, PDFs, logs) from the configured attachments.outbound.allowedRoots to channel_send messages; needs channel.send as well' },
    ],
  },
  {
    toolPrefix: 'channel.react',
    mcpName: 'channel_react',
    labels: [
      { label: 'channel.react:*', description: 'Place or remove emoji reactions on messages in the current conversation (Telegram, WhatsApp)' },
    ],
  },
  {
    toolPrefix: 'persona.send',
    mcpName: 'persona_send',
    labels: [
      { label: 'persona.send:*', description: 'Send tasks to any persona, discover available personas for delegation, and follow or cancel your delegated tasks (persona_task_status, persona_task_cancel)' },
      { label: 'persona.send:<persona-name>', description: 'Restrict delegation to that one persona (e.g. persona.send:researcher); list several to allow several. persona_send and persona_list only offer the allowed personas; the task status/cancel tools stay available' },
    ],
  },
  {
    toolPrefix: 'schedule.manage',
    mcpName: 'schedule_manage',
    labels: [
      { label: 'schedule.manage:own', description: 'Create/update/delete schedules' },
    ],
  },
  {
    toolPrefix: 'script.manage',
    mcpName: 'script_manage',
    labels: [
      { label: 'script.manage:own', description: 'Write, test and send scripts for approval' },
    ],
  },
  {
    toolPrefix: 'script.run',
    mcpName: 'script_run',
    labels: [
      { label: 'script.run:*', description: 'Run any approved script of the persona' },
      { label: 'script.run:<script-name>', description: 'Run that one approved script. In requireApproval: ask the user for each run that the agent starts' },
    ],
  },
  {
    toolPrefix: 'db.query',
    mcpName: 'db_query',
    labels: [
      { label: 'db.query:own', description: 'Query the database (read-only)' },
    ],
  },
  {
    toolPrefix: 'execution.env',
    mcpName: 'execution_env',
    labels: [
      { label: 'execution.env', description: 'Manage isolated Sprite execution environments' },
    ],
  },
  {
    toolPrefix: 'subagent.invoke',
    mcpName: 'subagent_invoke',
    labels: [
      { label: 'subagent.invoke', description: 'Invoke sub-agents synchronously' },
    ],
  },
  {
    toolPrefix: 'subagent.background',
    mcpName: 'background_agent',
    labels: [
      { label: 'subagent.background', description: 'Launch background agent tasks' },
    ],
  },
  {
    toolPrefix: 'image.read',
    mcpName: 'image_lookup',
    labels: [
      {
        label: 'image.read:thread',
        description:
          'List the current thread\'s Images and read their saved Findings (text only: no pixels, paths, model calls, or downloads)',
      },
    ],
  },
];

/** All known capability labels (flat list). Used for validation. */
export const ALL_CAPABILITY_LABELS = CAPABILITY_DESCRIPTIONS.flatMap(
  (tool) => tool.labels.map((l) => l.label),
);

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Extracts the `domain.action` prefix from a capability label.
 *
 * Examples:
 *   - `channel.send:TalonMain` → `channel.send`
 *   - `fs.read:workspace` → `fs.read`
 *   - `memory.access` → `memory.access`
 *
 * Returns `null` if the label does not match the expected format.
 */
export function extractCapabilityPrefix(label: string): string | null {
  const colonIndex = label.indexOf(':');
  const prefix = colonIndex === -1 ? label : label.slice(0, colonIndex);

  // Must match `word.word` pattern.
  if (/^\w+\.\w+$/.test(prefix)) {
    return prefix;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

/**
 * Given resolved capabilities, returns the set of MCP tool names (underscore
 * format) that the persona is allowed to use.
 *
 * A tool is allowed if its corresponding capability prefix appears in either
 * the `allow` or `requireApproval` list. Tools in `requireApproval` are still
 * exposed (the agent can call them), but future enforcement at the bridge
 * level can gate execution with an approval step.
 *
 * If capabilities are empty (both allow and requireApproval are empty arrays),
 * no host tools are exposed — this is the secure default.
 */
export function filterAllowedMcpTools(capabilities: ResolvedCapabilities): string[] {
  const allowedMcpNames = new Set<string>();

  const allLabels = [...capabilities.allow, ...capabilities.requireApproval];

  for (const label of allLabels) {
    const prefix = extractCapabilityPrefix(label);
    if (prefix === null) continue;

    for (const entry of HOST_TOOL_REGISTRY) {
      if (entry.capabilityPrefix === prefix) {
        allowedMcpNames.add(entry.mcpName);
      }
    }
  }

  return [...allowedMcpNames];
}

export interface VoiceMcpToolAccess {
  /** Host tools that can be exposed to the voice provider without approval. */
  readonly allowedMcpTools: string[];
  /** Host tools that remain persona-authorized but require approval. */
  readonly deniedMcpTools: string[];
}

/**
 * Resolves the voice-safe subset of host tools.
 *
 * Normal provider execution intentionally keeps the existing union semantics
 * in {@link filterAllowedMcpTools}. Voice has no interactive approval channel,
 * so approval-gated capability families are omitted and denied again at the
 * bridge using trusted run metadata.
 */
export function filterVoiceMcpTools(capabilities: ResolvedCapabilities): VoiceMcpToolAccess {
  const approvalPrefixes = new Set(
    capabilities.requireApproval
      .map(extractCapabilityPrefix)
      .filter((prefix): prefix is string => prefix !== null),
  );
  const allowedPrefixes = new Set(
    capabilities.allow
      .map(extractCapabilityPrefix)
      .filter((prefix): prefix is string => prefix !== null && !approvalPrefixes.has(prefix)),
  );

  const allowedMcpTools: string[] = [];
  const deniedMcpTools: string[] = [];
  for (const entry of HOST_TOOL_REGISTRY) {
    if (approvalPrefixes.has(entry.capabilityPrefix)) {
      deniedMcpTools.push(entry.mcpName);
    } else if (allowedPrefixes.has(entry.capabilityPrefix)) {
      allowedMcpTools.push(entry.mcpName);
    }
  }

  return { allowedMcpTools, deniedMcpTools };
}

/**
 * Given resolved capabilities, returns the set of internal (dot-notation)
 * tool names that the persona is allowed to use.
 *
 * Same logic as `filterAllowedMcpTools` but returns dot-notation names.
 */
export function filterAllowedTools(capabilities: ResolvedCapabilities): string[] {
  const allowedTools = new Set<string>();

  const allLabels = [...capabilities.allow, ...capabilities.requireApproval];

  for (const label of allLabels) {
    const prefix = extractCapabilityPrefix(label);
    if (prefix === null) continue;

    for (const entry of HOST_TOOL_REGISTRY) {
      if (entry.capabilityPrefix === prefix) {
        allowedTools.add(entry.internalName);
      }
    }
  }

  return [...allowedTools];
}

/**
 * Checks whether a specific tool (internal dot-notation name) is allowed
 * by the given capabilities. Uses direct lookup instead of recomputing the
 * full allowed set on each call.
 */
export function isToolAllowed(toolName: string, capabilities: ResolvedCapabilities): boolean {
  const allLabels = [...capabilities.allow, ...capabilities.requireApproval];

  for (const label of allLabels) {
    const prefix = extractCapabilityPrefix(label);
    if (prefix === null) continue;

    const hasMatch = HOST_TOOL_REGISTRY.some(
      (entry) => entry.capabilityPrefix === prefix && entry.internalName === toolName,
    );
    if (hasMatch) return true;
  }

  return false;
}

/**
 * True when any `allow` or `requireApproval` label has the given
 * `domain.action` prefix (scoped or not). Used by handlers that re-check a
 * modifier capability such as `channel.attach`.
 */
export function hasCapabilityPrefix(capabilities: ResolvedCapabilities, prefix: string): boolean {
  return [...capabilities.allow, ...capabilities.requireApproval].some(
    (label) => extractCapabilityPrefix(label) === prefix,
  );
}
