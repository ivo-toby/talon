/**
 * DaemonBootstrap — builds a fully-initialized DaemonContext.
 *
 * Handles the pure setup phase: config loading, database, migrations,
 * repositories, persona/skill loading, and subsystem wiring.
 *
 * Does NOT start any services (channels, queue, scheduler, IPC).
 * The daemon orchestrator calls start methods after receiving the context.
 */

import { loadBuiltinProfiles } from '../subagents/background/builtin-profiles.js';
import { checkContextBudget, observerTranscriptMaxChars } from '../core/config/context-budget.js';
import { RunRegistry } from './run-registry.js';
import { RunStopService, StopCommandHandler } from './run-stop.js';
import { RunSteeringService } from './run-steering.js';
import { InboundCommandChain } from '../pipeline/inbound-commands.js';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { ok, err, type Result } from 'neverthrow';
import type pino from 'pino';

import { loadConfig } from '../core/config/config-loader.js';
import type { TalondConfig } from '../core/config/config-types.js';
import { createDatabase } from '../core/database/connection.js';
import { runMigrations } from '../core/database/migrations/runner.js';
import { BaseRepository } from '../core/database/repositories/base-repository.js';

import {
  QueueRepository,
  ThreadRepository,
  ChannelRepository,
  PersonaRepository,
  BackgroundTaskRepository,
  ExecutionEnvRepository,
  ExecutionEnvCheckpointRepository,
  ScheduleRepository,
  AuditRepository,
  MessageRepository,
  RunRepository,
  BindingRepository,
  MemoryRepository,
  A2ATaskRepository,
  ImageRepository,
  ImageIngestionRepository,
  MessageRefRepository,
  FindingRepository,
} from '../core/database/repositories/index.js';
import { buildAgentCardRegistry, A2ATaskMapper, A2AServer } from '../a2a/index.js';

import { ChannelRegistry } from '../channels/channel-registry.js';
import { ChannelRouter } from '../channels/channel-router.js';
import {
  registerChannels,
  registerVoiceChannel,
  registerVoiceConnector,
  BROWSER_VOICE_CHANNEL_NAME,
} from '../channels/channel-setup.js';
import { MessagePipeline } from '../pipeline/message-pipeline.js';
import { createQueueDiagnosticResolver, QueueManager } from '../queue/queue-manager.js';
import { Scheduler } from '../scheduler/scheduler.js';
import { migrateLegacySchedules } from '../scheduler/legacy-schedule-migration.js';
import { DaemonError } from '../core/errors/error-types.js';
import { PolicyError } from '../core/errors/index.js';
import { AuditLogger } from '../core/logging/audit-logger.js';
import { warnIfDefaultBackgroundProviderDisabled } from '../subagents/background/default-provider-check.js';
import { RepositoryAuditStore } from '../core/database/repositories/audit-repository.js';
import { PersonaLoader } from '../personas/persona-loader.js';
import { buildPersonaRuntimeContext } from '../personas/persona-runtime-context.js';
import { SkillLoader } from '../skills/skill-loader.js';
import { SkillResolver } from '../skills/skill-resolver.js';
import { ThreadWorkspace } from '../memory/thread-workspace.js';
import { SessionTracker } from '../sandbox/session-tracker.js';

import { HostToolsBridge } from '../tools/host-tools-bridge.js';
import { filterVoiceMcpTools } from '../tools/tool-filter.js';
import { hasOAuthMcpAuth } from '../mcp/resolve-mcp-servers.js';
import { BackgroundAgentManager } from '../subagents/background/background-agent-manager.js';
import { ExecutionEnvManager } from '../execution-env/execution-env-manager.js';
import { SpritesClient } from '../execution-env/sprites-client.js';
import { SubAgentLoader } from '../subagents/subagent-loader.js';
import { SubAgentRunner } from '../subagents/subagent-runner.js';
import { ModelResolver, type AgentProviderEndpoint } from '../subagents/model-resolver.js';
import type { SubAgentChainOverride } from '../subagents/subagent-model-chain.js';
import {
  describeNoFallback,
  fallbackMaxTokens,
  providerFallbackSummarizerKey,
  requiredSummarizers,
  resolveProviderFallbackModel,
} from './summarizer-fallback.js';
import {
  buildSubAgentModelChain,
  runSubAgentModelChain,
  validateVisionModelChain,
  VISION_SUBAGENT_NAME,
} from '../subagents/subagent-model-chain.js';
import { ClaudeCodeProvider } from '../providers/claude-code-provider.js';
import { GeminiCliProvider } from '../providers/gemini-cli-provider.js';
import { CodexCliProvider } from '../providers/codex-cli-provider.js';
import { OpenAiCompatibleProvider } from '../providers/openai-compatible-provider.js';
import { ProviderRegistry, type ProviderFactoryMap } from '../providers/provider-registry.js';
import { recoverFromCrash } from './lifecycle.js';
import { ContextRoller, normalizeContextRollerDiagnostics } from './context-roller.js';
import { ContextAssembler } from './context-assembler.js';
import type { DaemonContext } from './daemon-context.js';
import { loadToolInstructions, loadScriptGuide } from '../tools/tool-instructions.js';
import { createObservabilityService } from '../observability/langfuse/index.js';
import { NoopObservabilityService } from '../observability/langfuse/noop-observability.js';
import type { ObservabilityService } from '../observability/langfuse/observability-types.js';
import {
  createVoiceObservationContext,
  createVoiceSafeLogger,
  observeVoiceSafely,
} from '../observability/langfuse/voice-observation.js';
import { OAuthTokenStore } from '../auth/oauth-token-store.js';
import { VoiceRepository } from '../core/database/repositories/voice-repository.js';
import { VoiceAuthRepository } from '../core/database/repositories/voice-auth-repository.js';
import { DurableVoiceStore } from '../voice/voice-store.js';
import {
  DurableVoiceBackendBridge,
  type VoiceExecutionGateInput,
} from '../voice/voice-backend-bridge.js';
import { VoiceOutputSink } from '../voice/voice-output-sink.js';
import { getVoiceNativeToolNames, VoicePolicy } from '../voice/voice-policy.js';
import {
  BrowserVoiceTransport,
  IndexedVoiceAuth,
  DurableVoiceSessionService,
} from '../voice/voice-session-service.js';
import { reconcileVoiceSessions } from '../voice/voice-session-reconciler.js';
import { OpenAiLiveVoiceProvider } from '../voice/providers/openai-live-provider.js';
import { createVoiceAdapterSelection, VoiceCallAdmission } from '../voice/voice-adapters.js';
import { createVoiceAuthorization } from '../voice/voice-authorization.js';
import { BrowserVoiceServer } from '../voice/transports/browser/browser-server.js';
import { VoiceTelemetry } from '../voice/voice-telemetry.js';
import type {
  VoiceOwnerContext,
  VoicePolicySnapshot,
  VoiceResult,
  VoiceSessionRecord,
} from '../voice/voice-types.js';
import { ImageStore } from '../images/image-store.js';
import { ImageIngestionCoordinator } from '../images/image-ingestion.js';
import { ImageService } from '../images/image-service.js';
import { ImageLifecycleManager } from '../images/image-lifecycle.js';
import { personaAllowsNativeTools } from '../personas/persona-native-tools.js';
import {
  buildScriptRuntime,
  createChannelSender,
  reapScriptContainers,
  checkScriptDockerRootless,
} from '../scripts/daemon-wiring.js';
import { nativeToolsWithScriptsWarning, type ScriptDockerMode } from '../scripts/host-safety.js';
import type { ScriptService } from '../scripts/service.js';
import { DaemonImageContextSource, ImageLookupAccessAdapter } from './image-context-source.js';

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

