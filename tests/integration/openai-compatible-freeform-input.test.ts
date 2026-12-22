/**
 * Runs the real openai-compatible agent CLI and inspects the tool schemas that
 * reach the model. Mastra rewrites a free-form object parameter to one that
 * only permits `{}`, so a model that follows the schema cannot send the
 * sub-agent any input.
 */
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOST_TOOL_DEFINITIONS } from '../../src/tools/host-tools-mcp-server.js';

const repoRoot = resolve(import.meta.dirname, '../..');
const wrapperPath = resolve(repoRoot, 'src/providers/openai-compatible/agent-cli/index.ts');
const mcpServerPath = resolve(repoRoot, 'tests/fixtures/mcp/tool-list-mcp-server.mjs');

interface ChatRequest {
  stream_options?: unknown;
  tools?: Array<{ function: { name: string; parameters: Record<string, any> } }>;
}

describe('openai-compatible agent CLI — free-form tool input', () => {
  let modelServer: Server;
  let requests: ChatRequest[];

  beforeEach(async () => {
    requests = [];
    modelServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
      req.on('end', () => {
        requests.push(JSON.parse(raw) as ChatRequest);
        const frame = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(frame({ role: 'assistant', content: 'ok' }, null));
        res.write(frame({}, 'stop'));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((done) => modelServer.listen(0, '127.0.0.1', () => done()));
  });

  afterEach(async () => {
    await new Promise<void>((done) => modelServer.close(() => done()));
  });

  it('lets the model fill subagent_invoke.input', async () => {
    const tools = HOST_TOOL_DEFINITIONS.filter((tool) => tool.name === 'subagent_invoke');
    const child = spawn(process.execPath, ['--import', 'tsx/esm', wrapperPath], {
      cwd: repoRoot,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.stdin.end(
      JSON.stringify({
        prompt: 'hello',
        systemPrompt: 'You are a test agent.',
        cwd: repoRoot,
        model: 'stub-model',
        baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
        apiKey: 'stub-key',
        disableNativeShellAndFilesystemTools: true,
        toolOutputCap: 0,
        mcpServers: {
          host: {
            transport: 'stdio',
            command: process.execPath,
            args: [mcpServerPath],
            env: { STUB_MCP_TOOL_DEFINITIONS: JSON.stringify(tools) },
          },
        },
      }),
    );
    const exitCode = await new Promise((done) => child.on('close', done));

    expect(exitCode, stderr).toBe(0);
    const tool = requests[0]?.tools?.find((t) => t.function.name === 'host_subagent_invoke');
    const input = tool?.function.parameters.properties.input;
    const objectBranch = input.anyOf?.find((branch: any) => branch.type === 'object') ?? input;
    expect(objectBranch).toMatchObject({ type: 'object', additionalProperties: true });
    expect(requests[0]?.stream_options).toEqual({ include_usage: true });
  }, 60_000);
});
