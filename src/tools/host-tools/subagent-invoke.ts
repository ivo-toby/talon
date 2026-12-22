/**
 * Host-side tool: subagent.invoke
 *
 * Delegates a task to a specialized sub-agent that runs a single-turn LLM call
 * with a cheap model and returns structured results. The tool is gated by the
 * `subagent.invoke` capability.
 */

import type pino from 'pino';
import type { ToolManifest, ToolCallResult } from '../tool-types.js';
import type { ToolExecutionContext } from './channel-send.js';
import { resolveMemoryScope, type MemoryScope } from './memory-scope.js';
import type { SubAgentRunner } from '../../subagents/subagent-runner.js';
import type { PersonaLoader } from '../../personas/persona-loader.js';
import type { PersonaRepository } from '../../core/database/repositories/persona-repository.js';
import { VISION_INPUT_FORMAT } from '../../subagents/vision-input-format.js';
import { normalizeSubAgentInput } from './subagent-input.js';
import { isVoiceObservationContext } from '../../observability/langfuse/voice-observation.js';

/** Arguments accepted by the subagent.invoke tool. */
export interface SubAgentInvokeArgs {
  /** Name of the sub-agent to invoke (must match a loaded sub-agent definition). */
  name: string;
  /**
   * Input payload forwarded to the sub-agent's run function. Models also send
   * a JSON string or top-level vision fields (`subagent-input.ts`).
   */
  input?: Record<string, unknown>;
  /**
   * Memory the memory sub-agents (memory-groomer, memory-retriever) work on:
   * `thread` (default) is this run's thread; `conversation` is, for a
   * schedule run, the chat it was created in (`memory-scope.ts`).
   */
  scope?: MemoryScope;
}

/**
 * Handler class for the subagent.invoke host tool.
 *
 * Resolves the calling persona's config (to obtain the sub-agent assignment
 * list and resolved capabilities), then delegates to SubAgentRunner.execute()
 * which performs validation, model resolution, and sub-agent execution.
 */
export class SubAgentInvokeHandler {
  /** Static manifest describing the tool. */
  static readonly manifest: ToolManifest = {
    name: 'subagent.invoke',
    description:
      'Delegates a task to a specialized sub-agent that runs a single-turn LLM call with a cheap model and returns structured results.',
    capabilities: ['subagent.invoke'],
    executionLocation: 'host',
  };

  constructor(
    private readonly deps: {
      runner: SubAgentRunner;
      personaLoader: PersonaLoader;
      personaRepository: PersonaRepository;
      logger: pino.Logger;
    },
  ) {}

  /**
   * Execute the subagent.invoke tool.
   *
   * @param args    - Validated tool arguments (name + optional input).
   * @param context - Execution context (runId, threadId, personaId).
   * @returns ToolCallResult with status 'success' or 'error'.
   */
  async execute(args: SubAgentInvokeArgs, context: ToolExecutionContext): Promise<ToolCallResult> {
    const requestId = context.requestId ?? 'unknown';
    const voiceObservation = isVoiceObservationContext(context.voiceObservation)
      ? context.voiceObservation
      : undefined;

    // Validate required args
    if (!args.name || typeof args.name !== 'string' || args.name.trim() === '') {
      return {
        requestId,
        tool: 'subagent.invoke',
        status: 'error',
        error: 'Missing required field: name',
      };
    }

    // Resolve persona from DB to get its name
    const personaRowResult = this.deps.personaRepository.findById(context.personaId);
    if (personaRowResult.isErr() || personaRowResult.value === null) {
      return {
        requestId,
        tool: 'subagent.invoke',
        status: 'error',
        error: `Persona not found: ${context.personaId}`,
      };
    }

    // Load the full persona (config + resolved capabilities)
    const loadedResult = this.deps.personaLoader.getByName(personaRowResult.value.name);
    if (loadedResult.isErr() || loadedResult.value === undefined) {
      return {
        requestId,
        tool: 'subagent.invoke',
        status: 'error',
        error: `Loaded persona not found: ${personaRowResult.value.name}`,
      };
    }

    const loadedPersona = loadedResult.value;

    const scoped = resolveMemoryScope(context, args.scope);
    if (!scoped.ok) {
      return {
        requestId,
        tool: 'subagent.invoke',
        status: 'error',
        error: `subagent.invoke: ${scoped.error}`,
      };
    }
    const memoryThreadId = scoped.threadId;

    const personaSubagents = loadedPersona.config.subagents ?? [];
    const normalized = normalizeSubAgentInput({ ...args });
    // Payload-free: the name is model-authored text until it matches an assignment.
    const callShape = {
      runId: context.runId,
      threadId: context.threadId,
      subagent: personaSubagents.includes(args.name) ? args.name : 'unassigned',
      inputShape: normalized.shape,
      normalized: normalized.ok && normalized.normalized,
    };
    if (!normalized.ok) {
      this.deps.logger.warn(callShape, 'subagent.invoke: input rejected');
      const expected = args.name === 'vision' ? ` Expected: ${VISION_INPUT_FORMAT}` : '';
      return {
        requestId,
        tool: 'subagent.invoke',
        status: 'error',
        error: `subagent.invoke: ${normalized.error}${expected}`,
      };
    }
    this.deps.logger.info(callShape, 'subagent.invoke: input received');

    // Delegate to the sub-agent runner. `runId` comes from the trusted host
    // execution context only — never from model-authored tool arguments.
    const result = await this.deps.runner.execute(args.name, normalized.input, {
      threadId: context.threadId,
      ...(memoryThreadId !== context.threadId ? { memoryThreadId } : {}),
      personaId: context.personaId,
      runId: context.runId,
      personaSubagents,
      personaCapabilities: loadedPersona.resolvedCapabilities,
      traceparent: context.traceparent,
      voiceObservation,
    });

    if (result.isErr()) {
      return {
        requestId,
        tool: 'subagent.invoke',
        status: 'error',
        error: voiceObservation ? 'subagent.invoke failed' : result.error.message,
      };
    }

    return {
      requestId,
      tool: 'subagent.invoke',
      status: 'success',
      result: result.value,
    };
  }
}
