/**
 * Host-side tool: script.manage
 *
 * The way an agent writes, tests and sends a script for approval. A thin layer
 * on the ScriptService. The persona and the thread come from the trusted
 * execution context, never from the arguments. Gated by `script.manage:own`.
 */

import type pino from 'pino';
import type { ToolManifest, ToolCallResult } from '../tool-types.js';
import type { ToolExecutionContext } from './channel-send.js';
import type { ScriptService } from '../../scripts/service.js';
import type { ScriptFile } from '../../scripts/store.js';
import { ScriptError } from '../../scripts/types.js';

/** The actions that the built-in script-writer may use. */
const SCRIPT_WRITER_ACTIONS: ReadonlySet<string> = new Set([
  'guide',
  'tools',
  'show',
  'list',
  'save',
  'test',
]);

/** Arguments accepted by the script.manage tool. */
export interface ScriptManageArgs {
  action:
    | 'guide'
    | 'tools'
    | 'save'
    | 'test'
    | 'request_approval'
    | 'list'
    | 'show'
    | 'search'
    | 'pin'
    | 'unpin';
  /** `tools` (tool name), `show`, `pin` and `unpin` (script name). */
  name?: string;
  /** `tools`: several tool names, for their input schemas in one call. */
  names?: string[];
  /** `save`. */
  files?: { path: string; content: string }[];
  /** `test` and `request_approval`. */
  versionId?: string;
  /** `show`. */
  version?: number;
  /** `search`: words to find in the name or description of approved scripts. */
  query?: string;
}

export interface ScriptManageTool {
  readonly manifest: ToolManifest;
}

/** A result that holds script or dry-run data is cut to this many characters. */
const MAX_RESULT_CHARS = 8000;
const CUT_MARKER = '\n[cut]';
const MAX_FILES = 20;
const MAX_ID_CHARS = 100;
const MAX_TOOL_NAMES = 10;

const ACTIONS = new Set([
  'guide',
  'tools',
  'save',
  'test',
  'request_approval',
  'list',
  'show',
  'search',
  'pin',
  'unpin',
]);

class ArgumentError extends Error {}

function boundedString(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_CHARS) {
    throw new ArgumentError(message);
  }
  return value;
}

/** Small models send empty optional fields: `[]` means no names. */
function parseToolNames(value: unknown): string[] | undefined {
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) {
    return undefined;
  }
  const message = `names must be a list of 1 to ${MAX_TOOL_NAMES} tool names`;
  if (!Array.isArray(value) || value.length > MAX_TOOL_NAMES) {
    throw new ArgumentError(message);
  }
  return value.map((entry: unknown) => boundedString(entry, message));
}

/** `""` means no query. */
function parseToolQuery(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new ArgumentError('query must be text');
  if (value.length > MAX_ID_CHARS) throw new ArgumentError('query is too long');
  return value;
}

function parseFiles(value: unknown): ScriptFile[] {
  const message = `files must be a list of at most ${MAX_FILES} { path, content }`;
  if (!Array.isArray(value) || value.length > MAX_FILES) throw new ArgumentError(message);
  return value.map((entry: unknown): ScriptFile => {
    if (typeof entry !== 'object' || entry === null) throw new ArgumentError(message);
    const { path, content } = entry as Record<string, unknown>;
    if (typeof path !== 'string' || typeof content !== 'string') throw new ArgumentError(message);
    return { path, content };
  });
}

export class ScriptManageHandler {
  static readonly manifest: ToolManifest = {
    name: 'script.manage',
    description:
      'Writes, tests and sends scripts for approval. Call action "guide" before writing a script. Gated by script.manage:own.',
    capabilities: ['script.manage:own'],
    executionLocation: 'host',
  };

  constructor(
    private readonly deps: {
      /** The current script service, or null when scripts are off. */
      getService: () => ScriptService | null;
      /** The text of the authoring guide, or undefined when it did not load. */
      getGuide: () => string | undefined;
      logger: pino.Logger;
    },
  ) {}

  async execute(args: ScriptManageArgs, context: ToolExecutionContext): Promise<ToolCallResult> {
    const requestId = context.requestId ?? 'unknown';
    const fail = (message: string, result?: unknown): ToolCallResult => ({
      requestId,
      tool: 'script.manage',
      status: 'error',
      error: message,
      ...(result !== undefined ? { result } : {}),
    });
    const action = (args as { action?: unknown } | undefined)?.action;
    this.deps.logger.info(
      { requestId, runId: context.runId, personaId: context.personaId, action },
      'script.manage: executing',
    );
    if (typeof action !== 'string' || !ACTIONS.has(action)) {
      return fail(
        'script.manage: invalid action. Must be one of: guide, tools, save, test, request_approval, list, show, search, pin, unpin',
      );
    }

    if (context.builtinProfile === 'script-writer' && !SCRIPT_WRITER_ACTIONS.has(action)) {
      return fail(`the script-writer cannot use ${action}`);
    }

    if (action === 'guide') {
      const guide = this.deps.getGuide();
      if (guide === undefined) return fail('the script guide is not available');
      return { requestId, tool: 'script.manage', status: 'success', result: guide };
    }

    const service = this.deps.getService();
    if (service === null) return fail('scripts are off');

    try {
      const outcome = await this.dispatch(service, args, context);
      if (outcome.error !== undefined) {
        return fail(outcome.error.message, {
          scriptCode: outcome.error.scriptCode,
          message: outcome.error.message,
        });
      }
      return {
        requestId,
        tool: 'script.manage',
        status: 'success',
        result: action === 'tools' ? fitTools(outcome.value) : cutResult(outcome.value),
      };
    } catch (cause) {
      if (cause instanceof ArgumentError) return fail(cause.message);
      this.deps.logger.error({ requestId, action }, 'script.manage: unexpected failure');
      return fail('script.manage failed');
    }
  }

