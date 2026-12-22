import { describe, it, expect, vi } from 'vitest';
import { SubAgentInvokeHandler } from '../../../src/tools/host-tools/subagent-invoke.js';
import { ok, err } from 'neverthrow';
import { ToolError } from '../../../src/core/errors/index.js';
import { createVoiceObservationContext } from '../../../src/observability/langfuse/voice-observation.js';

const makeLogger = () =>
  ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  }) as any;

describe('SubAgentInvokeHandler', () => {
  it('has correct manifest', () => {
    expect(SubAgentInvokeHandler.manifest.name).toBe('subagent.invoke');
    expect(SubAgentInvokeHandler.manifest.capabilities).toContain('subagent.invoke');
    expect(SubAgentInvokeHandler.manifest.executionLocation).toBe('host');
  });

  it('delegates to runner and returns success result', async () => {
    const execute = vi.fn().mockResolvedValue(ok({ summary: 'Done', data: { key: 'value' } }));
    const voiceObservation = createVoiceObservationContext({
      callId: 'voice-call-1',
      runId: 'r1',
      threadId: 't1',
    });
    const handler = new SubAgentInvokeHandler({
      runner: {
        execute,
      } as any,
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { subagents: ['test-agent'] },
            resolvedCapabilities: { allow: ['subagent.invoke'], requireApproval: [] },
          }),
        ),
      } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'bot' })) } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: 'test-agent', input: { query: 'hello' } },
      {
        runId: 'r1',
        threadId: 't1',
        personaId: 'p1',
        traceparent: '00-trace-parent-01',
        voiceObservation,
      },
    );

    expect(result.status).toBe('success');
    expect(result.result).toEqual({ summary: 'Done', data: { key: 'value' } });
    expect(execute).toHaveBeenCalledWith(
      'test-agent',
      { query: 'hello' },
      expect.objectContaining({
        threadId: 't1',
        personaId: 'p1',
        runId: 'r1',
        traceparent: '00-trace-parent-01',
        voiceObservation,
      }),
    );
  });

  it('passes only the trusted runId from the tool context, never one from model-authored input', async () => {
    const execute = vi.fn().mockResolvedValue(ok({ summary: 'Done' }));
    const handler = new SubAgentInvokeHandler({
      runner: { execute } as any,
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { subagents: ['test-agent'] },
            resolvedCapabilities: { allow: ['subagent.invoke'], requireApproval: [] },
          }),
        ),
      } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'bot' })) } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: 'test-agent', input: { runId: 'model-authored-run' } },
      { runId: 'trusted-run-7', threadId: 't1', personaId: 'p1' },
    );

    expect(result.status).toBe('success');
    const invokeCtx = execute.mock.calls[0][2];
    expect(invokeCtx.runId).toBe('trusted-run-7');
    // The model-authored value stays inside the opaque input payload and is
    // never promoted to the invoke context's run identity.
    expect(execute.mock.calls[0][1]).toEqual({ runId: 'model-authored-run' });
  });

  it('hands the origin conversation to the sub-agent only for scope "conversation"', async () => {
    const execute = vi.fn().mockResolvedValue(ok({ summary: 'Done' }));
    const handler = new SubAgentInvokeHandler({
      runner: { execute } as any,
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { subagents: ['memory-groomer'] },
            resolvedCapabilities: { allow: ['subagent.invoke'], requireApproval: [] },
          }),
        ),
      } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'bot' })) } as any,
      logger: makeLogger(),
    });

    const scheduleRun = {
      runId: 'run-1',
      threadId: 'schedule-thread',
      personaId: 'p1',
      originThreadId: 'chat-thread',
      scheduleRun: true,
    };
    await handler.execute({ name: 'memory-groomer', input: {}, scope: 'conversation' }, scheduleRun);
    await handler.execute({ name: 'memory-groomer', input: {} }, scheduleRun);
    const noOrigin = await handler.execute(
      { name: 'memory-groomer', input: {}, scope: 'conversation' },
      { runId: 'run-3', threadId: 'schedule-thread', personaId: 'p1', scheduleRun: true },
    );

    // Run provenance stays on the run's own thread.
    expect(execute.mock.calls[0][2]).toEqual(
      expect.objectContaining({ threadId: 'schedule-thread', memoryThreadId: 'chat-thread' }),
    );
    // Default scope: the schedule's own memory.
    expect(execute.mock.calls[1][2]).not.toHaveProperty('memoryThreadId');
    expect(noOrigin.status).toBe('error');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('returns error when runner rejects', async () => {
    const handler = new SubAgentInvokeHandler({
      runner: {
        execute: vi.fn().mockResolvedValue(err(new ToolError('Sub-agent "x" not found'))),
      } as any,
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { subagents: ['x'] },
            resolvedCapabilities: { allow: ['subagent.invoke'], requireApproval: [] },
          }),
        ),
      } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'bot' })) } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: 'x', input: {} },
      { runId: 'r1', threadId: 't1', personaId: 'p1' },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('not found');
  });

  it('redacts runner errors for trusted voice descendants', async () => {
    const rejectedName = 'regex-safe-rejected-subagent-name';
    const handler = new SubAgentInvokeHandler({
      runner: {
        execute: vi
          .fn()
          .mockResolvedValue(err(new ToolError(`Unknown sub-agent "${rejectedName}"`))),
      } as any,
      personaLoader: {
        getByName: vi.fn().mockReturnValue(
          ok({
            config: { subagents: [] },
            resolvedCapabilities: { allow: ['subagent.invoke'], requireApproval: [] },
          }),
        ),
      } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'bot' })) } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: rejectedName, input: {} },
      {
        runId: 'voice-run',
        threadId: 'voice-thread',
        personaId: 'p1',
        voiceObservation: createVoiceObservationContext({
          callId: 'voice-call',
          runId: 'voice-run',
          threadId: 'voice-thread',
        }),
      },
    );

    expect(result).toEqual({
      requestId: 'unknown',
      tool: 'subagent.invoke',
      status: 'error',
      error: 'subagent.invoke failed',
    });
    expect(JSON.stringify(result)).not.toContain(rejectedName);
  });

  it('returns error when name is whitespace-only', async () => {
    const handler = new SubAgentInvokeHandler({
      runner: { execute: vi.fn() } as any,
      personaLoader: { getByName: vi.fn() } as any,
      personaRepository: { findById: vi.fn() } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: '   ' },
      { runId: 'r1', threadId: 't1', personaId: 'p1' },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('name');
  });

  it('returns error when name is missing', async () => {
    const handler = new SubAgentInvokeHandler({
      runner: { execute: vi.fn() } as any,
      personaLoader: { getByName: vi.fn() } as any,
      personaRepository: { findById: vi.fn() } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute({ input: {} } as any, {
      runId: 'r1',
      threadId: 't1',
      personaId: 'p1',
    });

    expect(result.status).toBe('error');
    expect(result.error).toContain('name');
  });

  it('returns error when persona not found in DB', async () => {
    const handler = new SubAgentInvokeHandler({
      runner: { execute: vi.fn() } as any,
      personaLoader: { getByName: vi.fn() } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok(null)) } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: 'test' },
      { runId: 'r1', threadId: 't1', personaId: 'p1' },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('Persona not found');
  });

  it('returns error when loaded persona not found in cache', async () => {
    const handler = new SubAgentInvokeHandler({
      runner: { execute: vi.fn() } as any,
      personaLoader: { getByName: vi.fn().mockReturnValue(ok(undefined)) } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'ghost' })) } as any,
      logger: makeLogger(),
    });

    const result = await handler.execute(
      { name: 'test' },
      { runId: 'r1', threadId: 't1', personaId: 'p1' },
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('Loaded persona not found');
  });
});

