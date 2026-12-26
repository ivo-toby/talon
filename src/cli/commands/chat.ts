/**
 * `talonctl chat` — WebSocket client for the terminal channel.
 *
 * Connects to a running Talon terminal connector, authenticates,
 * and provides a readline-based chat interface with markdown rendering.
 */

import { authOkLines, personaClientIdError } from './chat-auth.js';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import WebSocket from 'ws';

interface ChatOptions {
  host: string;
  port: number;
  token: string;
  clientId?: string;
  persona?: string;
  tls?: boolean;
}

interface ServerMessage {
  type: string;
  body?: string;
  reason?: string;
  message?: string;
  persona?: string;
}

export async function chatCommand(options: ChatOptions): Promise<void> {
  const clientIdError = personaClientIdError(options.persona, options.clientId);
  if (clientIdError) {
    console.error(`Error: ${clientIdError}`);
    process.exit(1);
  }
  const clientId = options.clientId ?? `${hostname()}-${randomUUID().slice(0, 8)}`;
  const protocol = options.tls ? 'wss' : 'ws';
  const url = `${protocol}://${options.host}:${options.port}`;

  // Load ESM-only deps BEFORE opening the WebSocket to avoid race conditions
  // where 'open'/'error' events fire before handlers are registered.
  const { Marked } = await import('marked');
  const { markedTerminal } = await import('marked-terminal');
  const { default: ora } = await import('ora');

  const marked = new Marked(markedTerminal());
  const spinner = ora({ text: 'Thinking...', spinner: 'dots' });

  console.log(`Connecting to ${url} as "${clientId}"...`);

  const ws = new WebSocket(url);

  let authenticated = false;
  let rl: ReturnType<typeof createInterface> | undefined;

  function cleanup(): void {
    spinner.stop();
    rl?.close();
    if (ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
  }

  ws.on('open', () => {
    const authMsg = {
      type: 'auth',
      token: options.token,
      clientId,
      ...(options.persona ? { persona: options.persona } : {}),
    };
    ws.send(JSON.stringify(authMsg));
  });

  ws.on('message', (data: Buffer) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(data)) as ServerMessage;
    } catch {
      console.error('Received malformed message from server.');
      return;
    }

    switch (msg.type) {
      case 'auth_ok':
        authenticated = true;
        console.log('Authenticated. Connected to Talon.');
        for (const line of authOkLines(msg, options.persona)) {
          console.log(line);
        }
        console.log('Type your message (Ctrl+C to exit):\n');
        startReadline();
        break;

      case 'auth_error':
        console.error(`Authentication failed: ${msg.reason}`);
        cleanup();
        process.exit(1);
        break;

      case 'typing':
        if (!spinner.isSpinning) {
          spinner.start();
        }
        break;

      case 'response':
        spinner.stop();
        if (msg.body) {
          const rendered = marked.parse(msg.body) as string;
          process.stdout.write(rendered);
          process.stdout.write('\n');
        }
        rl?.prompt();
        break;

      case 'error':
        spinner.stop();
        console.error(`Error: ${msg.message}`);
        rl?.prompt();
        break;

      default:
        break;
    }
  });

  ws.on('close', () => {
    console.log('\nDisconnected.');
    cleanup();
    process.exit(0);
  });

  ws.on('error', (wsErr) => {
    console.error(`Connection error: ${wsErr.message}`);
    cleanup();
    process.exit(1);
  });

  function startReadline(): void {
    rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: '> ',
    });

    rl.prompt();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        rl!.prompt();
        return;
      }
      if (!authenticated || ws.readyState !== WebSocket.OPEN) {
        console.error('Not connected.');
        rl!.prompt();
        return;
      }

      ws.send(JSON.stringify({ type: 'message', content: trimmed }));
    });

    rl.on('close', () => {
      cleanup();
    });
  }

  process.on('SIGINT', () => {
    console.log('\nDisconnecting...');
    cleanup();
    process.exit(0);
  });
}