  private async dispatch(
    service: ScriptService,
    args: ScriptManageArgs,
    context: ToolExecutionContext,
  ): Promise<{ value: unknown; error?: undefined } | { error: ScriptError }> {
    const { personaId, threadId } = context;
    switch (args.action) {
      case 'tools': {
        const name =
          args.name === undefined ? undefined : boundedString(args.name, 'name is required');
        const names = parseToolNames(args.names);
        const query = parseToolQuery(args.query);
        const r = await service.listTools({
          personaId,
          threadId,
          ...(name !== undefined ? { name } : {}),
          ...(names !== undefined ? { names } : {}),
          ...(query !== undefined ? { query } : {}),
        });
        return r.isErr() ? { error: r.error } : { value: r.value };
      }
      case 'save': {
        const files = parseFiles(args.files);
        const r = service.save({ personaId, threadId, files });
        if (r.isErr()) return { error: r.error };
        const v = r.value;
        return {
          value: {
            versionId: v.versionId,
            name: v.manifest.name,
            version: v.version,
            state: v.state,
          },
        };
      }
      case 'test': {
        const versionId = boundedString(args.versionId, 'versionId is required');
        const r = await service.test({ personaId, versionId });
        if (r.isErr()) return { error: r.error };
        const { unit, dryRun, state } = r.value;
        return {
          value: {
            state,
            unit,
            ...(dryRun === undefined
              ? {}
              : {
                  dryRun: {
                    ok: dryRun.report.ok,
                    ...(dryRun.report.errorCode !== undefined
                      ? { errorCode: dryRun.report.errorCode }
                      : {}),
                    calls: dryRun.report.calls.map((call) => ({
                      name: call.name,
                      toolClass: call.toolClass,
                      outcome: call.outcome,
                      // Only the input of a skipped write: the approver sees what it would do.
                      ...(call.outcome === 'skipped-dry-run' ? { input: call.input } : {}),
                      // The form of a read result, without its values.
                      ...(call.resultShape !== undefined ? { resultShape: call.resultShape } : {}),
                    })),
                  },
                }),
          },
        };
      }
      case 'request_approval': {
        const versionId = boundedString(args.versionId, 'versionId is required');
        const r = await service.requestApproval({ personaId, versionId });
        return r.isErr() ? { error: r.error } : { value: { status: r.value } };
      }
      case 'list': {
        const r = service.list(personaId);
        return r.isErr() ? { error: r.error } : { value: r.value };
      }
      case 'show': {
        const scriptName = boundedString(args.name, 'name is required');
        if (
          args.version !== undefined &&
          (typeof args.version !== 'number' || !Number.isInteger(args.version) || args.version < 1)
        ) {
          throw new ArgumentError('version must be a positive integer');
        }
        const r = service.show({
          personaId,
          scriptName,
          ...(args.version !== undefined ? { version: args.version } : {}),
        });
        return r.isErr() ? { error: r.error } : { value: r.value };
      }
      case 'search': {
        if (args.query !== undefined && typeof args.query !== 'string') {
          throw new ArgumentError('query must be a string');
        }
        const query = args.query?.slice(0, 200);
        const r = service.search(personaId, query);
        return r.isErr() ? { error: r.error } : { value: r.value };
      }
      case 'pin':
      case 'unpin': {
        const scriptName = boundedString(args.name, 'name is required');
        const r = service.setPinned(personaId, scriptName, args.action === 'pin');
        return r.isErr() ? { error: r.error } : { value: r.value };
      }
      default:
        throw new ArgumentError('script.manage: invalid action');
    }
  }
}

const TOOLS_NOTE = 'Not every tool fit. Call tools again with names or query for the omitted ones.';

/**
 * A tool list that does not fit is never cut inside an entry: whole entries
 * are kept in order and the names of the rest are listed as `omitted`, so the
 * agent can ask for them instead of guessing their fields.
 */
function fitTools(value: unknown): unknown {
  if (!Array.isArray(value)) return cutResult(value);
  if (JSON.stringify(value).length <= MAX_RESULT_CHARS) return value;
  const entries = value as { name?: unknown }[];
  const kept: unknown[] = [];
  for (let i = 0; i < entries.length; i++) {
    const shaped = {
      tools: [...kept, entries[i]],
      omitted: entries.slice(i + 1).map((t) => t.name),
      note: TOOLS_NOTE,
    };
    if (JSON.stringify(shaped).length > MAX_RESULT_CHARS) break;
    kept.push(entries[i]);
  }
  // A first entry that alone does not fit would be omitted on every call:
  // cut it as text instead, and still name the rest.
  if (kept.length === 0) {
    if (entries.length === 1) return cutResult(value);
    const omitted = entries.slice(1).map((t) => t.name);
    const room = MAX_RESULT_CHARS - JSON.stringify({ tools: [''], omitted, note: TOOLS_NOTE }).length;
    const first = JSON.stringify(entries[0]);
    return cutResult({
      // Escaping in the outer JSON can double a character: keep half the room.
      tools: [first.slice(0, Math.max(0, Math.floor(room / 2) - CUT_MARKER.length)) + CUT_MARKER],
      omitted,
      note: TOOLS_NOTE,
    });
  }
  return cutResult({
    tools: kept,
    omitted: entries.slice(kept.length).map((t) => t.name),
    note: TOOLS_NOTE,
  });
}

/** Returns the value as is when its JSON fits, else a cut text ending in `[cut]`. */
function cutResult(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined || text.length <= MAX_RESULT_CHARS) return value;
  return text.slice(0, MAX_RESULT_CHARS) + CUT_MARKER;
}