describe('SubAgentInvokeHandler input normalization', () => {
  const QUESTION = 'What does the secret sign say?';
  const visionInput = { imageIds: ['img-0001'], question: QUESTION };
  const context = { runId: 'r1', threadId: 't1', personaId: 'p1' };

  function setup() {
    const execute = vi.fn().mockResolvedValue(ok({ summary: 'Done' }));
    const logger = makeLogger();
    const resolvedCapabilities = { allow: ['subagent.invoke'], requireApproval: [] };
    const handler = new SubAgentInvokeHandler({
      runner: { execute } as any,
      personaLoader: {
        getByName: vi
          .fn()
          .mockReturnValue(ok({ config: { subagents: ['vision'] }, resolvedCapabilities })),
      } as any,
      personaRepository: { findById: vi.fn().mockReturnValue(ok({ name: 'bot' })) } as any,
      logger,
    });
    // Tool arguments are model-authored, so tests pass shapes the type forbids.
    const invoke = (args: Record<string, unknown>) => handler.execute(args as any, context);
    return { execute, logger, invoke, resolvedCapabilities };
  }

  it.each([
    {
      name: 'object input, unchanged',
      args: { input: visionInput },
      expected: visionInput,
      log: { inputShape: 'object', normalized: false },
    },
    {
      name: 'JSON string input',
      args: { input: JSON.stringify(visionInput) },
      expected: visionInput,
      log: { inputShape: 'string', normalized: true },
    },
    {
      name: 'top-level fields without input',
      args: { ...visionInput },
      expected: visionInput,
      log: { inputShape: 'toplevel', normalized: true },
    },
    {
      name: 'top-level fields next to an empty object',
      args: { input: {}, ...visionInput },
      expected: visionInput,
      log: { inputShape: 'toplevel', normalized: true },
    },
    {
      name: 'top-level fields next to a null input',
      args: { input: null, ...visionInput },
      expected: visionInput,
      log: { inputShape: 'toplevel', normalized: true },
    },
    {
      name: 'top-level fields next to a blank string',
      args: { input: ' ', ...visionInput },
      expected: visionInput,
      log: { inputShape: 'toplevel', normalized: true },
    },
    {
      name: 'top-level fields next to an empty JSON object string',
      args: { input: '{}', ...visionInput },
      expected: visionInput,
      log: { inputShape: 'toplevel', normalized: true },
    },
    {
      name: 'no input at all',
      args: {},
      expected: {},
      log: { inputShape: 'empty', normalized: false },
    },
  ])('forwards and logs $name', async ({ args, expected, log }) => {
    const { execute, logger, invoke } = setup();

    const result = await invoke({ name: 'vision', ...args });

    expect(result.status).toBe('success');
    expect(execute.mock.calls[0][1]).toEqual(expected);
    expect(logger.info).toHaveBeenCalledWith(
      { runId: 'r1', threadId: 't1', subagent: 'vision', ...log },
      expect.any(String),
    );
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).not.toContain(QUESTION);
    expect(logged).not.toContain('img-0001');
  });

  it('takes only question and imageIds from the top level', async () => {
    const { execute, invoke } = setup();

    await invoke({ name: 'vision', ...visionInput, scope: 'thread', path: '/etc/passwd', runId: 'x' });

    expect(execute.mock.calls[0][1]).toEqual(visionInput);
    expect(execute.mock.calls[0][2].runId).toBe('r1');
  });

  it('never merges top-level fields into a nonempty input', async () => {
    const { execute, invoke } = setup();

    await invoke({ name: 'vision', input: { imageIds: ['img-0002'] }, ...visionInput });

    expect(execute.mock.calls[0][1]).toEqual({ imageIds: ['img-0002'] });
  });

  it.each([
    { name: 'unparseable string', input: `{"question": "${QUESTION}"`, inputShape: 'string' },
    { name: 'JSON string holding an array', input: '["img-0001"]', inputShape: 'string' },
    { name: 'JSON string holding a scalar', input: '42', inputShape: 'string' },
    { name: 'array', input: ['img-0001'], inputShape: 'invalid' },
  ])('rejects $name with the expected format', async ({ input, inputShape }) => {
    const { execute, logger, invoke } = setup();

    const result = await invoke({ name: 'vision', input });

    expect(result.status).toBe('error');
    expect(result.error).toContain('input must be a JSON object');
    expect(result.error).toContain(
      '{ name: "vision", input: { imageIds: [...], question: "..." } }',
    );
    expect(result.error).not.toContain(QUESTION);
    expect(execute).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { runId: 'r1', threadId: 't1', subagent: 'vision', inputShape, normalized: false },
      expect.any(String),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(QUESTION);
  });

  it('keeps the vision format out of errors for other sub-agents', async () => {
    const { invoke } = setup();

    const result = await invoke({ name: 'memory-groomer', input: 'not json' });

    expect(result.error).toContain('input must be a JSON object');
    expect(result.error).not.toContain('vision');
  });

  it('does not log a name that is not assigned to the persona', async () => {
    const { logger, invoke } = setup();

    await invoke({ name: QUESTION, input: {} });

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ subagent: 'unassigned' }),
      expect.any(String),
    );
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(QUESTION);
  });

  it('passes assignment and capabilities on unchanged for normalized input', async () => {
    const { execute, invoke, resolvedCapabilities } = setup();

    await invoke({ name: 'vision', ...visionInput });

    expect(execute.mock.calls[0][2]).toEqual({
      ...context,
      personaSubagents: ['vision'],
      personaCapabilities: resolvedCapabilities,
      traceparent: undefined,
      voiceObservation: undefined,
    });
  });

  it('still refuses an unavailable scope for normalized input', async () => {
    const { execute, invoke } = setup();

    const result = await invoke({ name: 'vision', ...visionInput, scope: 'bogus' });

    expect(result.status).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });
});
