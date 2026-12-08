/**
 * HostToolsBridge — Unix domain socket server for dispatching tool calls.
 *
 * Runs inside the daemon process and receives tool call requests from the
 * host-tools MCP server over a Unix domain socket. Dispatches to the
 * appropriate handler classes and returns the result.
 */

import { unlinkSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import net from 'node:net';
import type Database from 'better-sqlite3';
import type { DaemonContext } from '../daemon/daemon-context.js';
import type { ToolCallResult } from './tool-types.js';
import type { ToolExecutionContext } from './host-tools/channel-send.js';
import { ScheduleManageHandler, type ScheduleManageArgs } from './host-tools/schedule-manage.js';
import { ChannelSendHandler, type ChannelSendArgs } from './host-tools/channel-send.js';
import { ChannelListHandler } from './host-tools/channel-list.js';
import { ChannelReactHandler } from './host-tools/channel-react.js';
import {
  ChannelBroadcastHandler,
  type ChannelBroadcastArgs,
} from './host-tools/channel-broadcast.js';
import { PersonaSendHandler, type PersonaSendArgs } from './host-tools/persona-send.js';
import {
  PersonaTaskStatusHandler,
  type PersonaTaskStatusArgs,
} from './host-tools/persona-task-status.js';
import {
  PersonaTaskCancelHandler,
  type PersonaTaskCancelArgs,
} from './host-tools/persona-task-cancel.js';
import { PersonaListHandler } from './host-tools/persona-list.js';
import { HttpProxyHandler, type HttpProxyArgs } from './host-tools/http-proxy.js';
import { DbQueryHandler, type DbQueryArgs } from './host-tools/db-query.js';
import { MemoryAccessHandler, type MemoryAccessArgs } from './host-tools/memory-access.js';
import { SubAgentInvokeHandler, type SubAgentInvokeArgs } from './host-tools/subagent-invoke.js';
import { BackgroundAgentHandler, type BackgroundAgentArgs } from './host-tools/background-agent.js';
import {
  ImageLookupHandler,
  type ImageLookupAccess,
  type ImageLookupFindings,
} from './host-tools/image-lookup.js';
import { ExecutionEnvHandler, type ExecutionEnvArgs } from './host-tools/execution-env.js';
import { ScriptManageHandler, type ScriptManageArgs } from './host-tools/script-manage.js';
import { ScriptRunHandler, type ScriptRunArgs } from './host-tools/script-run.js';
import type { ScriptService } from '../scripts/service.js';
import type {
  BuiltinProfile,
  BuiltinProfileName,
} from '../subagents/background/builtin-profiles.js';
import { filterVoiceMcpTools, isToolAllowed, MCP_TO_INTERNAL } from './tool-filter.js';
import type { OutboundAttachmentPolicy } from '../attachments/outbound-attachment-resolver.js';
import { OutboundAttachmentsConfigSchema } from '../core/config/config-schema.js';
import type { TalondConfig } from '../core/config/config-types.js';
import { createDatabase } from '../core/database/connection.js';
import type { ResolvedCapabilities } from '../personas/persona-types.js';
import { formatMissingTalonSkillError } from '../skills/skill-runtime-text.js';
import { getHostToolRequestTimeoutMs } from './tool-timeouts.js';
import { bridgeSecretsMatch } from './host-tools-bridge-auth.js';
import {
  createVoiceSafeLogger,
  createVoiceDispatchLogger,
  isVoiceObservationContext,
  observeVoiceSafely,
  type VoiceObservationContext,
  type VoicePrivacyClassification,
} from '../observability/langfuse/voice-observation.js';
import type { ObservationHandle } from '../observability/langfuse/observability-types.js';
import { ensureOwnerOnlyDirSync, ensureOwnerOnlyFile } from '../core/fs/private-paths.js';

/** NDJSON request shape from MCP server. */
interface BridgeRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  bridgeSecret?: string;
  context: ToolExecutionContext;
}

/** NDJSON response shape to MCP server. */
interface BridgeResponse {
  id: string;
  result?: ToolCallResult;
  error?: string;
}

/** Tool name mapping from MCP (underscores) to handler (dots). Derived from HOST_TOOL_REGISTRY. */
const TOOL_NAME_MAP = Object.fromEntries(MCP_TO_INTERNAL);

interface RegisteredBridgeAuth {
  bridgeSecret: string;
  threadId: string;
  personaId: string;
  /** Server-resolved origin conversation of a schedule run. */
  originThreadId?: string;
  /** Whether the run executes a schedule. */
  scheduleRun?: boolean;
  /** The built-in background profile of the run, if any. */
  builtinProfile?: BuiltinProfileName;
  /** Epoch ms when the run's query times out. */
  runDeadline?: number;
  /** Whether the run's MCP client waits as long as the longest host tool call. */
  toolWaitSupported?: boolean;
  deniedToolNames: ReadonlySet<string>;
  voiceObservation?: VoiceObservationContext;
  trustedTraceparent?: string;
}

/**
 * Runtime services `image.lookup` needs, injected by the final daemon wiring
 * (TASK-019). Persona repository and loader come from the daemon context; only
 * the thread-scoped Image and Finding reads are injected here.
 */
export interface ImageLookupServices {
  images: ImageLookupAccess;
  findings: ImageLookupFindings;
}

/** Result of {@link HostToolsBridge.executeInProcess}. */
export interface InProcessToolResult extends ToolCallResult {
  /** True when the capability check refused the call. */
  denied?: true;
}

class HostToolTimeoutError extends Error {
  constructor() {
    super('Request timeout');
  }
}

