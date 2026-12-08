import { isDeepStrictEqual } from 'node:util';
import { err, ok, type Result } from 'neverthrow';
import type { ExecutionBroker } from '../execution-broker/index.js';
import { runScript } from './runner.js';
import type { StoredVersion } from './store.js';
import {
  ScriptError,
  type ScriptManifest,
  type ScriptRunReport,
  type ToolClass,
  type ToolProvider,
  type UnitCase,
} from './types.js';

export interface RunDeps {
  broker: Pick<ExecutionBroker, 'createLease' | 'executeStream' | 'revoke'>;
  profile: string;
  workspace: string;
  timeoutMs: number;
  maxCalls: number;
}

export interface UnitOutcome {
  name: string;
  passed: boolean;
  reason?: string;
  /** The message of the error that the script threw. */
  error?: string;
  /** Tool calls that failed or were denied, with their error code. */
  failedCalls?: { name: string; errorCode: string }[];
  /** For `result differs` and `writes differ`: the expected value, as cut JSON text. */
  expected?: string;
  /** For `result differs` and `writes differ`: the actual value, as cut JSON text. */
  actual?: string;
}

/** Bound on each detail text of a unit outcome. Unit runs see only stub data. */
const MAX_DETAIL_CHARS = 1_000;

function cutText(text: string): string {
  return text.length <= MAX_DETAIL_CHARS ? text : `${text.slice(0, MAX_DETAIL_CHARS)}…`;
}

function jsonText(value: unknown): string {
  try {
    return cutText(JSON.stringify(value) ?? 'undefined');
  } catch {
    return 'not JSON';
  }
}

type UnitDetail = Omit<UnitOutcome, 'name' | 'passed'>;

export interface DryRunOutcome {
  report: ScriptRunReport;
  didWork: boolean;
}

function gatewayManifest(version: StoredVersion, personaId: string): ScriptManifest {
  return {
    name: version.manifest.name,
    personaId,
    tools: version.manifest.tools,
    channels: version.manifest.channels,
  };
}

function jsonValue(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
}

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return isDeepStrictEqual(jsonValue(a), jsonValue(b));
  } catch {
    return false;
  }
}

function failedCalls(report: ScriptRunReport): UnitDetail {
  const failed = report.calls
    .filter((call) => call.outcome === 'failed' || call.outcome === 'denied')
    .map((call) => ({ name: call.name, errorCode: call.errorCode ?? 'TOOL_FAILED' }));
  return failed.length === 0 ? {} : { failedCalls: failed };
}

function compare(testCase: UnitCase, report: ScriptRunReport): UnitDetail | undefined {
  const expect = testCase.expect;
  if (expect.ok === false) {
    return report.ok
      ? { reason: 'expected a failure', actual: jsonText(report.result) }
      : undefined;
  }
  if (!report.ok) {
    return {
      reason: `run failed: ${report.errorCode ?? 'SCRIPT_FAILED'}`,
      ...(report.errorMessage !== undefined ? { error: cutText(report.errorMessage) } : {}),
      ...failedCalls(report),
    };
  }
  if (Object.hasOwn(expect, 'result') && !sameJson(expect.result, report.result)) {
    return {
      reason: 'result differs',
      expected: jsonText(expect.result),
      actual: jsonText(report.result),
      ...failedCalls(report),
    };
  }
  if (Object.hasOwn(expect, 'writes')) {
    const writes = report.calls
      .filter((call) => call.toolClass === 'write')
      .sort((a, b) => a.seq - b.seq)
      .map((call) => ({ name: call.name, input: call.input }));
    if (!sameJson(expect.writes, writes)) {
      return {
        reason: 'writes differ',
        expected: jsonText(expect.writes),
        actual: jsonText(writes),
        ...failedCalls(report),
      };
    }
  }
  return undefined;
}

/** Runs the cases one after the other. A sandbox failure stops the whole run. */
export async function runUnitCases(
  deps: RunDeps,
  version: StoredVersion,
  personaId: string,
  cases: UnitCase[],
  describe: (name: string) => { toolClass: ToolClass } | undefined,
): Promise<Result<UnitOutcome[], ScriptError>> {
  const tools = new Set(version.manifest.tools);
  const provider: ToolProvider = {
    describe: (name) => (tools.has(name) ? describe(name) : undefined),
    call: () => Promise.resolve(err(new ScriptError('TOOL_FAILED', 'unit runs call no tool'))),
  };
  const outcomes: UnitOutcome[] = [];
  for (const testCase of cases) {
    const run = await runScript(deps.broker, {
      manifest: gatewayManifest(version, personaId),
      mode: 'unit',
      provider,
      scriptPath: version.scriptPath,
      input: testCase.input,
      stubs: testCase.stubs,
      timeoutMs: deps.timeoutMs,
      maxCalls: deps.maxCalls,
      profile: deps.profile,
      workspace: deps.workspace,
    });
    if (run.isErr()) {
      return err(run.error);
    }
    const detail = compare(testCase, run.value);
    outcomes.push(
      detail === undefined
        ? { name: testCase.name, passed: true }
        : { name: testCase.name, passed: false, ...detail },
    );
  }
  return ok(outcomes);
}

/** One run on real data: read tools run, write tools are recorded and skipped. */
export async function runDryRun(
  deps: RunDeps,
  version: StoredVersion,
  personaId: string,
  provider: ToolProvider,
): Promise<Result<DryRunOutcome, ScriptError>> {
  const run = await runScript(deps.broker, {
    manifest: gatewayManifest(version, personaId),
    mode: 'dry-run',
    provider,
    scriptPath: version.scriptPath,
    input: version.manifest.dryRunInput,
    timeoutMs: deps.timeoutMs,
    maxCalls: deps.maxCalls,
    profile: deps.profile,
    workspace: deps.workspace,
  });
  if (run.isErr()) {
    return err(run.error);
  }
  const report = run.value;
  const didWork =
    report.ok &&
    report.calls.some(
      (call) =>
        call.outcome === 'skipped-dry-run' ||
        (call.toolClass === 'model' && call.outcome === 'executed'),
    );
  return ok({ report, didWork });
}
