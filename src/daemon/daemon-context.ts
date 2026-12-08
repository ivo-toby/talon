/**
 * DaemonContext — fully-initialized runtime state for the daemon.
 *
 * Built once by DaemonBootstrap.bootstrap(). All fields are non-null
 * and readonly, eliminating the defensive null checks that plagued
 * the monolithic TalondDaemon class.
 *
 * Passed by reference to AgentRunner and other subsystems that need
 * access to shared daemon state.
 */

import type { RunRegistry } from './run-registry.js';
import type { RunStopService } from './run-stop.js';
import type pino from 'pino';
import type Database from 'better-sqlite3';
import type { AgentRunnerProviderConfig, TalondConfig } from '../core/config/config-types.js';
import type {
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
} from '../core/database/repositories/index.js';
import type { ChannelRegistry } from '../channels/channel-registry.js';
import type { QueueManager } from '../queue/queue-manager.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import type { PersonaLoader } from '../personas/persona-loader.js';
import type { SessionTracker } from '../sandbox/session-tracker.js';
import type { ThreadWorkspace } from '../memory/thread-workspace.js';
import type { AuditLogger } from '../core/logging/audit-logger.js';
import type { LoadedSkill } from '../skills/skill-types.js';
import type { SkillResolver } from '../skills/skill-resolver.js';
import type { MessagePipeline } from '../pipeline/message-pipeline.js';
import type { HostToolsBridge } from '../tools/host-tools-bridge.js';
import type { SubAgentRunner } from '../subagents/subagent-runner.js';
import type { BackgroundAgentManager } from '../subagents/background/background-agent-manager.js';
import type { ExecutionEnvManager } from '../execution-env/execution-env-manager.js';
import type { ProviderRegistry } from '../providers/provider-registry.js';
import type { ContextRoller } from './context-roller.js';
import type { ContextAssembler, ImageContextSource } from './context-assembler.js';
import type { ObservabilityService } from '../observability/langfuse/observability-types.js';
import type { A2AServer } from '../a2a/a2a-server.js';
import type { A2ATaskMapper } from '../a2a/a2a-task-mapper.js';
import type { A2AAgentCard } from '../a2a/a2a-types.js';
import type { OAuthTokenStore } from '../auth/oauth-token-store.js';
import type { DurableVoiceStore } from '../voice/voice-store.js';
import type { DurableVoiceBackendBridge } from '../voice/voice-backend-bridge.js';
import type { VoiceOutputSink } from '../voice/voice-output-sink.js';
import type { VoicePolicy } from '../voice/voice-policy.js';
import type { DurableVoiceSessionService, IndexedVoiceAuth } from '../voice/voice-session-service.js';
import type { LiveVoiceProvider, VoiceTransport } from '../voice/voice-types.js';
import type { BrowserVoiceServer } from '../voice/transports/browser/browser-server.js';
import type { VoiceTelemetry } from '../voice/voice-telemetry.js';
import type { ImageStore } from '../images/image-store.js';
import type { ImageIngestionCoordinator } from '../images/image-ingestion.js';
import type { ImageAccess } from '../images/image-types.js';
import type { ImageLifecycleManager } from '../images/image-lifecycle.js';
import type { ScriptService } from '../scripts/service.js';
import type { ScriptDockerMode } from '../scripts/host-safety.js';

// ---------------------------------------------------------------------------
// Repository bundle
// ---------------------------------------------------------------------------

/** All database repositories, grouped for clean dependency passing. */
export interface DaemonRepos {
  readonly queue: QueueRepository;
  readonly thread: ThreadRepository;
  readonly channel: ChannelRepository;
  readonly persona: PersonaRepository;
  readonly backgroundTask: BackgroundTaskRepository;
  readonly executionEnv: ExecutionEnvRepository;
  readonly executionEnvCheckpoint: ExecutionEnvCheckpointRepository;
  readonly schedule: ScheduleRepository;
  readonly audit: AuditRepository;
  readonly message: MessageRepository;
  readonly run: RunRepository;
  readonly binding: BindingRepository;
  readonly memory: MemoryRepository;
  readonly a2aTask: A2ATaskRepository;
  readonly image: ImageRepository;
  readonly imageIngestion: ImageIngestionRepository;
  /**
   * Message ledger for native replies and reactions. Optional so contexts
   * built without it keep working: replies and reactions then degrade to
   * plain sends and are never resolved.
   */
  readonly messageRef?: MessageRefRepository;
}