/** True when a `requireApproval` label of the persona grants the tool. */
function isGrantedByApprovalLabel(toolName: string, capabilities: ResolvedCapabilities): boolean {
  return isToolAllowed(toolName, { allow: [], requireApproval: capabilities.requireApproval });
}

/**
 * The outbound attachment policy for channel.send: the configured roots and
 * limits, with Talon's own data directory and config file always denied.
 * Fixed for the process lifetime, like the `images` config.
 */
function buildOutboundAttachmentPolicy(ctx: DaemonContext): OutboundAttachmentPolicy {
  // Defaults when the section is absent (hand-built configs in tests and tools).
  const outbound =
    (ctx.config.attachments as TalondConfig['attachments'] | undefined)?.outbound ??
    OutboundAttachmentsConfigSchema.parse({});
  return {
    allowedRoots: outbound.allowedRoots,
    deniedPaths: [
      ...outbound.deniedPaths,
      resolve(ctx.dataDir),
      resolve(ctx.config.storage.path),
      ...(ctx.configPath ? [resolve(ctx.configPath)] : []),
    ],
    maxBytes: outbound.maxBytes,
    maxPerMessage: outbound.maxPerMessage,
    allowedMimeTypes: outbound.allowedMimeTypes,
  };
}

export class HostToolsBridge {
  private server: net.Server | null = null;
  private readonly socketPath: string;
  private readonlyDb: Database.Database | null = null;
  private readonly bridgeAuthByRunId = new Map<string, RegisteredBridgeAuth>();
  /** Aborts in-flight tool calls of a stopped run; keyed by run ID. */
  private readonly runAborts = new Map<string, AbortController>();
  /** Aborted when a run ends in any way (`unregisterRunAuthentication`). */
  private readonly runDetaches = new Map<string, AbortController>();
  private readonly dispatchLogger: ReturnType<typeof createVoiceDispatchLogger>;
  private scheduleHandler: ScheduleManageHandler;
  private channelHandler: ChannelSendHandler;
  private channelListHandler: ChannelListHandler;
  private channelReactHandler: ChannelReactHandler;
  private channelBroadcastHandler: ChannelBroadcastHandler;
  private personaSendHandler: PersonaSendHandler | null = null;
  private personaTaskStatusHandler: PersonaTaskStatusHandler | null = null;
  private personaTaskCancelHandler: PersonaTaskCancelHandler | null = null;
  private personaListHandler: PersonaListHandler;
  private httpHandler: HttpProxyHandler;
  private dbHandler: DbQueryHandler;
  private memoryHandler: MemoryAccessHandler;
  private subagentHandler: SubAgentInvokeHandler | null = null;
  private backgroundAgentHandler: BackgroundAgentHandler | null = null;
  private executionEnvHandler: ExecutionEnvHandler | null = null;
  private imageLookupHandler: ImageLookupHandler | null = null;
  private scriptService: ScriptService | null = null;
  private scriptGuide: string | undefined;
  private scriptManageHandler: ScriptManageHandler;
  private scriptRunHandler: ScriptRunHandler;

