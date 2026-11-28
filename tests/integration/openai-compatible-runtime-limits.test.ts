/**
 * End-to-end check that the long-running limits reach the real
 * openai-compatible agent CLI: spawns the wrapper against a stub Responses
 * endpoint and asserts that `requestIdleTimeoutSeconds` governs the model
 * request and `commandTimeoutSeconds` governs `execute_command`. Covers the
 * `main()` wiring that the unit tests of `runtime-limits.ts` cannot see.
 */
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../..');
const wrapperPath = resolve(repoRoot, 'src/providers/openai-compatible/agent-cli/index.ts');

interface ResponsesRequestBody {
  input?: unknown;
}

function runWrapper(
  input: Record<string, unknown>,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', wrapperPath], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', rejectPromise);
    child.on('close', (exitCode) => resolvePromise({ exitCode, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

function respond(res: ServerResponse, payload: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 }, ...payload }));
}

describe('openai-compatible agent CLI — long-running limits', () => {
  let modelServer: Server;
  let baseUrl: string;
  let bodies: ResponsesRequestBody[];
  let handle: (body: ResponsesRequestBody, res: ServerResponse) => void;

  const baseInput = (): Record<string, unknown> => ({
    prompt: 'hello',
    systemPrompt: 'You are a test agent.',
    cwd: repoRoot,
    model: 'stub-model',
    baseUrl,
    apiKey: 'stub-key',
    apiMode: 'responses',
    streamEvents: false,
    toolOutputCap: 0,
    mcpServers: {},
  });

  beforeEach(async () => {
    bodies = [];
    modelServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
      req.on('end', () => {
        const body = (raw ? JSON.parse(raw) : {}) as ResponsesRequestBody;
        bodies.push(body);
        handle(body, res);
      });
    });
    await new Promise<void>((resolvePromise) =>
      modelServer.listen(0, '127.0.0.1', () => resolvePromise()),
    );
    baseUrl = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    modelServer.closeAllConnections();
    await new Promise<void>((resolvePromise) => modelServer.close(() => resolvePromise()));
  });

  it('applies requestIdleTimeoutSeconds to the model request', async () => {
    // Headers arrive after 4 s: a 1 s idle limit must fail the request, the
    // default (1800 s) must let it through.
    handle = (_body, res) => {
      setTimeout(() => respond(res, { id: 'resp_slow', output_text: 'ok', output: [] }), 4000);
    };

    const limited = await runWrapper({
      ...baseInput(),
      disableNativeShellAndFilesystemTools: true,
      requestIdleTimeoutSeconds: 1,
    });
    expect(limited.exitCode).not.toBe(0);
    expect(limited.stdout).toContain('"type":"error"');
    expect(limited.stdout).not.toContain('"type":"result"');

    const unlimited = await runWrapper({
      ...baseInput(),
      disableNativeShellAndFilesystemTools: true,
    });
    expect(unlimited.exitCode, unlimited.stderr).toBe(0);
    expect(unlimited.stdout).toContain('"type":"result"');
  }, 60_000);

  it('applies commandTimeoutSeconds as the execute_command default', async () => {
    // First model call asks for a 5 s command, the second ends the run.
    handle = (body, res) => {
      if (typeof body.input === 'string') {
        respond(res, {
          id: 'resp_call',
          output: [
            {
              type: 'function_call',
              call_id: 'call_1',
              name: 'mastra_workspace_execute_command',
              arguments: JSON.stringify({ command: 'sleep 5' }),
            },
          ],
        });
        return;
      }
      respond(res, { id: 'resp_done', output_text: 'done', output: [] });
    };
    const toolOutput = (): string => JSON.stringify(bodies[1]?.input ?? null);

    const limited = await runWrapper({ ...baseInput(), commandTimeoutSeconds: 1 });
    expect(limited.exitCode, limited.stderr).toBe(0);
    expect(bodies).toHaveLength(2);
    expect(toolOutput()).toMatch(/timed out after 1000ms/i);

    bodies.length = 0;
    const raised = await runWrapper({ ...baseInput(), commandTimeoutSeconds: 60 });
    expect(raised.exitCode, raised.stderr).toBe(0);
    expect(bodies).toHaveLength(2);
    expect(toolOutput()).not.toMatch(/timed out/i);
  }, 90_000);
});