// ---------------------------------------------------------------------------
// DaemonContext
// ---------------------------------------------------------------------------

/**
 * Immutable runtime context populated during bootstrap.
 *
 * Most fields are guaranteed non-null. If bootstrap fails, no context
 * is created — the daemon never enters 'running' state.
 *
 * Exceptions: `a2aServer` and `a2aTaskMapper` are nullable — they are only
 * populated when the A2A feature is enabled in config. Callers must null-check
 * these fields before use.
 */
export interface DaemonContext {
  readonly db: Database.Database;
  readonly config: TalondConfig;
  readonly configPath: string;
  readonly dataDir: string;
  readonly repos: DaemonRepos;
  readonly channelRegistry: ChannelRegistry;
  readonly queueManager: QueueManager;
  readonly scheduler: Scheduler;
  readonly personaLoader: PersonaLoader;
  readonly sessionTracker: SessionTracker;
  readonly threadWorkspace: ThreadWorkspace;
  readonly auditLogger: AuditLogger;
  readonly skillResolver: SkillResolver;
  readonly loadedSkills: LoadedSkill[];
  readonly messagePipeline: MessagePipeline;
  readonly observability: ObservabilityService;
  readonly hostToolsBridge: HostToolsBridge;
  readonly oauthTokenStore: OAuthTokenStore;
  readonly providerRegistry: ProviderRegistry<AgentRunnerProviderConfig>;
  readonly backgroundProviderRegistry: ProviderRegistry;
  readonly subAgentRunner: SubAgentRunner | null;
  readonly backgroundAgentManager: BackgroundAgentManager | null;
  readonly executionEnvManager: ExecutionEnvManager | null;
  readonly contextRoller: ContextRoller | null;
  readonly contextAssembler: ContextAssembler;
  readonly logger: pino.Logger;
  readonly toolInstructions: Map<string, string>;
  readonly a2aServer: A2AServer | null;
  readonly a2aTaskMapper: A2ATaskMapper | null;
  /** In-flight runs and their abort switches; shared across AgentRunner rebuilds. */
  readonly runRegistry: RunRegistry;
  /** Stops in-flight runs (`/stop`, `talonctl run cancel`). */
  readonly runStopService: RunStopService;
  /** Optional browservoice runtime; absent when config.voice.enabled is false. */
  readonly voiceStore: DurableVoiceStore | null;
  readonly voicePolicy: VoicePolicy | null;
  readonly voiceAuth: IndexedVoiceAuth | null;
  readonly voiceBackendBridge: DurableVoiceBackendBridge | null;
  readonly voiceOutputSink: VoiceOutputSink | null;
  readonly voiceSessionService: DurableVoiceSessionService | null;
  readonly voiceProvider: LiveVoiceProvider | null;
  readonly voiceTransport: VoiceTransport | null;
  readonly voiceServer: BrowserVoiceServer | null;
  readonly voiceTelemetry: VoiceTelemetry | null;
  readonly voiceRuntimeConfig?: { current: TalondConfig };
  readonly voiceGeneration?: { value: number };
  /**
   * Agent-card registry shared by the A2A server and mapper. Rebuilt IN PLACE
   * (clear + repopulate) on hot reload so new personas become routable.
   */
  readonly a2aCardRegistry?: Map<string, A2AAgentCard>;
  // Durable image subsystem (TASK-010): store, ingestion coordinator,
  // the ImageAccess port implementation, and the startup/periodic
  // recovery + retention lifecycle.
  readonly imageStore: ImageStore;
  readonly imageIngestionCoordinator: ImageIngestionCoordinator;
  readonly imageAccess: ImageAccess;
  readonly imageLifecycle: ImageLifecycleManager;
  /**
   * Refreshed Image/Finding reads for ADR-0002 context replay (live
   * descriptors, thread inventory, canonical Findings). Passed to AgentRunner
   * at construction; ContextRoller receives it per rotation call.
   */
  readonly imageContextSource: ImageContextSource;
  /**
   * Talon scripts. Null when `scripts.enabled` is false. Optional so contexts
   * built without it (tests) keep working.
   */
  readonly scriptService?: ScriptService | null;
  /**
   * What the start-up rootless check found about the scripts Docker daemon.
   * The reload warning uses it. Absent when scripts are off.
   */
  readonly scriptDockerMode?: ScriptDockerMode;
}