  constructor(
    private readonly ctx: DaemonContext,
    imageLookupServices?: ImageLookupServices,
    builtinProfiles: ReadonlyMap<BuiltinProfileName, BuiltinProfile> = new Map(),
  ) {
    this.socketPath = resolve(join(ctx.dataDir, 'host-tools.sock'));
    this.dispatchLogger = createVoiceDispatchLogger(ctx.logger);
    const handlerLogger = this.dispatchLogger.logger;

    this.scheduleHandler = new ScheduleManageHandler({
      scheduleRepository: ctx.repos.schedule,
      threadRepository: ctx.repos.thread,
      channelRepository: ctx.repos.channel,
      personaRepository: ctx.repos.persona,
      getService: () => this.scriptService,
      resolveCapabilities: (personaId) => this.resolvePersonaCapabilities(personaId),
      logger: handlerLogger,
    });

    this.scriptManageHandler = new ScriptManageHandler({
      getService: () => this.scriptService,
      getGuide: () => this.scriptGuide,
      logger: handlerLogger,
    });

    this.scriptRunHandler = new ScriptRunHandler({
      getService: () => this.scriptService,
      resolveCapabilities: (personaId) => this.resolvePersonaCapabilities(personaId),
      logger: handlerLogger,
    });

    this.channelHandler = new ChannelSendHandler({
      channelRegistry: ctx.channelRegistry,
      threadRepository: ctx.repos.thread,
      channelRepository: ctx.repos.channel,
      messageRepository: ctx.repos.message,
      bindingRepository: ctx.repos.binding,
      ...(ctx.repos.messageRef ? { messageRefRepository: ctx.repos.messageRef } : {}),
      resolveCapabilities: (personaId): ResolvedCapabilities =>
        this.resolvePersonaCapabilities(personaId),
      attachmentPolicy: buildOutboundAttachmentPolicy(ctx),
      ...(((ctx.config.attachments as TalondConfig['attachments'] | undefined)?.outbound
        .threadArtifacts ?? true)
        ? {
            threadArtifactsDir: (threadId: string): string =>
              ctx.threadWorkspace.getArtifactsDir(threadId),
          }
        : {}),
      logger: handlerLogger,
    });

    this.channelReactHandler = new ChannelReactHandler({
      channelRegistry: ctx.channelRegistry,
      threadRepository: ctx.repos.thread,
      channelRepository: ctx.repos.channel,
      ...(ctx.repos.messageRef ? { messageRefRepository: ctx.repos.messageRef } : {}),
      logger: handlerLogger,
    });

    this.channelListHandler = new ChannelListHandler({
      bindingRepository: ctx.repos.binding,
      channelRepository: ctx.repos.channel,
      threadRepository: ctx.repos.thread,
      logger: handlerLogger,
    });

    this.channelBroadcastHandler = new ChannelBroadcastHandler({
      channelRegistry: ctx.channelRegistry,
      bindingRepository: ctx.repos.binding,
      channelRepository: ctx.repos.channel,
      threadRepository: ctx.repos.thread,
      messageRepository: ctx.repos.message,
      logger: handlerLogger,
    });

    if (ctx.a2aTaskMapper) {
      // Long A2A waits release the caller's queue slot, but only for runs that
      // actually hold one. Background-agent runs (backgroundTaskId set) are not
      // queue-dispatched, so they must not free a slot.
      const waitScope = <T>(fn: () => Promise<T>, context: ToolExecutionContext): Promise<T> =>
        context.backgroundTaskId ? fn() : ctx.queueManager.runWithSlotReleased(fn, context.runId);
      this.personaSendHandler = new PersonaSendHandler({
        taskMapper: ctx.a2aTaskMapper,
        taskRepo: ctx.repos.a2aTask,
        personaRepo: ctx.repos.persona,
        runRepo: ctx.repos.run,
        threadRepo: ctx.repos.thread,
        logger: handlerLogger,
        resolveCapabilities: (personaId) => this.resolvePersonaCapabilities(personaId),
        waitScope,
      });
      this.personaTaskCancelHandler = new PersonaTaskCancelHandler({
        taskMapper: ctx.a2aTaskMapper,
        personaRepo: ctx.repos.persona,
        logger: handlerLogger,
      });
      this.personaTaskStatusHandler = new PersonaTaskStatusHandler({
        taskMapper: ctx.a2aTaskMapper,
        logger: handlerLogger,
        waitScope,
      });
    }

    this.personaListHandler = new PersonaListHandler({
      personaLoader: ctx.personaLoader,
      logger: handlerLogger,
      resolveCapabilities: (personaId) => this.resolvePersonaCapabilities(personaId),
    });

    this.httpHandler = new HttpProxyHandler({
      logger: handlerLogger,
      allowedDomains: [],
    });

    // Open a separate read-only database connection for db.query.
    // This is a defense-in-depth measure — even if the SQL validation
    // layers are bypassed, the connection itself cannot write.
    const roResult = createDatabase(ctx.config.storage.path, { readonly: true });
    if (roResult.isOk()) {
      this.readonlyDb = roResult.value;
      ctx.logger.info('host-tools-bridge: opened read-only DB connection for db.query');
    } else {
      ctx.logger.error(
        { err: roResult.error },
        'host-tools-bridge: failed to open read-only DB connection, falling back to main connection',
      );
    }

    this.dbHandler = new DbQueryHandler({
      db: this.readonlyDb ?? ctx.db,
      logger: handlerLogger,
    });

    this.memoryHandler = new MemoryAccessHandler({
      memoryRepository: ctx.repos.memory,
      logger: handlerLogger,
    });

    if (ctx.subAgentRunner) {
      this.subagentHandler = new SubAgentInvokeHandler({
        runner: ctx.subAgentRunner,
        personaLoader: ctx.personaLoader,
        personaRepository: ctx.repos.persona,
        logger: handlerLogger,
      });
    }

    if (ctx.backgroundAgentManager) {
      this.backgroundAgentHandler = new BackgroundAgentHandler({
        backgroundAgentManager: ctx.backgroundAgentManager,
        backgroundProviderRegistry: ctx.backgroundProviderRegistry,
        personaRepository: ctx.repos.persona,
        personaLoader: ctx.personaLoader,
        threadRepository: ctx.repos.thread,
        channelRepository: ctx.repos.channel,
        skillResolver: ctx.skillResolver,
        contextAssembler: ctx.contextAssembler,
        loadedSkills: ctx.loadedSkills,
        toolInstructions: ctx.toolInstructions,
        builtinProfiles,
        getScriptService: (): ScriptService | null => this.scriptService,
        a2aTaskRepository: ctx.repos.a2aTask,
        logger: handlerLogger,
      });
    }

    if (ctx.executionEnvManager) {
      this.executionEnvHandler = new ExecutionEnvHandler({
        executionEnvManager: ctx.executionEnvManager,
        logger: handlerLogger,
      });
    }

    // image.lookup is read-only and model-free, but it still needs real
    // thread-scoped Image/Finding reads. Until the final wiring (TASK-019)
    // supplies them the handler stays null and dispatch fails explicitly
    // rather than fabricating an empty result.
    if (imageLookupServices) {
      this.imageLookupHandler = new ImageLookupHandler({
        images: imageLookupServices.images,
        findings: imageLookupServices.findings,
        personaRepository: ctx.repos.persona,
        personaLoader: ctx.personaLoader,
        logger: ctx.logger,
      });
    }
  }

  get path(): string {
    return this.socketPath;
  }