/**
 * Builds a fully-initialized DaemonContext from a config file path.
 *
 * On success, all subsystems are constructed and wired but NOT started.
 * On failure, any partially-opened resources (DB) are cleaned up.
 *
 * @param configPath - Path to the talond.yaml config file.
 * @param logger     - Root pino logger instance.
 * @returns Ok(DaemonContext) or Err(DaemonError).
 */
export async function bootstrap(
  configPath: string,
  logger: pino.Logger,
): Promise<Result<DaemonContext, DaemonError>> {
  logger.info({ configPath }, 'bootstrap: loading config');

  // 1. Load config
  const configResult = loadConfig(configPath);
  if (configResult.isErr()) {
    return err(
      new DaemonError(`Failed to load config: ${configResult.error.message}`, configResult.error),
    );
  }
  const config = configResult.value;
  const dataDir = resolve(config.dataDir);

  if (logger.level !== config.logLevel) {
    logger.level = config.logLevel;
  }

  logger.info({ logLevel: config.logLevel }, 'bootstrap: config loaded');
  logger.info(
    { defaultProvider: config.agentRunner.defaultProvider },
    `bootstrap: agentRunner default provider is ${config.agentRunner.defaultProvider}`,
  );
  for (const warning of checkContextBudget(config).warnings) {
    logger.warn({ path: warning.path.join('.') }, `bootstrap: context budget: ${warning.message}`);
  }

  // OAuth token store for HTTP MCP servers. Created early so it can be
  // handed to both the foreground agent-runner path (via DaemonContext)
  // and the background agent manager. `talonctl auth-mcp` writes
  // bundles into <dataDir>/mcp-auth/; the daemon reads + refreshes
  // them from the same path here, so foreground and background runs
  // see identical materialized Bearer headers.
  const oauthTokenStore = new OAuthTokenStore({ dataDir });

  // 2. Open database
  const dbResult = createDatabase(config.storage.path);
  if (dbResult.isErr()) {
    return err(
      new DaemonError(`Failed to open database: ${dbResult.error.message}`, dbResult.error),
    );
  }
  const db = dbResult.value;

  // 3. Run migrations
  const migrationsDir = join(import.meta.dirname, '../core/database/migrations');
  const migrationsResult = runMigrations(db, migrationsDir);
  if (migrationsResult.isErr()) {
    db.close();
    return err(
      new DaemonError(
        `Failed to run migrations: ${migrationsResult.error.message}`,
        migrationsResult.error,
      ),
    );
  }
  logger.info({ applied: migrationsResult.value }, 'bootstrap: migrations complete');

  // Seed the monotonic clock counter from the DB so that timestamps issued
  // in this process are strictly greater than anything the previous process
  // persisted. Keeps the context-rotation boundary filter safe across
  // daemon restarts — see BaseRepository.seedMonotonicClockFromDb.
  BaseRepository.seedMonotonicClockFromDb(db);

  // 4. Create repositories
  const repos = {
    queue: new QueueRepository(db),
    thread: new ThreadRepository(db),
    channel: new ChannelRepository(db),
    persona: new PersonaRepository(db),
    backgroundTask: new BackgroundTaskRepository(db),
    executionEnv: new ExecutionEnvRepository(db),
    executionEnvCheckpoint: new ExecutionEnvCheckpointRepository(db),
    schedule: new ScheduleRepository(db),
    audit: new AuditRepository(db),
    message: new MessageRepository(db),
    run: new RunRepository(db),
    binding: new BindingRepository(db),
    memory: new MemoryRepository(db),
    a2aTask: new A2ATaskRepository(db),
    image: new ImageRepository(db),
    imageIngestion: new ImageIngestionRepository(db),
    messageRef: new MessageRefRepository(db),
  };

  // Canonical Finding ledger (TASK-011 contract). Deliberately NOT part of
  // `repos`/DaemonContext: Findings are written only by the vision sub-agent
  // through the SubAgentServices bundle below, so no consumer needs the
  // repository on the context yet. Keeping it local avoids implying that
  // foreground agents can persist Findings without an Inspection.
  const findingRepository = new FindingRepository(db);

  // 5. Audit logger
  const auditStore = new RepositoryAuditStore(repos.audit);
  const auditLogger = new AuditLogger(logger, auditStore);

  // 5a. Durable image subsystem (TASK-010). The store and the ImageAccess
  //     port implementation need no running services, so they are built here;
  //     the ingestion coordinator and the recovery/retention lifecycle join
  //     once the queue manager exists (step 12). The lifecycle is started by
  //     the daemon orchestrator, never here.
  const imageStore = new ImageStore(dataDir);
  const imageAccess = new ImageService({
    imageRepo: repos.image,
    store: imageStore,
    logger,
    // P2-7: read-triggered durable transitions and deletions audit through
    // the same store as the lifecycle sweep.
    auditStore,
  });

  // ADR-0002 context reads over the same records: the agent runner, context
  // assembler, and context roller get refreshed Image descriptors and canonical
  // Findings through `imageContextSource`, and `image_lookup` gets its
  // thread-scoped page reads through the lookup adapter. Both delegate every
  // availability decision to the ImageService above.
  const imageContextSource = new DaemonImageContextSource({
    imageRepo: repos.image,
    imageAccess,
    findings: findingRepository,
    logger,
  });
  const imageLookupAccess = new ImageLookupAccessAdapter({
    imageRepo: repos.image,
    imageAccess,
    logger,
  });

  // 6. Thread workspace
  const threadWorkspace = new ThreadWorkspace(dataDir);

  // Resolve package version for LangFuse release tagging (F9).
  // Falls back gracefully if package.json is unreadable.
  let packageVersion: string | undefined;
  try {
    const require = createRequire(import.meta.url);
    // From dist/daemon/daemon-bootstrap.js, ../../package.json resolves to the project root.
    const pkg = require('../../package.json') as { version?: string };
    packageVersion = pkg.version;
  } catch {
    // Non-fatal — release will be unset in traces.
  }

  const langfuseConfig =
    packageVersion && !config.langfuse.release
      ? { ...config.langfuse, release: packageVersion }
      : config.langfuse;

  const observability = await createObservabilityService(langfuseConfig, logger);

  // 7. Load personas
  const personaLoader = new PersonaLoader(repos.persona, logger);
  const personaLoadResult = await personaLoader.loadFromConfig(config.personas);
  if (personaLoadResult.isErr()) {
    await cleanupBootstrapFailure(db, observability, logger);
    return err(
      new DaemonError(
        `Failed to load personas: ${personaLoadResult.error.message}`,
        personaLoadResult.error,
      ),
    );
  }

  // 8. Load skills
  const skillLoader = new SkillLoader(logger);
  const skillResolver = new SkillResolver(logger);
  const loadedSkills = await skillLoader.loadFromPersonaConfig(config.personas, dataDir);
  if (loadedSkills.isErr()) {
    await cleanupBootstrapFailure(db, observability, logger);
    return err(
      new DaemonError(`Failed to load skills: ${loadedSkills.error.message}`, loadedSkills.error),
    );
  }

  // 8a. Load tool instruction prompts (keyed by capability prefix).
  // Try dist path first (dist/templates/), fall back to project root (templates/)
  // so instructions load in both built and dev (tsx) mode.
  const distToolInstructionsDir = join(import.meta.dirname, '../templates/tool-instructions');
  const rootToolInstructionsDir = join(process.cwd(), 'templates/tool-instructions');
  let toolInstructions = loadToolInstructions(distToolInstructionsDir);
  if (toolInstructions.size === 0) {
    toolInstructions = loadToolInstructions(rootToolInstructionsDir);
  }
  logger.info({ count: toolInstructions.size }, 'bootstrap: tool instructions loaded');

  // 8a'. The script authoring guide, loaded one time. Same lookup order as above.
  const scriptGuide = loadScriptGuide([
    join(import.meta.dirname, '../templates/script-authoring.md'),
    join(process.cwd(), 'templates/script-authoring.md'),
  ]);
  if (scriptGuide === undefined) {
    logger.warn('bootstrap: the script authoring guide was not found');
  }

  // 8a''. The built-in background profiles. A load error stops the boot.
  const builtinProfilesResult = loadBuiltinProfiles([
    join(import.meta.dirname, '../templates/background-profiles'),
    join(process.cwd(), 'templates/background-profiles'),
  ]);
  if (builtinProfilesResult.isErr()) {
    await cleanupBootstrapFailure(db, observability, logger);
    return err(
      new DaemonError(
        `Failed to load built-in background profiles: ${builtinProfilesResult.error.message}`,
        builtinProfilesResult.error,
      ),
    );
  }
  const builtinProfiles = builtinProfilesResult.value;

  // 8b. Load sub-agents (optional — if the directory does not exist, skip)
  //     Load from three sources in priority order (later overrides earlier):
  //       1. Built-in default sub-agents (compiled alongside daemon code)
  //       2. cwd()/subagents (project-level custom agents)
  //       3. dataDir/subagents (deployment-level custom agents)
  const subAgentLoader = new SubAgentLoader(logger);
  const builtinSubAgentsDir = join(import.meta.dirname, '../subagents/default');
  const cwdSubAgentsDir = join(process.cwd(), 'subagents');
  const dataDirSubAgentsDir = join(dataDir, 'subagents');

  const builtinSubAgentsResult = await subAgentLoader.loadAll(builtinSubAgentsDir);
  const cwdSubAgentsResult = await subAgentLoader.loadAll(cwdSubAgentsDir);
  const dataDirSubAgentsResult = await subAgentLoader.loadAll(dataDirSubAgentsDir);

  // Merge: built-in first, then cwd, then dataDir (later overrides earlier)
  const mergedAgentMap = new Map<string, import('../subagents/subagent-types.js').LoadedSubAgent>();
  if (builtinSubAgentsResult.isOk()) {
    for (const a of builtinSubAgentsResult.value) {
      mergedAgentMap.set(a.manifest.name, a);
    }
  }
  if (cwdSubAgentsResult.isOk()) {
    for (const a of cwdSubAgentsResult.value) {
      mergedAgentMap.set(a.manifest.name, a);
    }
  }
  if (dataDirSubAgentsResult.isOk()) {
    for (const a of dataDirSubAgentsResult.value) {
      mergedAgentMap.set(a.manifest.name, a);
    }
  }

  let subAgentRunner: SubAgentRunner | null = null;

  // Log any partial load errors regardless of whether agents were found.
  if (builtinSubAgentsResult.isErr()) {
    logger.warn(
      { error: builtinSubAgentsResult.error.message, dir: builtinSubAgentsDir },
      'bootstrap: failed to load built-in sub-agents',
    );
  }
  if (cwdSubAgentsResult.isErr()) {
    logger.warn(
      { error: cwdSubAgentsResult.error.message, dir: cwdSubAgentsDir },
      'bootstrap: failed to load sub-agents from cwd',
    );
  }
  if (dataDirSubAgentsResult.isErr()) {
    logger.warn(
      { error: dataDirSubAgentsResult.error.message, dir: dataDirSubAgentsDir },
      'bootstrap: failed to load sub-agents from dataDir',
    );
  }

  if (!config.subagentSandbox.codex.enabled) {
    const subAgentOverrides = config.subagents ?? {};
    const codexSandboxAgents = [...mergedAgentMap.values()].flatMap((agent) =>
      buildSubAgentModelChain(agent, subAgentOverrides[agent.manifest.name])
        .filter((model) => model.provider === 'codex-sandbox')
        .map((model) => `${agent.manifest.name} (${model.source}: ${model.name})`),
    );

    if (codexSandboxAgents.length > 0) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(
          `Sub-agent models require the contained Codex runner, but subagentSandbox.codex is disabled: ` +
            `${codexSandboxAgents.join(', ')}. Enable subagentSandbox.codex before starting talond.`,
        ),
      );
    }
  }

  // Fail-closed vision chain gate (TASK-014). Validated against the MERGED
  // agent map — built-in, then cwd/subagents, then dataDir/subagents — so a
  // custom manifest that replaces the built-in vision sub-agent with a
  // text-only model (claude-code, codex-sandbox, or any other non-inference
  // adapter) fails startup here instead of silently degrading an Inspection
  // into a text-only answer. Custom cwd/dataDir manifests bypass the
  // config-load check in config-schema.ts, so this merged-chain validation is
  // the only gate that sees them. Runs before any channel work: an invalid
  // vision chain must never reach a running pipeline. When no `vision`
  // sub-agent is present at all (built-in load failure surfaced as a warning
  // above), persona assignment fails explicitly at invoke time with
  // "Unknown sub-agent" — other sub-agents keep working.
  const visionAgent = mergedAgentMap.get(VISION_SUBAGENT_NAME);
  if (visionAgent) {
    const visionChainResult = validateVisionModelChain(
      visionAgent,
      config.subagents?.[VISION_SUBAGENT_NAME],
    );
    if (visionChainResult.isErr()) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(
          `Invalid vision model chain: ${visionChainResult.error.message}`,
          visionChainResult.error,
        ),
      );
    }
  }

  let modelResolver: ModelResolver | null = null;
  if (mergedAgentMap.size > 0) {
    const agentMap = mergedAgentMap;
    // Endpoints of openai-compatible agent-runner providers, for the
    // summarizer fallback (`agent-provider:<name>` model entries).
    const agentProviderEndpoints: Record<string, AgentProviderEndpoint> = {};
    for (const [providerName, providerConfig] of Object.entries(config.agentRunner.providers)) {
      if (!providerConfig.enabled) continue;
      const resolved = resolveProviderFallbackModel(
        providerName,
        providerConfig,
        config.auth.providers ?? {},
      );
      if (resolved.ok) agentProviderEndpoints[providerName] = resolved.fallback.endpoint;
    }
    modelResolver = new ModelResolver(
      config.auth.providers ?? {},
      config.subagentCli,
      config.subagentSandbox,
      agentProviderEndpoints,
    );
    subAgentRunner = new SubAgentRunner(
      agentMap,
      modelResolver,
      {
        memory: repos.memory,
        schedules: repos.schedule,
        personas: repos.persona,
        channels: repos.channel,
        threads: repos.thread,
        messages: repos.message,
        runs: repos.run,
        queue: repos.queue,
        // Runtime ImageAccess port for the vision sub-agent (and later
        // lookup/descriptor consumers). Reaching these services is NOT a
        // capability grant: a persona still needs `subagent.invoke` plus an
        // explicit assignment before the runner dispatches to `vision`.
        images: imageAccess,
        // Canonical Finding ledger — every successful Inspection is persisted
        // here against the trusted run/thread/image provenance.
        findings: findingRepository,
        // Inspection ceiling from the validated `images` config section.
        imageInspectionLimits: { maxPerInspection: config.images.maxPerInspection },
        logger,
      },
      logger,
      observability,
      config.subagents ?? {},
    );
    logger.info({ subagents: [...agentMap.keys()] }, 'bootstrap: loaded sub-agents');
  } else {
    logger.info('bootstrap: no sub-agents found, continuing without them');
  }

  // 8c. Context assembler + roller (rolling context window)
  const contextAssembler = new ContextAssembler({
    messageRepo: repos.message,
    memoryRepo: repos.memory,
  });

  // 9. Session tracker
  const sessionTracker = new SessionTracker();

  const providerFactories: ProviderFactoryMap = {
    'claude-code': (providerConfig, providerName) =>
      new ClaudeCodeProvider(providerConfig, providerName),
    'gemini-cli': (providerConfig, providerName) =>
      new GeminiCliProvider(providerConfig, providerName),
    'codex-cli': (providerConfig, providerName) =>
      new CodexCliProvider(providerConfig, { dataDir }, providerName),
    'openai-compatible': (providerConfig, providerName) => {
      // Credentials are looked up under auth.providers.<options.providerId>
      // first (e.g. `ollama`, `groq`, `together`), so users can reuse the
      // same credential slot already consumed by the matching sub-agent
      // provider. Falls back to the dedicated `openai-compatible` key for
      // endpoints without a natural provider id.
      const authProviders = config.auth?.providers ?? {};
      const providerIdOption = providerConfig.options?.providerId;
      const providerId =
        typeof providerIdOption === 'string' && providerIdOption.trim().length > 0
          ? providerIdOption
          : undefined;
      const creds =
        (providerId ? authProviders[providerId] : undefined) ?? authProviders['openai-compatible'];
      return new OpenAiCompatibleProvider(
        providerConfig,
        {
          apiKey: creds?.apiKey,
          baseUrl: creds?.baseURL,
        },
        providerName,
      );
    },
  };
  const providerRegistry = new ProviderRegistry(config.agentRunner.providers, providerFactories);
  const backgroundProviderRegistry = new ProviderRegistry(
    config.backgroundAgent.providers,
    providerFactories,
  );

  // 9a-guard. Validate that every persona's backgroundProvider is actually
  // registered in the background provider registry. The config-schema
  // superRefine already rejects names that aren't enabled in
  // backgroundAgent.providers, but the ProviderRegistry constructor
  // silently drops entries that have no matching factory (e.g. a typo in
  // the provider name key). Without this check the misconfiguration would
  // only surface at first background-agent spawn, breaking the
  // "fail loudly at daemon start" invariant.
  for (const persona of config.personas) {
    if (
      persona.backgroundProvider &&
      !backgroundProviderRegistry.hasProvider(persona.backgroundProvider)
    ) {
      const available = backgroundProviderRegistry.listEnabled().join(', ') || '(none)';
      return err(
        new DaemonError(
          `persona "${persona.name}": backgroundProvider "${persona.backgroundProvider}" ` +
            `is not available in the background agent registry. ` +
            `Available providers: ${available}.`,
        ),
      );
    }
  }

  // Warn, do not fail, when an explicit default background provider is not enabled.
  warnIfDefaultBackgroundProviderDisabled(config.backgroundAgent, backgroundProviderRegistry, logger);

  // 9b. Context roller (needs configured summarizer sub-agents)
  let contextRoller: ContextRoller | null = null;
  const enabledContextProviders = Object.entries(config.agentRunner.providers).filter(
    ([, providerConfig]) => providerConfig.contextManagement.enabled,
  );
  const configuredSummarizers = enabledContextProviders
    .map(([, providerConfig]) => providerConfig.contextManagement.summarizer)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  const usesObservationalMemory = configuredSummarizers.includes('session-observer');
  // The observer/reflector path is a pair: once the observation log crosses
  // MAX_OBSERVATION_CHARS the context-roller calls the reflector to
  // consolidate. If the reflector isn't bound alongside the observer, the
  // lookup misses at runtime and the log grows unbounded — the warning
  // "context-roller-om: reflector not available, skipping consolidation"
  // indicates this miswiring. Auto-include the reflector whenever any
  // provider opts into observational memory so a single config key keeps
  // both halves working.
  const requestedSummarizers = [
    ...new Set([
      ...configuredSummarizers,
      ...(usesObservationalMemory ? ['session-reflector'] : []),
    ]),
  ];

  if (enabledContextProviders.length === 0) {
    logger.info('bootstrap: context rotation disabled for all agent runner providers');
  } else if (modelResolver) {
    const boundSummarizers = new Map<string, import('./context-roller.js').SummarizerRunFn>();

    const subagentOverrides = config.subagents ?? {};

    // Binds one summarizer sub-agent to its model chain. `overrideConfig`
    // is the operator's `subagents.<name>` override, or the provider
    // fallback chain from summarizer-fallback.ts.
    const createBoundSummarizer = (
      summarizerName: string,
      summarizerAgent: NonNullable<ReturnType<typeof mergedAgentMap.get>>,
      overrideConfig: SubAgentChainOverride | undefined,
      resolver: ModelResolver,
    ): import('./context-roller.js').SummarizerRunFn => {
      const summarizerPrompt = summarizerAgent.promptContents.join('\n\n');

      const boundSummarizer: import('./context-roller.js').SummarizerRunFn = async (
        threadId,
        personaId,
        input,
        diagnostics,
      ) => {
        const resolvedDiagnostics = normalizeContextRollerDiagnostics(diagnostics);
        const isVoiceOrUnknown = resolvedDiagnostics.privacy !== 'nonvoice';
        const modelChainLogger = isVoiceOrUnknown ? createVoiceSafeLogger(logger) : logger;
        const voiceObservation = isVoiceOrUnknown
          ? (resolvedDiagnostics.voiceObservation ??
            createVoiceObservationContext({ threadId, personaId }))
          : undefined;
        const run = async (): Promise<
          Result<
            import('../subagents/subagent-types.js').SubAgentResult,
            import('../core/errors/index.js').SubAgentError
          >
        > => {
          const result = await runSubAgentModelChain({
            name: summarizerName,
            agent: summarizerAgent,
            input,
            override: overrideConfig,
            modelResolver: resolver,
            logger: modelChainLogger,
            createContext: ({ model, entry, abortSignal, providerOptions }) => ({
              threadId,
              personaId,
              model,
              systemPrompt: summarizerPrompt,
              maxOutputTokens: entry.maxTokens,
              rootPaths: [],
              services: {
                memory: repos.memory,
                schedules: repos.schedule,
                personas: repos.persona,
                channels: repos.channel,
                threads: repos.thread,
                messages: repos.message,
                runs: repos.run,
                queue: repos.queue,
                logger: modelChainLogger,
              },
              telemetry: {
                isEnabled:
                  !isVoiceOrUnknown && !(observability instanceof NoopObservabilityService),
              },
              abortSignal,
              providerOptions,
            }),
          });

          return result.map((value) => value.result);
        };

        if (!voiceObservation) return await run();

        return await observeVoiceSafely({
          service: observability,
          input: {
            type: 'agent',
            name: `context-roller:${summarizerName}`,
            input,
            metadata: { threadId, personaId, summarizer: summarizerName },
          },
          context: voiceObservation,
          callback: async () => await run(),
        });
      };

      return boundSummarizer;
    };

    for (const summarizerName of requestedSummarizers) {
      const summarizerAgent = mergedAgentMap.get(summarizerName);
      if (!summarizerAgent) {
        logger.warn(
          { summarizer: summarizerName },
          'bootstrap: configured summarizer sub-agent not found, skipping',
        );
        continue;
      }

      // Verify at least one model in the chain can resolve at boot time.
      const overrideConfig = subagentOverrides[summarizerName];
      const bootModelChain = buildSubAgentModelChain(summarizerAgent, overrideConfig);

      const anyResolvable = await Promise.any(
        bootModelChain.map(async (m) => {
          const r = await modelResolver.resolve(m);
          if (!r.isOk()) throw new Error('not resolvable');
          return true;
        }),
      ).catch(() => false);

      if (!anyResolvable) {
        logger.warn(
          { summarizer: summarizerName },
          'bootstrap: no model in override chain could resolve for summarizer, skipping',
        );
        continue;
      }

      boundSummarizers.set(
        summarizerName,
        createBoundSummarizer(summarizerName, summarizerAgent, overrideConfig, modelResolver),
      );
    }

    // Providers whose summarizers did not resolve: an openai-compatible
    // provider falls back to its own main model, so rotation works without
    // any cost beyond that model. Claude Code and Codex compact their own
    // sessions; they (and Gemini) get no fallback. See summarizer-fallback.ts.
    for (const [providerName, providerConfig] of enabledContextProviders) {
      if (!providerConfig.enabled) continue;
      const summarizer = providerConfig.contextManagement.summarizer;
      if (!summarizer) continue;
      const missing = requiredSummarizers(summarizer).filter((name) => !boundSummarizers.has(name));
      if (missing.length === 0) continue;

      // An explicit subagents.<name> override is the operator's choice, even
      // when it does not resolve: report it rather than replace it.
      const overridden = missing.filter((name) => subagentOverrides[name] !== undefined);
      if (overridden.length > 0) {
        logger.warn(
          { provider: providerName, summarizers: overridden },
          'bootstrap: configured subagents override does not resolve; no main-model fallback replaces it, so context rotation is off for this provider until it is fixed',
        );
      }
      const fallbackCandidates = missing.filter((name) => subagentOverrides[name] === undefined);
      if (fallbackCandidates.length === 0) continue;

      const resolved = resolveProviderFallbackModel(
        providerName,
        providerConfig,
        config.auth.providers ?? {},
      );
      if (!resolved.ok) {
        logger.warn(
          {
            provider: providerName,
            summarizers: fallbackCandidates,
            reason: describeNoFallback(resolved.reason),
          },
          'bootstrap: summarizer unavailable and no main-model fallback; context rotation is off for this provider',
        );
        continue;
      }
      const fallback = resolved.fallback;
      for (const name of fallbackCandidates) {
        const summarizerAgent = mergedAgentMap.get(name);
        if (!summarizerAgent) continue;
        const fallbackOverride: SubAgentChainOverride = {
          model: [
            {
              provider: fallback.modelProvider,
              name: fallback.modelName,
              maxTokens: fallbackMaxTokens(
                summarizerAgent.manifest.model.maxTokens,
                providerConfig.contextWindowTokens,
              ),
              ...(fallback.providerOptions ? { providerOptions: fallback.providerOptions } : {}),
            },
          ],
        };
        boundSummarizers.set(
          providerFallbackSummarizerKey(name, providerName),
          createBoundSummarizer(name, summarizerAgent, fallbackOverride, modelResolver),
        );
        logger.warn(
          {
            provider: providerName,
            summarizer: name,
            model: fallback.modelName,
            ...(fallback.usesResponsesApi ? { api: 'chat-completions' } : {}),
          },
          fallback.usesResponsesApi
            ? `bootstrap: ${name} runs on the provider's main model (fallback) over Chat Completions, although the provider uses the Responses API; set subagents.${name} for a dedicated model`
            : `bootstrap: ${name} runs on the provider's main model (fallback); set subagents.${name} for a dedicated model`,
        );
      }
    }

    const defaultSummarizer =
      boundSummarizers.get('session-summarizer') ?? [...boundSummarizers.values()][0];

    if (defaultSummarizer) {
      contextRoller = new ContextRoller({
        messageRepo: repos.message,
        threadRepo: repos.thread,
        memoryRepo: repos.memory,
        sessionTracker,
        summarizerRun: defaultSummarizer,
        resolveSummarizerRun: (
          name: string,
        ): import('./context-roller.js').SummarizerRunFn | null =>
          boundSummarizers.get(name) ?? null,
        transcriptMaxCharsFor: (observerName: string): number =>
          observerTranscriptMaxChars(config.subagents, observerName),
        logger,
      });

      logger.info(
        { summarizers: [...boundSummarizers.keys()] },
        'bootstrap: context roller initialized',
      );
    } else {
      logger.warn(
        { requestedSummarizers },
        'bootstrap: no configured summarizer sub-agents were available, session rotation disabled',
      );
    }
  }

  // 10. Voice durability and startup reconciliation must run before generic
  // queue crash recovery. Voice queue rows are excluded from the generic
  // reset, so an uncertain provider effect can never be replayed by polling.
  const voiceStore = new DurableVoiceStore(db, repos.queue, new VoiceRepository(db));
  const voiceReconciliation = reconcileVoiceSessions(voiceStore, {
    usdPerMinute: config.voice?.usdPerMinute,
  });
  if (voiceReconciliation.isErr()) {
    await cleanupBootstrapFailure(db, observability, logger);
    return err(
      new DaemonError(
        `Failed to reconcile browser voice state: ${voiceReconciliation.error.message}`,
        voiceReconciliation.error,
      ),
    );
  }
  if (
    voiceReconciliation.value.unknownDelegations.length > 0 ||
    voiceReconciliation.value.skippedDelegations.length > 0
  ) {
    logger.warn(
      {
        unknown: voiceReconciliation.value.unknownDelegations.length,
        skipped: voiceReconciliation.value.skippedDelegations.length,
      },
      'bootstrap: reconciled browser voice state without replay',
    );
  }

  let voicePolicy: VoicePolicy | null = null;
  let voiceAuth: IndexedVoiceAuth | null = null;
  let voiceBackendBridge: DurableVoiceBackendBridge | null = null;
  let voiceOutputSink: VoiceOutputSink | null = null;
  let voiceSessionService: DurableVoiceSessionService | null = null;
  let voiceProvider: OpenAiLiveVoiceProvider | null = null;
  let voiceTransport: BrowserVoiceTransport | null = null;
  let voiceServer: BrowserVoiceServer | null = null;
  let voiceTelemetry: VoiceTelemetry | null = null;
  let voiceChannelId: string | null = null;
  const voiceRuntimeConfig = { current: config };
  const voiceGeneration = { value: 0 };
  const daemonContextRef: {
    current?: Pick<DaemonContext, 'loadedSkills' | 'config'>;
  } = {};
  if (config.voice?.enabled) {
    const voicePersonaName = config.voice.persona ?? config.personas[0]?.name;
    if (!voicePersonaName) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(new DaemonError('voice.persona is required when voice.enabled is true'));
    }
    const loadedVoicePersona = personaLoader.getByName(voicePersonaName);
    if (loadedVoicePersona.isErr() || !loadedVoicePersona.value) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(
          `Voice persona not found: ${voicePersonaName}`,
          loadedVoicePersona.isErr() ? loadedVoicePersona.error : undefined,
        ),
      );
    }
    const voicePersonaRow = repos.persona.findByName(voicePersonaName);
    if (voicePersonaRow.isErr() || !voicePersonaRow.value) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(
          `Voice persona not found: ${voicePersonaName}`,
          voicePersonaRow.isErr() ? voicePersonaRow.error : undefined,
        ),
      );
    }
    const voicePersonaId = voicePersonaRow.value.id;

    const voiceProviderName =
      loadedVoicePersona.value.config.provider ?? config.agentRunner.defaultProvider;
    const voiceProviderEntry = providerRegistry.get(voiceProviderName);
    if (!voiceProviderEntry) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(new DaemonError(`Voice provider "${voiceProviderName}" is not enabled`));
    }
    const voiceAccessToken =
      config.voice.accessToken ??
      config.auth.providers[config.voice.accessTokenRef]?.apiKey ??
      config.auth.apiKey;
    if (!voiceAccessToken) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(new DaemonError('voice.accessToken or its configured auth provider is required'));
    }

    voiceTelemetry = new VoiceTelemetry({ observability });

    const providerTypes = new Map<string, string>();
    for (const [name, providerConfig] of Object.entries(config.agentRunner.providers)) {
      providerTypes.set(name, providerConfig.type ?? name);
    }
    const provenMcpServers = new Set<string>();
    voicePolicy = new VoicePolicy({
      providerTypes,
      provenMcpServers,
    });
    const voiceAuthRepository = new VoiceAuthRepository(db);
    voiceAuth = new IndexedVoiceAuth({
      accessToken: voiceAccessToken,
      ownerId: `voice:${voicePersonaName}`,
      repository: voiceAuthRepository,
    });
    if (voiceAuth.initializationResult.isErr()) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(new DaemonError('Failed to initialize browser voice authentication'));
    }
    const voiceBackendModel = loadedVoicePersona.value.config.model;
    const voiceLiveModel = config.voice.model ?? 'gpt-live-1';
    const captureVoicePolicy = (owner: VoiceOwnerContext): VoiceResult<VoicePolicySnapshot> => {
      const currentConfig = voiceRuntimeConfig.current;
      const personaName = currentConfig.voice?.persona ?? voicePersonaName;
      const currentPersona = personaLoader.getByName(personaName);
      if (currentPersona.isErr()) return err(currentPersona.error);
      if (!currentPersona.value)
        return err(new DaemonError(`Voice persona not found: ${personaName}`));
      const persona = currentPersona.value;
      const currentPersonaRow = repos.persona.findByName(personaName);
      if (currentPersonaRow.isErr()) return err(currentPersonaRow.error);
      if (!currentPersonaRow.value) {
        return err(new DaemonError(`Voice persona not found: ${personaName}`));
      }
      const currentProvider = persona.config.provider ?? currentConfig.agentRunner.defaultProvider;
      const currentModel = persona.config.model;
      const currentProviderEntry = providerRegistry.get(currentProvider);
      if (!currentProviderEntry) {
        return err(new DaemonError(`Voice provider "${currentProvider}" is not enabled`));
      }
      const personaSkills = (daemonContextRef.current?.loadedSkills ?? loadedSkills.value).filter(
        (skill) => persona.config.skills.includes(skill.manifest.name),
      );
      let personaRuntimeContext;
      try {
        personaRuntimeContext = buildPersonaRuntimeContext({
          loadedPersona: persona,
          resolvedSkills: personaSkills,
          skillResolver,
          logger,
        });
      } catch (cause) {
        return err(
          new DaemonError(
            `Failed to resolve voice persona runtime context: ${String(cause)}`,
            cause instanceof Error ? cause : undefined,
          ),
        );
      }
      const allowedMcpServerNames = Object.keys(personaRuntimeContext.mcpServers);
      provenMcpServers.clear();
      for (const serverName of allowedMcpServerNames) provenMcpServers.add(serverName);
      const voiceTools = filterVoiceMcpTools(persona.resolvedCapabilities);
      // Must match the runner's computation exactly: the voice gate compares
      // this snapshot with the run's own tool list.
      const nativeToolsDisabled =
        !personaAllowsNativeTools(persona.config) ||
        hasOAuthMcpAuth(personaRuntimeContext.mcpServers);
      return voicePolicy!.capture({
        generation: voiceGeneration.value,
        ownerId: owner.ownerId,
        personaId: currentPersonaRow.value.id,
        providerName: currentProvider,
        modelName: currentModel,
        voiceName: currentConfig.voice?.voice ?? config.voice.voice,
        capabilityNames: [
          ...persona.resolvedCapabilities.allow,
          ...persona.resolvedCapabilities.requireApproval,
        ],
        allowedToolNames: voiceTools.allowedMcpTools,
        allowedMcpServerNames,
        nativeToolNames: getVoiceNativeToolNames(currentProviderEntry.type, nativeToolsDisabled),
        requireApproval: false,
        loginRevision: owner.loginRevision,
      });
    };
    const currentVoicePolicy = (
      owner: VoiceOwnerContext,
      _session: VoiceSessionRecord,
    ): VoiceResult<VoicePolicySnapshot> => captureVoicePolicy(owner);
    const voiceInstructions = [
      `You are the live speech interface for the Talon persona "${voicePersonaName}".`,
      'Speech role: handle greetings and clarification locally. Delegate substantive tasks, questions, memory, and current data to the Talon backend. Wait for a verified backend result before claiming completion; an acknowledgement is not a completion. Respect backend refusals and uncertainty.',
      'Delegation contract: send admitted transcript context to the selected persona backend, preserve its result, and report only verified outcomes to the speaker.',
      config.voice.instructions,
    ].join('\n\n');
    const liveAuth = config.auth.providers[config.voice.liveApiKeyRef];
    voiceProvider = new OpenAiLiveVoiceProvider({
      apiKey: liveAuth?.apiKey,
      baseUrl: liveAuth?.baseURL,
      maxCharacters: config.voice.maxContextChars,
      telemetry: voiceTelemetry,
      logger,
    });
    voiceTransport = new BrowserVoiceTransport();
    const voiceAdapterSelection = createVoiceAdapterSelection({
      transport: voiceTransport,
      engine: voiceProvider,
    });
    if (voiceAdapterSelection.isErr()) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError('Configured voice transport and engine capabilities are not proven'),
      );
    }
    const voiceCallAdmission = new VoiceCallAdmission(config.voice.maxConcurrentSessions, {
      maxSessionCreations: config.voice.maxSessionCreations,
      sessionCreationWindowMs: config.voice.sessionCreationWindowMs,
    });
    const voiceAuthorization = createVoiceAuthorization({
      resolve: (owner) => voiceAuth!.resolveResult(owner).map((session) => session?.owner),
      revoke: (owner) => {
        const resolved = voiceAuth!.resolveResult(owner);
        if (resolved.isErr()) return err(resolved.error);
        if (!resolved.value) return err(new PolicyError('Voice grant is missing or revoked'));
        return voiceAuth!.revoke(resolved.value);
      },
    });
    const voiceChannel = registerVoiceChannel(
      {
        channelRepo: repos.channel,
        bindingRepo: repos.binding,
        personaId: voicePersonaId,
        logger,
      },
      BROWSER_VOICE_CHANNEL_NAME,
    );
    if (voiceChannel.isErr()) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(`Failed to register browser voice channel: ${voiceChannel.error.message}`),
      );
    }
    voiceChannelId = voiceChannel.value;
    const voiceExecutionGate = (input: VoiceExecutionGateInput): VoiceResult<void> => {
      if (!voiceAuth!.resolve(input.owner)) {
        return err(new PolicyError('Voice login is no longer active'));
      }
      const sessionResult = voiceStore.findSession(input.request.sessionId);
      if (sessionResult.isErr()) return err(sessionResult.error);
      if (!sessionResult.value) return err(new PolicyError('Voice session was not found'));
      const current = captureVoicePolicy(input.owner);
      if (current.isErr()) return err(current.error);
      const eligible = voicePolicy!.checkExecution({
        session: sessionResult.value,
        admitted: input.request.policy,
        current: current.value,
        now: Date.now(),
      });
      if (eligible.isErr()) return err(eligible.error);
      if (!eligible.value.eligible) {
        return err(
          new PolicyError(`Voice execution denied: ${eligible.value.reason ?? 'policy_changed'}`),
        );
      }
      return ok(undefined);
    };
    voiceBackendBridge = new DurableVoiceBackendBridge(voiceStore, repos.queue, {
      executionGate: voiceExecutionGate,
      telemetry: voiceTelemetry,
      logger,
    });
    voiceOutputSink = new VoiceOutputSink(
      voiceStore,
      (result) => {
        voiceBackendBridge?.notifyResult(result);
      },
      { telemetry: voiceTelemetry },
    );
    voiceSessionService = new DurableVoiceSessionService({
      store: voiceStore,
      provider: voiceProvider,
      transport: voiceTransport,
      backendBridge: voiceBackendBridge,
      policy: voicePolicy,
      threadRepository: repos.thread,
      messageRepository: repos.message,
      channelId: voiceChannel.value,
      personaId: voicePersonaId,
      providerName: voiceProviderName,
      modelName: voiceBackendModel,
      liveModelName: voiceLiveModel,
      instructions: voiceInstructions,
      voiceName: config.voice.voice,
      generation: (): number => voiceGeneration.value,
      capturePolicy: captureVoicePolicy,
      currentPolicy: currentVoicePolicy,
      isOwnerActive: (owner): boolean => voiceAuth?.resolve(owner) !== undefined,
      authorization: voiceAuthorization,
      adapterSelection: voiceAdapterSelection.value,
      callAdmission: voiceCallAdmission,
      maxSessionLifetimeMs: config.voice.maxSessionLifetimeMs,
      maxContextChars: config.voice.maxContextChars,
      usdPerMinute: config.voice.usdPerMinute,
      telemetry: voiceTelemetry,
      logger,
    });
    const publicOrigins = [...config.voice.allowedOrigins];
    if (config.voice.publicHost) publicOrigins.push(`https://${config.voice.publicHost}`);
    voiceServer = new BrowserVoiceServer(
      {
        accessToken: voiceAccessToken,
        host: config.voice.host,
        port: config.voice.port,
        staticDirectory: join(import.meta.dirname, '../voice/web'),
        allowedOrigins: publicOrigins.length > 0 ? publicOrigins : undefined,
        allowedTransportTypes: config.voice.allowedTransportTypes,
        maxConcurrentSessions: config.voice.maxConcurrentSessions,
        maxSessionCreations: config.voice.maxSessionCreations,
        sessionCreationWindowMs: config.voice.sessionCreationWindowMs,
        heartbeatIntervalMs: config.voice.heartbeatIntervalMs,
      },
      { sessionService: voiceSessionService, auth: voiceAuth, telemetry: voiceTelemetry, logger },
    );
    logger.info(
      { persona: voicePersonaName, provider: voiceProviderName },
      'bootstrap: browser voice runtime initialized',
    );
  }

  // 11. Generic recovery follows voice reconciliation and excludes voice rows.
  recoverFromCrash(repos.queue, logger);

  // 12. Channel registry
  const channelRegistry = new ChannelRegistry(logger);

  // 13. Queue manager. Voice rows must claim through the durable bridge.
  const queueDiagnosticResolver = createQueueDiagnosticResolver(repos.thread, repos.channel);
  const queueManager = new QueueManager(
    repos.queue,
    repos.thread,
    config.queue,
    logger,
    voiceBackendBridge?.claimQueueItem.bind(voiceBackendBridge),
    queueDiagnosticResolver,
  );

  // 12a. Image ingestion coordinator + recovery/retention lifecycle.
  // The coordinator re-resolves pending admissions against the original
  // durable admission clock; the lifecycle drives it at startup (via the
  // daemon orchestrator) and at most every 60 seconds, then expires and
  // cleans up owned content. Neither is started here.
  const imageIngestionCoordinator = new ImageIngestionCoordinator({
    messageRepo: repos.message,
    imageRepo: repos.image,
    ingestionRepo: repos.imageIngestion,
    queueManager,
    store: imageStore,
    threadRepo: repos.thread,
    channelRepo: repos.channel,
    imagesConfig: config.images,
    logger,
  });
  const imageLifecycle = new ImageLifecycleManager({
    coordinator: imageIngestionCoordinator,
    imageRepo: repos.image,
    store: imageStore,
    dataDir,
    auditStore,
    logger,
  });

  let executionEnvManager: ExecutionEnvManager | null = null;
  if (config.sprites.enabled) {
    executionEnvManager = new ExecutionEnvManager({
      repository: repos.executionEnv,
      checkpointRepository: repos.executionEnvCheckpoint,
      client: new SpritesClient(config.sprites),
      defaultWorkingDirectory: config.sprites.workingDirectory,
      defaultBaseSnapshot: config.sprites.defaultBaseSnapshot,
      defaultAutoDestroy: config.sprites.autoDestroyOnCompletion,
      defaultExecTimeoutMs: config.sprites.execTimeoutMs,
      defaultResourceLimits: config.sprites.resourceLimits,
      logger,
    });
    await executionEnvManager.recoverOrphanedEnvironments();
  }

  // 13. Background agent manager
  let backgroundAgentManager: BackgroundAgentManager | null = null;
  if (config.backgroundAgent.enabled) {
    backgroundAgentManager = new BackgroundAgentManager({
      repository: repos.backgroundTask,
      queueManager,
      maxConcurrent: config.backgroundAgent.maxConcurrent,
      defaultTimeoutMinutes: config.backgroundAgent.defaultTimeoutMinutes,
      defaultProvider: config.backgroundAgent.defaultProvider,
      providerRegistry: backgroundProviderRegistry,
      executionEnvManager,
      hostToolsSocketPath: resolve(join(dataDir, 'host-tools.sock')),
      // Share the same token store the foreground path uses so an
      // `talonctl auth-mcp` run unlocks Glean (etc.) for both run
      // types — without this, background runs receive raw
      // `auth: { kind: 'oauth2' }` entries and the MCP server 401s.
      oauthTokenStore,
      threadRepository: repos.thread,
      channelRepository: repos.channel,
      logger,
      observability,
    });
    await backgroundAgentManager.recoverOrphanedTasks();
  }

  // 14. Scheduler
  // Heal any legacy schedules (pre-dedicated-thread-model, PR #201) before
  // the scheduler starts ticking so the first fire after upgrade delivers
  // via the canonical dedicated-thread + origin-external-id path.
  migrateLegacySchedules({
    scheduleRepo: repos.schedule,
    threadRepo: repos.thread,
    channelRepo: repos.channel,
    personaRepo: repos.persona,
    logger,
  });
  const scheduler = new Scheduler(
    repos.schedule,
    queueManager,
    personaLoader,
    config.scheduler,
    logger,
  );

  // 15. Message pipeline and channel registration
  // The pipeline receives the ingestion coordinator so image-bearing inbound
  // events admit durable Images; text-only events take the exact same path
  // as before.
  const router = new ChannelRouter(repos.binding, logger);
  // In-flight runs and `/stop`: the registry outlives AgentRunner rebuilds,
  // and the pipeline answers `/stop` before a message is queued.
  const runRegistry = new RunRegistry();
  const runStopService = new RunStopService({
    registry: runRegistry,
    auditLogger,
    logger,
    // Created below (step 16); only read when a stop request arrives.
    getA2ATaskMapper: (): A2ATaskMapper | null => a2aTaskMapper,
  });
  let liveConfig = (): TalondConfig => config;
  const runSteering = new RunSteeringService({
    registry: runRegistry,
    logger,
    // Read per message from the live context once it exists (step 17), so a
    // hot reload of agentRunner.steering applies.
    isEnabled: (): boolean => liveConfig().agentRunner.steering !== false,
    // A lookup failure (null) refuses steering; the message then just queues.
    olderWaitingItems: (threadId: string, queueItemId: string): string[] | null => {
      const result = repos.queue.findOlderWaiting(threadId, queueItemId);
      if (result.isOk()) return result.value;
      logger.warn(
        { threadId, queueItemId, err: result.error.message },
        'run-steering: queue lookup failed; message stays queued',
      );
      return null;
    },
  });
  const inboundCommands = new InboundCommandChain([
    new StopCommandHandler({ stopService: runStopService, channelRegistry, logger }),
  ]);
  const messagePipeline = new MessagePipeline(
    repos.message,
    repos.thread,
    repos.channel,
    queueManager,
    router,
    auditLogger,
    logger,
    imageIngestionCoordinator,
    repos.messageRef,
    inboundCommands,
    runSteering,
  );

  registerChannels(config, channelRegistry, {
    channelRepo: repos.channel,
    bindingRepo: repos.binding,
    personaRepo: repos.persona,
    messagePipeline,
    logger,
    threadRepo: repos.thread,
    messageRepo: repos.message,
    runRepo: repos.run,
    isPersonaLoaded: (name) => {
      const result = personaLoader.getByName(name);
      return result.isOk() && result.value !== undefined;
    },
    auditLogger,
  });
  if (voiceSessionService && voiceChannelId) {
    const voiceConnector = registerVoiceConnector({
      channelRegistry,
      channelRepo: repos.channel,
      threadRepository: repos.thread,
      sessionService: voiceSessionService,
      logger,
    });
    if (voiceConnector.isErr()) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(
          `Failed to register browser voice connector: ${voiceConnector.error.message}`,
        ),
      );
    }
  }

  // 16. A2A server (internal-only, no port binding in M1)
  const loadedPersonaList = personaLoadResult.value;
  const a2aCardRegistry = buildAgentCardRegistry(loadedPersonaList);
  const a2aTaskMapper = new A2ATaskMapper(
    repos.a2aTask,
    repos.queue,
    repos.thread,
    repos.persona,
    a2aCardRegistry,
    logger,
    config.a2a,
  );
  const a2aServer = new A2AServer(a2aCardRegistry, a2aTaskMapper, logger);
  logger.info({ personas: [...a2aCardRegistry.keys()] }, 'bootstrap: A2A server initialized');

  // 17. Host tools bridge (needs a partial context to construct)
  // We build the context object first, then create the bridge and attach it.
  // Two-phase init: HostToolsBridge needs ctx, but ctx needs hostToolsBridge.
  // Build a partial context first, then fill in the bridge field.
  const partialCtx = {
    db,
    config,
    configPath,
    dataDir,
    repos,
    channelRegistry,
    queueManager,
    scheduler,
    personaLoader,
    sessionTracker,
    threadWorkspace,
    auditLogger,
    skillResolver,
    loadedSkills: loadedSkills.value,
    toolInstructions,
    messagePipeline,
    observability,
    subAgentRunner,
    providerRegistry,
    backgroundProviderRegistry,
    backgroundAgentManager,
    executionEnvManager,
    contextRoller,
    contextAssembler,
    oauthTokenStore,
    logger,
    a2aServer,
    a2aTaskMapper,
    runRegistry,
    runStopService,
    voiceStore,
    voicePolicy,
    voiceAuth,
    voiceBackendBridge,
    voiceOutputSink,
    voiceSessionService,
    voiceProvider,
    voiceTransport,
    voiceServer,
    voiceTelemetry,
    voiceRuntimeConfig,
    voiceGeneration,
    a2aCardRegistry,
    imageStore,
    imageIngestionCoordinator,
    imageAccess,
    imageLifecycle,
    imageContextSource,
  } as Omit<DaemonContext, 'hostToolsBridge'> & { hostToolsBridge?: HostToolsBridge };

  const hostToolsBridge = new HostToolsBridge(
    partialCtx as DaemonContext,
    {
      images: imageLookupAccess,
      findings: findingRepository,
    },
    builtinProfiles,
  );
  backgroundAgentManager?.setHostToolsBridge(hostToolsBridge);
  partialCtx.hostToolsBridge = hostToolsBridge;
  hostToolsBridge.setScriptGuide(scriptGuide);

  // 18. Talon scripts (off by default). The `scripts` section is fixed for the
  // life of the process: the broker allowlist and the scripts root are built
  // here one time. With the section off nothing below runs and the pipeline
  // and the scheduler behave exactly as before.
  let scriptService: ScriptService | null = null;
  let scriptDockerMode: ScriptDockerMode = 'unknown';
  if (config.scripts?.enabled === true) {
    const scriptRuntime = buildScriptRuntime({
      config: config.scripts,
      db,
      personaRepo: repos.persona,
      threadRepo: repos.thread,
      channelRepo: repos.channel,
      channelRegistry,
      auditLogger,
      applyScheduleChange: (input) => hostToolsBridge.applyScriptScheduleChange(input),
      provider: {
        hostTools: hostToolsBridge,
        personaLoader,
        skillResolver,
        loadedSkills: () => daemonContextRef.current?.loadedSkills ?? loadedSkills.value,
        config: () => daemonContextRef.current?.config ?? config,
        tokenStore: oauthTokenStore,
      },
      logger,
    });
    if (scriptRuntime.isErr()) {
      await cleanupBootstrapFailure(db, observability, logger);
      return err(
        new DaemonError(`Failed to start the script runtime: ${scriptRuntime.error.message}`),
      );
    }
    scriptService = scriptRuntime.value;
    hostToolsBridge.setScriptService(scriptService);
    await reapScriptContainers(config.scripts, logger);
    scriptDockerMode = await checkScriptDockerRootless(config.scripts, logger);
    const nativeToolsWarning = nativeToolsWithScriptsWarning(config, scriptDockerMode);
    if (nativeToolsWarning) {
      logger.warn(
        { personas: nativeToolsWarning.personas, dockerSocket: nativeToolsWarning.dockerSocket },
        nativeToolsWarning.message,
      );
    }
    const service = scriptService;
    messagePipeline.setInboundCommandHandler(
      {
        matches: (event) => service.matchesInbound(event),
        handle: (event) => service.handleInbound(event),
        quoteHoldsCode: (event, text) => service.quoteHoldsApprovalCode(event, text),
      },
      createChannelSender(channelRegistry),
    );
    scheduler.setScriptRunner(service);
    logger.info('bootstrap: script runtime ready');
  }
  (partialCtx as { scriptService?: ScriptService | null }).scriptService = scriptService;
  (partialCtx as { scriptDockerMode?: ScriptDockerMode }).scriptDockerMode = scriptDockerMode;

  const ctx = partialCtx as DaemonContext;
  liveConfig = (): TalondConfig => ctx.config;
  daemonContextRef.current = ctx;

  logger.info('bootstrap: context ready');

  return ok(ctx);
}

async function cleanupBootstrapFailure(
  db: import('better-sqlite3').Database,
  observability: ObservabilityService,
  logger: pino.Logger,
): Promise<void> {
  try {
    await observability.shutdown();
  } catch (error) {
    logger.warn(
      { err: error },
      'bootstrap: failed to shut down observability after bootstrap error',
    );
  }

  db.close();
}
