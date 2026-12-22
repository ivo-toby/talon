import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the real wrapper (Mastra + AI SDK) against a fake chat-completions
// server and inspects the request body that would reach llama.cpp.

const WRAPPER = join(
  import.meta.dirname,
  '../../../src/providers/openai-compatible/agent-cli/index.ts',
);

interface ChatMessage {
  role: string;
  content: unknown;
}

describe('openai-compatible agent-cli request', () => {
  let server: Server;
  let port = 0;
  let requests: Array<{ url: string; messages: ChatMessage[] }> = [];
  // When set, the first response asks for this shell command via the native tool.
  let toolCommand: string | undefined;
  const dirs: string[] = [];
  let lastRequests: typeof requests = [];

  beforeEach(async () => {
    requests = [];
    toolCommand = undefined;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const json = JSON.parse(body) as {
          messages: ChatMessage[];
          tools?: Array<{ function?: { name?: string } }>;
        };
        requests.push({ url: req.url ?? '', messages: json.messages });
        const commandTool = json.tools
          ?.map((tool) => tool.function?.name ?? '')
          .find((name) => name.endsWith('execute_command'));
        if (toolCommand !== undefined && commandTool && requests.length === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const call = {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: commandTool, arguments: JSON.stringify({ command: toolCommand }) },
              },
            ],
          };
          const frame = (delta: object, finish: string | null): string =>
            `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
          res.write(frame({ role: 'assistant', ...call }, null));
          res.write(frame({}, 'tool_calls'));
          res.end('data: [DONE]\n\n');
          return;
        }
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ role: 'assistant', content: 'ok' }, null));
        res.write(chunk({}, 'stop'));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function runWrapper(payload: Record<string, unknown>): Promise<ChatMessage[]> {
    const cwd = mkdtempSync(join(tmpdir(), 'talon-cache-cwd-'));
    dirs.push(cwd);
    const child = spawn(process.execPath, ['--import', 'tsx', WRAPPER], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.write(
      `${JSON.stringify({
        systemPrompt: 'SYSTEM',
        model: 'm',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'k',
        mcpServers: {},
        streamEvents: true,
        cwd,
        ...payload,
      })}\n`,
    );
    await new Promise((resolve) => child.on('close', resolve));
    expect(requests[0]!.url).toBe('/v1/chat/completions');
    lastRequests = requests;
    const messages = requests[0]!.messages;
    requests = [];
    return messages;
  }

  const text = (message: ChatMessage): string => JSON.stringify(message.content);
  const cwdIn = (message: ChatMessage): string =>
    /Working directory: \\"([^\\"]+)\\"/.exec(text(message))?.[1] ?? '';

  it('with splitHistoryMessages sends one user message per part and a system message that does not depend on the thread directory', async () => {
    const parts = ['LOG', 'RECENT', 'NEW'];
    const first = await runWrapper({ promptParts: parts, splitHistoryMessages: true });
    const second = await runWrapper({ promptParts: parts, splitHistoryMessages: true });

    expect(first.map((m) => m.role)).toEqual(['system', 'user', 'user', 'user']);
    expect(second[0]).toEqual(first[0]);
    expect(text(first[0]!)).toBe('"SYSTEM"');
    expect(cwdIn(first[3]!)).not.toBe('');
    expect(cwdIn(first[3]!)).not.toBe(cwdIn(second[3]!));
    expect(text(first[1]!)).toBe('"LOG"');
    expect(text(first[2]!)).toBe('"RECENT"');
    expect(text(first[3]!)).toContain('NEW');
    expect(text(first[3]!)).toContain('Local filesystem at');
  }, 60_000);

  it('by default joins the parts into one user message and still keeps the system message stable', async () => {
    const parts = ['LOG', 'RECENT', 'NEW'];
    const first = await runWrapper({ promptParts: parts });
    const second = await runWrapper({ promptParts: parts });

    expect(first.map((m) => m.role)).toEqual(['system', 'user']);
    expect(text(first[0]!)).toBe('"SYSTEM"');
    expect(second[0]).toEqual(first[0]);
    expect(first[1]!.content).toMatch(/^LOG\n\nRECENT\n\nNEW\n\nLocal command execution\. Working directory: /);
    expect(cwdIn(first[1]!)).not.toBe(cwdIn(second[1]!));
  }, 60_000);

  it('keeps the workspace instructions in the system message without parts (the control)', async () => {
    const first = await runWrapper({ prompt: 'hello' });
    const second = await runWrapper({ prompt: 'hello' });
    expect(text(first[0]!)).toContain('Working directory');
    expect(first[0]).not.toEqual(second[0]);
  }, 60_000);

  it('runs a tool call in the per-thread directory although the instructions moved', async () => {
    toolCommand = 'pwd';
    await runWrapper({ promptParts: ['A', 'B'] });
    const cwd = dirs[dirs.length - 1]!;
    const followUp = lastRequests[1];
    expect(followUp).toBeDefined();
    const toolMessage = followUp!.messages.find((m) => m.role === 'tool');
    expect(toolMessage).toBeDefined();
    // macOS may resolve the temp dir through a symlink; compare the final path segment.
    expect(text(toolMessage!)).toContain(cwd.split('/').pop()!);
  }, 60_000);
});