  registerRunAuthentication(input: {
    runId: string;
    threadId: string;
    personaId: string;
    bridgeSecret: string;
    /** Trusted server-side deny list for runs without an approval channel. */
    deniedToolNames?: readonly string[];
    /** Trusted server-owned context for voice trace redaction/correlation. */
    voiceObservation?: VoiceObservationContext;
    /** Trusted parent span created by the server for this run. */
    traceparent?: string;
    /**
     * Origin conversation thread of a schedule run, resolved server-side
     * (`resolveScheduleOriginThread`). Exposed to tools as
     * `ToolExecutionContext.originThreadId`.
     */
    originThreadId?: string;
    /** True for a schedule run; exposed as `ToolExecutionContext.scheduleRun`. */
    scheduleRun?: boolean;
    /** Built-in background profile of the run; exposed as `ToolExecutionContext.builtinProfile`. */
    builtinProfile?: BuiltinProfileName;
    /** Epoch ms when the run's query times out; exposed as `ToolExecutionContext.runDeadline`. */
    runDeadline?: number;
    /** True when the run's MCP client honours the long host tool timeout. */
    toolWaitSupported?: boolean;
  }): void {
    this.runAborts.set(input.runId, new AbortController());
    this.runDetaches.set(input.runId, new AbortController());
    this.bridgeAuthByRunId.set(input.runId, {
      bridgeSecret: input.bridgeSecret,
      threadId: input.threadId,
      personaId: input.personaId,
      ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
      ...(input.scheduleRun ? { scheduleRun: true } : {}),
      ...(input.builtinProfile ? { builtinProfile: input.builtinProfile } : {}),
      ...(input.runDeadline !== undefined ? { runDeadline: input.runDeadline } : {}),
      ...(input.toolWaitSupported ? { toolWaitSupported: true } : {}),
      deniedToolNames: new Set(
        (input.deniedToolNames ?? []).map((toolName) => TOOL_NAME_MAP[toolName] ?? toolName),
      ),
      ...(input.voiceObservation ? { voiceObservation: input.voiceObservation } : {}),
      ...(input.traceparent ? { trustedTraceparent: input.traceparent } : {}),
    });
  }

  /**
   * Sets the script service that `script_manage` uses. The service is built after
   * the bridge, and only with `scripts.enabled`. Null means scripts are off.
   */
  setScriptService(service: ScriptService | null): void {
    this.scriptService = service;
  }

  /**
   * Writes a schedule change that the user approved in the chat. The script
   * service calls it through the wiring; it writes like the direct path of `schedule_manage`.
   */
  applyScriptScheduleChange(
    input: Parameters<ScheduleManageHandler['applyScriptChange']>[0],
  ): ReturnType<ScheduleManageHandler['applyScriptChange']> {
    return this.scheduleHandler.applyScriptChange(input);
  }

  /** Sets the text of the script authoring guide. Undefined: the guide is not available. */
  setScriptGuide(text: string | undefined): void {
    this.scriptGuide = text;
  }

  /** Bind a provider observation parent after the generation span is created. */
  setRunAuthenticationTraceparent(runId: string, traceparent: string | null): void {
    const registered = this.bridgeAuthByRunId.get(runId);
    if (!registered) return;
    if (traceparent) {
      registered.trustedTraceparent = traceparent;
    } else {
      delete registered.trustedTraceparent;
    }
  }

  /**
   * Ends a run's registration. Fires the run's detach signal, so a tool that
   * still waits for work (a waited background task) lets that work go on
   * without the run. The abort signal stays as is: only `abortRun` stops work.
   */
  unregisterRunAuthentication(runId: string): void {
    this.bridgeAuthByRunId.delete(runId);
    this.runAborts.delete(runId);
    this.runDetaches.get(runId)?.abort();
    this.runDetaches.delete(runId);
  }

  /**
   * Rejects every in-flight tool call of a stopped run with "Run stopped".
   * Calls that arrive later are refused by authentication once the runner
   * unregisters the run. The tool's own work is not interrupted; only the
   * agent stops waiting for it.
   */
  abortRun(runId: string): void {
    this.runAborts.get(runId)?.abort();
  }

  /** Starts listening on the Unix socket. Removes stale socket file if present. */
  start(): void {
    this.ctx.logger.info({ socketPath: this.socketPath }, 'host-tools-bridge: starting');
    try {
      ensureOwnerOnlyDirSync(dirname(this.socketPath));
    } catch (err) {
      this.ctx.logger.warn(
        { err, socketPath: this.socketPath },
        'host-tools-bridge: failed to enforce owner-only socket directory permissions',
      );
    }

    // Remove stale socket file from previous run.
    if (existsSync(this.socketPath)) {
      unlinkSync(this.socketPath);
    }

    this.server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    this.server.listen(this.socketPath, () => {
      void ensureOwnerOnlyFile(this.socketPath).catch((err) => {
        this.ctx.logger.warn(
          { err, socketPath: this.socketPath },
          'host-tools-bridge: failed to enforce owner-only socket permissions',
        );
      });
      this.ctx.logger.info({ socketPath: this.socketPath }, 'host-tools-bridge: listening');
    });

    this.server.on('error', (err) => {
      this.ctx.logger.error({ err }, 'host-tools-bridge: server error');
    });
  }

  /** Stops the server, closes the read-only DB connection, and cleans up the socket file. */
  stop(): void {
    if (this.server) {
      this.server.close(() => {
        this.ctx.logger.info('host-tools-bridge: stopped');
      });
      this.server = null;
    }

    // Close the read-only DB connection if we opened one.
    if (this.readonlyDb) {
      try {
        this.readonlyDb.close();
      } catch {
        // Ignore close errors during shutdown
      }
    }

    try {
      if (existsSync(this.socketPath)) {
        unlinkSync(this.socketPath);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private handleConnection(socket: net.Socket): void {
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString();

      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);

        if (line.trim() === '') {
          continue;
        }

        void this.handleRequest(line, socket);
      }
    });

    socket.on('error', (err) => {
      this.ctx.logger.error({ err }, 'host-tools-bridge: socket error');
    });
  }

  private async handleRequest(line: string, socket: net.Socket): Promise<void> {
    let request: BridgeRequest;

    try {
      request = JSON.parse(line) as BridgeRequest;
    } catch {
      const errorResponse: BridgeResponse = {
        id: 'unknown',
        error: 'Invalid JSON',
      };
      this.sendResponse(socket, errorResponse);
      return;
    }

    const { id, tool, args, context } = request;

    if (!id || !tool || !args || !context) {
      const errorResponse: BridgeResponse = {
        id: id || 'unknown',
        error: 'Missing required fields: id, tool, args, context',
      };
      this.sendResponse(socket, errorResponse);
      return;
    }

    const authError = this.validateRequestAuthentication(request);
    if (authError !== null) {
      this.sendResponse(socket, { id, error: authError });
      return;
    }

    const authenticatedContext = this.getAuthenticatedContext(context);

    const normalizedTool = TOOL_NAME_MAP[tool] || tool;
    const loggedToolName = authenticatedContext.voiceObservation ? 'voice-tool' : normalizedTool;
    const dispatchPrivacy = this.getDispatchPrivacy(authenticatedContext);

    try {
      if (normalizedTool === 'skill.load') {
        const result = await this.dispatchLogger.run(dispatchPrivacy, () =>
          this.dispatch(normalizedTool, args, authenticatedContext),
        );
        this.sendResponse(socket, { id, result });
        return;
      }

      const observationInput = {
        type: 'tool' as const,
        name: normalizedTool,
        input: args,
        metadata: {
          runId: context.runId,
          threadId: context.threadId,
          personaId: context.personaId,
          requestId: context.requestId ?? null,
        },
      };
      const dispatchTool = async (toolObservation: ObservationHandle): Promise<ToolCallResult> => {
        const guarded = await this.guardedDispatch({
          normalizedTool,
          args,
          context,
          authenticatedContext,
          dispatchPrivacy,
          loggedToolName,
          toolObservation,
          registeredDeniedToolNames: this.bridgeAuthByRunId.get(context.runId)?.deniedToolNames,
          refuseApprovalGated: false,
          requestLogId: id,
        });
        return guarded.result;
      };
      const result = authenticatedContext.voiceObservation
        ? await observeVoiceSafely({
            service: this.ctx.observability,
            traceparent: authenticatedContext.traceparent,
            input: observationInput,
            context: authenticatedContext.voiceObservation,
            callback: dispatchTool,
          })
        : await this.ctx.observability.observeWithTraceparent(
            authenticatedContext.traceparent,
            observationInput,
            dispatchTool,
          );
      this.sendResponse(socket, { id, result });
    } catch (err) {
      this.sendResponse(socket, {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The capability check and the time limit that every host-tool call passes,
   * whether it arrives over the socket or in process. Authentication happens
   * before this method. A refused call returns `denied: true` so callers do
   * not have to read the error text. A timeout throws.
   */
  private async guardedDispatch(opts: {
    normalizedTool: string;
    args: Record<string, unknown>;
    context: ToolExecutionContext;
    authenticatedContext: ToolExecutionContext;
    dispatchPrivacy: VoicePrivacyClassification;
    loggedToolName: string;
    toolObservation: ObservationHandle;
    registeredDeniedToolNames: ReadonlySet<string> | undefined;
    /** In-process callers have no human to approve at call time. */
    refuseApprovalGated: boolean;
    requestLogId: string;
  }): Promise<{ result: ToolCallResult; denied: boolean }> {
    const { normalizedTool, args, context, authenticatedContext, loggedToolName, toolObservation } =
      opts;
    const requestLogger = this.dispatchLogger.logger;
    return await this.dispatchLogger.run(opts.dispatchPrivacy, async () => {
      const resolvedCaps = this.resolvePersonaCapabilities(
        authenticatedContext.personaId,
        authenticatedContext.voiceObservation,
      );
      const deniedToolNames = new Set(opts.registeredDeniedToolNames);
      if (isVoiceObservationContext(authenticatedContext.voiceObservation)) {
        for (const deniedTool of filterVoiceMcpTools(resolvedCaps).deniedMcpTools) {
          deniedToolNames.add(TOOL_NAME_MAP[deniedTool] ?? deniedTool);
        }
      }
      if (deniedToolNames.has(normalizedTool)) {
        const toolResult: ToolCallResult = {
          requestId: context.requestId ?? 'unknown',
          tool: normalizedTool,
          status: 'error',
          error: `Tool "${normalizedTool}" requires approval and is unavailable for voice execution`,
        };
        toolObservation.update({
          output: toolResult,
          level: 'ERROR',
          statusMessage: toolResult.error,
        });
        requestLogger.warn(
          { runId: context.runId, tool: loggedToolName },
          'host-tools-bridge: rejected approval-gated voice tool call',
        );
        return { result: toolResult, denied: true };
      }

      // Defense-in-depth: enforce persona capabilities at the bridge level.
      // Even if the MCP server somehow exposes a disallowed tool, the bridge
      // will reject it here. Uses fail-closed semantics — if the persona
      // cannot be resolved, no tools are allowed.
      if (!isToolAllowed(normalizedTool, resolvedCaps)) {
        const toolResult: ToolCallResult = {
          requestId: context.requestId ?? 'unknown',
          tool: normalizedTool,
          status: 'error',
          error: `Tool "${normalizedTool}" is not allowed for persona "${context.personaId}"`,
        };
        toolObservation.update({
          output: toolResult,
          level: 'ERROR',
          statusMessage: toolResult.error,
        });
        requestLogger.warn(
          { personaId: context.personaId, tool: loggedToolName },
          'host-tools-bridge: rejected disallowed tool call',
        );
        return { result: toolResult, denied: true };
      }

      if (opts.refuseApprovalGated && isGrantedByApprovalLabel(normalizedTool, resolvedCaps)) {
        const toolResult: ToolCallResult = {
          requestId: context.requestId ?? 'unknown',
          tool: normalizedTool,
          status: 'error',
          error: `Tool "${normalizedTool}" requires approval and is unavailable without a human in the loop`,
        };
        toolObservation.update({
          output: toolResult,
          level: 'ERROR',
          statusMessage: toolResult.error,
        });
        requestLogger.warn(
          { personaId: context.personaId, tool: loggedToolName },
          'host-tools-bridge: rejected approval-gated in-process tool call',
        );
        return { result: toolResult, denied: true };
      }

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const requestTimeoutMs = getHostToolRequestTimeoutMs(normalizedTool, args);
      // A stopped run (`/stop`, `talonctl run cancel`) ends its in-flight
      // tool calls too, whichever path dispatched them.
      const runAbortSignal = this.runAborts.get(context.runId)?.signal;
      let removeAbortListener: (() => void) | undefined;

      try {
        const toolResult = await Promise.race([
          this.dispatch(normalizedTool, args, authenticatedContext),
          new Promise<never>((_, reject) => {
            if (!runAbortSignal) return;
            const onAbort = (): void => reject(new Error('Run stopped'));
            if (runAbortSignal.aborted) {
              onAbort();
              return;
            }
            runAbortSignal.addEventListener('abort', onAbort, { once: true });
            removeAbortListener = (): void => runAbortSignal.removeEventListener('abort', onAbort);
          }),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
              requestLogger.warn(
                { id: opts.requestLogId, tool: loggedToolName },
                'host-tools-bridge: request timed out',
              );
              reject(new HostToolTimeoutError());
            }, requestTimeoutMs);
          }),
        ]);

        toolObservation.update({
          output: toolResult,
          level: toolResult.status === 'error' ? 'ERROR' : undefined,
          statusMessage: toolResult.status === 'error' ? toolResult.error : undefined,
        });

        return { result: toolResult, denied: false };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toolObservation.update({
          level: 'ERROR',
          statusMessage: message,
        });
        throw error;
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        removeAbortListener?.();
      }
    });
  }

  /**
   * Runs a host tool for a caller in this process (the script runtime). There
   * is no socket and no bridge secret, so only the authentication is skipped:
   * the persona capability check and the time limit are the ones the socket
   * path applies. A tool that the persona holds only under `requireApproval`
   * is refused. Never throws. `denied` is set when the capability check
   * refused the call.
   */
  async executeInProcess(
    tool: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<InProcessToolResult> {
    const requestId = context.requestId ?? 'unknown';
    const normalizedTool = TOOL_NAME_MAP[tool] || tool;
    try {
      const observationInput = {
        type: 'tool' as const,
        name: normalizedTool,
        input: args,
        metadata: {
          runId: context.runId,
          threadId: context.threadId,
          personaId: context.personaId,
          requestId: context.requestId ?? null,
        },
      };
      let denied = false;
      const result = await this.ctx.observability.observe(
        observationInput,
        async (toolObservation: ObservationHandle): Promise<ToolCallResult> => {
          const guarded = await this.guardedDispatch({
            normalizedTool,
            args,
            context,
            authenticatedContext: context,
            dispatchPrivacy: this.getDispatchPrivacy(context),
            loggedToolName: normalizedTool,
            toolObservation,
            registeredDeniedToolNames: undefined,
            refuseApprovalGated: true,
            requestLogId: requestId,
          });
          denied = guarded.denied;
          return guarded.result;
        },
      );
      return denied ? { ...result, denied: true } : result;
    } catch (error) {
      if (error instanceof HostToolTimeoutError) {
        return { requestId, tool: normalizedTool, status: 'timeout', error: error.message };
      }
      return {
        requestId,
        tool: normalizedTool,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private sendResponse(socket: net.Socket, response: BridgeResponse): void {
    socket.write(JSON.stringify(response) + '\n');
  }

  private validateRequestAuthentication(request: BridgeRequest): string | null {
    const { bridgeSecret, context } = request;
    if (typeof bridgeSecret !== 'string' || bridgeSecret.length === 0) {
      return 'Missing bridge secret';
    }

    const registered = this.bridgeAuthByRunId.get(context.runId);
    if (!registered || !bridgeSecretsMatch(registered.bridgeSecret, bridgeSecret)) {
      if (registered?.voiceObservation) {
        createVoiceSafeLogger(this.ctx.logger).warn(
          { voice: true, errorCategory: 'policy' },
          'host-tools-bridge: rejected voice request with invalid bridge secret',
        );
      } else {
        this.ctx.logger.warn(
          registered
            ? {
                runId: context.runId,
                threadId: registered.threadId,
                personaId: registered.personaId,
              }
            : { errorCategory: 'policy' },
          'host-tools-bridge: rejected request with invalid bridge secret',
        );
      }
      return 'Invalid bridge secret';
    }

    if (registered.threadId !== context.threadId) {
      return `Bridge thread mismatch for run "${context.runId}"`;
    }
    if (registered.personaId !== context.personaId) {
      return `Bridge persona mismatch for run "${context.runId}"`;
    }

    const suppliedContext = context as unknown as Record<string, unknown>;
    if (
      Object.prototype.hasOwnProperty.call(suppliedContext, 'originThreadId') ||
      Object.prototype.hasOwnProperty.call(suppliedContext, 'scheduleRun') ||
      Object.prototype.hasOwnProperty.call(suppliedContext, 'builtinProfile') ||
      Object.prototype.hasOwnProperty.call(suppliedContext, 'abortSignal') ||
      Object.prototype.hasOwnProperty.call(suppliedContext, 'detachSignal') ||
      Object.prototype.hasOwnProperty.call(suppliedContext, 'runDeadline') ||
      Object.prototype.hasOwnProperty.call(suppliedContext, 'toolWaitSupported')
    ) {
      return 'Origin thread context is server-owned';
    }
    const forgedKeys = [
      'voiceObservation',
      'voiceRedaction',
      'redactVoice',
      'correlation',
      'callId',
      'delegationId',
      'queueItemId',
    ];
    if (forgedKeys.some((key) => Object.prototype.hasOwnProperty.call(suppliedContext, key))) {
      return 'Voice observation context is server-owned';
    }

    return context.backgroundTaskId
      ? this.validateBackgroundTaskContext(context.backgroundTaskId, context)
      : this.validateRunContext(context);
  }

  private getAuthenticatedContext(context: ToolExecutionContext): ToolExecutionContext {
    const registered = this.bridgeAuthByRunId.get(context.runId);
    if (!registered) return context;
    const abortSignal = this.runAborts.get(context.runId)?.signal;
    const detachSignal = this.runDetaches.get(context.runId)?.signal;
    // Background tasks share the runId namespace with their own tasks, never
    // with a registered run, so the origin applies to registered runs only.
    const withOwned: ToolExecutionContext = {
      ...context,
      ...(registered.builtinProfile ? { builtinProfile: registered.builtinProfile } : {}),
      ...(abortSignal ? { abortSignal } : {}),
      ...(detachSignal ? { detachSignal } : {}),
      ...(registered.runDeadline !== undefined ? { runDeadline: registered.runDeadline } : {}),
      ...(registered.toolWaitSupported ? { toolWaitSupported: true } : {}),
    };
    const withOrigin: ToolExecutionContext = context.backgroundTaskId
      ? withOwned
      : {
          ...withOwned,
          ...(registered.originThreadId ? { originThreadId: registered.originThreadId } : {}),
          ...(registered.scheduleRun ? { scheduleRun: true } : {}),
        };
    if (!registered.voiceObservation) return withOrigin;

    return {
      ...withOrigin,
      voiceObservation: registered.voiceObservation,
      traceparent: registered.trustedTraceparent,
    };
  }

  private getDispatchPrivacy(context: ToolExecutionContext): VoicePrivacyClassification {
    if (context.voiceObservation === undefined) return 'nonvoice';
    return isVoiceObservationContext(context.voiceObservation) ? 'voice' : 'unknown';
  }

  private validateRunContext(context: ToolExecutionContext): string | null {
    const runResult = this.ctx.repos.run.findById(context.runId);
    if (runResult.isErr() || runResult.value === null) {
      return `Run not found for bridge request: ${context.runId}`;
    }
    if (runResult.value.thread_id !== context.threadId) {
      return `Bridge thread mismatch for run "${context.runId}"`;
    }
    if (runResult.value.persona_id !== context.personaId) {
      return `Bridge persona mismatch for run "${context.runId}"`;
    }
    return null;
  }

  private validateBackgroundTaskContext(
    backgroundTaskId: string,
    context: ToolExecutionContext,
  ): string | null {
    const taskResult = this.ctx.repos.backgroundTask.findById(backgroundTaskId);
    if (taskResult.isErr() || taskResult.value === null) {
      return `Background task not found for bridge request: ${backgroundTaskId}`;
    }
    if (taskResult.value.id !== context.runId) {
      return `Bridge run mismatch for background task "${backgroundTaskId}"`;
    }
    if (taskResult.value.threadId !== context.threadId) {
      return `Bridge thread mismatch for background task "${backgroundTaskId}"`;
    }
    if (taskResult.value.personaId !== context.personaId) {
      return `Bridge persona mismatch for background task "${backgroundTaskId}"`;
    }
    return null;
  }

  private resolveSkillContent(personaId: string, skillName: string): string | null {
    const personaRow = this.ctx.repos.persona.findById(personaId);
    if (personaRow.isErr() || !personaRow.value) return null;
    const loadedPersona = this.ctx.personaLoader.getByName(personaRow.value.name);
    if (loadedPersona.isErr() || !loadedPersona.value) return null;
    if (!loadedPersona.value.config.skills.includes(skillName)) return null;
    const skill = this.ctx.loadedSkills.find((s) => s.manifest.name === skillName);
    if (!skill) return null;
    return skill.promptContents.join('\n');
  }

  private listAvailableSkills(personaId: string): string[] {
    const personaRow = this.ctx.repos.persona.findById(personaId);
    if (personaRow.isErr() || !personaRow.value) return [];
    const loadedPersona = this.ctx.personaLoader.getByName(personaRow.value.name);
    if (loadedPersona.isErr() || !loadedPersona.value) return [];
    const loadedSkillNames = new Set(this.ctx.loadedSkills.map((skill) => skill.manifest.name));
    return loadedPersona.value.config.skills.filter((skillName) => loadedSkillNames.has(skillName));
  }

  /**
   * Resolves persona capabilities by looking up the persona name from the
   * database and then fetching the loaded persona from the PersonaLoader cache.
   *
   * Returns a fail-closed empty capabilities object if the persona cannot be
   * found — this means NO tools will be allowed, which is the secure default.
   * The MCP server layer already filters tools at listing time, so this is a
   * defense-in-depth measure.
   */
  private resolvePersonaCapabilities(
    personaId: string,
    voiceObservation?: VoiceObservationContext,
  ): ResolvedCapabilities {
    const logger = this.dispatchLogger.logger;
    try {
      const personaRowResult = this.ctx.repos.persona.findById(personaId);
      if (personaRowResult.isErr() || personaRowResult.value === null) {
        logger.warn(
          voiceObservation ? { voice: true, errorCategory: 'unknown' } : { personaId },
          voiceObservation
            ? 'host-tools-bridge: persona lookup failed, failing closed (no tools allowed)'
            : 'host-tools-bridge: persona not found in DB, failing closed (no tools allowed)',
        );
        return { allow: [], requireApproval: [] };
      }

      const personaName = personaRowResult.value.name;
      const loadedResult = this.ctx.personaLoader.getByName(personaName);
      if (loadedResult.isErr() || loadedResult.value === undefined) {
        logger.warn(
          voiceObservation ? { voice: true, errorCategory: 'unknown' } : { personaId, personaName },
          voiceObservation
            ? 'host-tools-bridge: loaded persona lookup failed, failing closed (no tools allowed)'
            : 'host-tools-bridge: loaded persona not found, failing closed (no tools allowed)',
        );
        return { allow: [], requireApproval: [] };
      }

      return loadedResult.value.resolvedCapabilities;
    } catch (err) {
      logger.error(
        voiceObservation
          ? {
              voice: true,
              ...(voiceObservation.runId ? { runId: voiceObservation.runId } : {}),
              ...(voiceObservation.threadId ? { threadId: voiceObservation.threadId } : {}),
              errorCategory: 'unknown',
            }
          : { personaId, err },
        'host-tools-bridge: error resolving persona capabilities, failing closed (no tools allowed)',
      );
      return { allow: [], requireApproval: [] };
    }
  }

  private async dispatch(
    tool: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const logger = this.dispatchLogger.logger;
    if (tool === 'skill.load') {
      const name = typeof args.name === 'string' ? args.name : '';
      const content = this.resolveSkillContent(context.personaId, name);
      if (content === null) {
        const available = this.listAvailableSkills(context.personaId);
        return {
          requestId: context.requestId ?? 'unknown',
          tool,
          status: 'error',
          error: formatMissingTalonSkillError(name, available),
        };
      }
      logger.info(
        context.voiceObservation
          ? { voice: true, runId: context.runId, skill: 'voice-skill' }
          : { skill: name, runId: context.runId },
        'skill.loaded via bridge',
      );
      return {
        requestId: context.requestId ?? 'unknown',
        tool,
        status: 'success',
        result: content,
      };
    }

    switch (tool) {
      case 'schedule.manage':
        return this.scheduleHandler.execute(args as unknown as ScheduleManageArgs, context);

      case 'script.manage':
        return this.scriptManageHandler.execute(args as unknown as ScriptManageArgs, context);

      case 'script.run':
        return this.scriptRunHandler.execute(args as unknown as ScriptRunArgs, context);

      case 'channel.send':
        return this.channelHandler.execute(args as unknown as ChannelSendArgs, context);

      case 'channel.list':
        return this.channelListHandler.execute(args, context);

      case 'channel.react':
        return this.channelReactHandler.execute(args, context);

      case 'channel.broadcast':
        return this.channelBroadcastHandler.execute(
          args as unknown as ChannelBroadcastArgs,
          context,
        );

      case 'persona.send':
        if (!this.personaSendHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'A2A task mapper not initialized',
          };
        }
        return this.personaSendHandler.execute(args as unknown as PersonaSendArgs, context);

      case 'persona.task_status':
        if (!this.personaTaskStatusHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'A2A task mapper not initialized',
          };
        }
        return this.personaTaskStatusHandler.execute(
          args as unknown as PersonaTaskStatusArgs,
          context,
        );

      case 'persona.task_cancel':
        if (!this.personaTaskCancelHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'A2A task mapper not initialized',
          };
        }
        return this.personaTaskCancelHandler.execute(
          args as unknown as PersonaTaskCancelArgs,
          context,
        );

      case 'persona.list':
        return this.personaListHandler.execute({}, context);

      case 'memory.access':
        return this.memoryHandler.execute(args as unknown as MemoryAccessArgs, context);

      case 'net.http':
        return this.httpHandler.execute(args as unknown as HttpProxyArgs, context);

      case 'db.query':
        return this.dbHandler.execute(args as unknown as DbQueryArgs, context);

      case 'subagent.invoke':
        if (!this.subagentHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'Sub-agent system not initialized',
          };
        }
        return this.subagentHandler.execute(args as unknown as SubAgentInvokeArgs, context);

      case 'subagent.background':
        if (!this.backgroundAgentHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'Background agent system not initialized',
          };
        }
        return this.backgroundAgentHandler.execute(args as unknown as BackgroundAgentArgs, context);

      case 'execution.env':
        if (!this.executionEnvHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'Execution environment system not initialized',
          };
        }
        return this.executionEnvHandler.execute(args as unknown as ExecutionEnvArgs, context);

      case 'image.lookup':
        if (!this.imageLookupHandler) {
          return {
            requestId: context.requestId ?? 'unknown',
            tool,
            status: 'error',
            error: 'Image lookup service not initialized',
          };
        }
        return this.imageLookupHandler.execute(args, context);

      default:
        return {
          requestId: context.requestId ?? 'unknown',
          tool,
          status: 'error',
          error: `Unknown tool: ${tool}`,
        };
    }
  }
}
