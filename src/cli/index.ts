/**
 * talonctl — Talon CLI control utility entry point.
 *
 * Provides sub-commands for managing the talond daemon:
 *   - status   Show daemon health, active containers, queue depth
 *   - migrate  Apply database migrations (standalone, no daemon needed)
 *   - backup   Backup database (standalone, no daemon needed)
 *   - reload   Hot-reload configuration (communicates with daemon)
 *   - doctor   Check system requirements and configuration (standalone)
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';

import { statusCommand } from './commands/status.js';
import { migrateCommand } from './commands/migrate.js';
import { backupCommand } from './commands/backup.js';
import { reloadCommand } from './commands/reload.js';
import { doctorCommand } from './commands/doctor.js';
import { setupCommand } from './commands/setup.js';
import { addChannelCommand } from './commands/add-channel.js';
import { addPersonaCommand } from './commands/add-persona.js';
import { addSkillCommand } from './commands/add-skill.js';
import { queuePurgeCommand } from './commands/queue-purge.js';
import { chatCommand } from './commands/chat.js';
import { listChannelsCommand } from './commands/list-channels.js';
import { listPersonasCommand } from './commands/list-personas.js';
import { listSkillsCommand } from './commands/list-skills.js';
import { listCapabilitiesCommand } from './commands/list-capabilities.js';
import { bindCommand } from './commands/bind.js';
import { unbindCommand } from './commands/unbind.js';
import { addMcpCommand, parseCliDecimalInteger } from './commands/add-mcp.js';
import { envCheckCommand } from './commands/env-check.js';
import { removeChannelCommand } from './commands/remove-channel.js';
import { removePersonaCommand } from './commands/remove-persona.js';
import { configShowCommand } from './commands/config-show.js';
import { addScheduleCommand } from './commands/add-schedule.js';
import { authMcp, AuthMcpError } from './commands/auth-mcp.js';
import { listSchedulesCommand } from './commands/list-schedules.js';
import {
  DEFAULT_RUN_LIMIT,
  SCRIPT_NAME_PATTERN,
  scriptDiffCommand,
  scriptListCommand,
  scriptRunsCommand,
  scriptShowCommand,
} from './commands/script.js';
import { removeScheduleCommand } from './commands/remove-schedule.js';
import { setScheduleOriginCommand } from './commands/set-schedule-origin.js';
import { runSubAgentCommand } from './commands/run-subagent.js';
import { listProvidersCommand } from './commands/list-providers.js';
import { addProviderCommand } from './commands/add-provider.js';
import { setDefaultProviderCommand } from './commands/set-default-provider.js';
import { testProviderCommand } from './commands/test-provider.js';
import { listThreadsCommand } from './commands/list-threads.js';
import { resetProviderAffinityCommand } from './commands/reset-provider-affinity.js';
import { moveContextCommand } from './commands/move-context.js';
import { whatsappAuthCommand } from './commands/whatsapp-auth.js';
import { setCapabilitiesCommand } from './commands/set-capabilities.js';
import { a2aCancelCommand, a2aListCommand, a2aSendCommand } from './commands/a2a.js';
import { runCancelCommand, runListCommand } from './commands/run.js';

// Load .env before anything else so ${VAR} substitution works in config.
const envPath = resolve(process.env.TALOND_ENV_FILE || '.env');
if (existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch (cause) {
    process.stderr.write(
      `warning: failed to parse ${envPath}: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
  }
}

// Default config path for `--config`. Honors TALOND_CONFIG_PATH so the docker
// starter bundle (which sets this env var in the container) and other deploys
// don't need to pass --config on every command.
const DEFAULT_CONFIG_PATH = process.env.TALOND_CONFIG_PATH ?? 'talond.yaml';

const program = new Command();

function parseBooleanOption(value: string): boolean {
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw new Error(`Invalid boolean value "${value}". Use true or false.`);
}

function parseCommaSeparatedOption(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseKeyValuePairs(value: string): Record<string, string> {
  const pairs: Array<[string, string]> = [];
  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) {
      throw new Error('Invalid key/value pair. Expected KEY=VALUE.');
    }
    const key = entry.slice(0, separator).trim();
    if (!key) throw new Error('Environment variable and header names must not be empty.');
    pairs.push([key, entry.slice(separator + 1)]);
  }
  return Object.fromEntries(pairs);
}

program.name('talonctl').description('CLI for managing the talond daemon').version('0.1.0');

program
  .command('status')
  .description('Show daemon health, active containers, queue depth')
  .option('--ipc-dir <path>', 'IPC directory (overrides config default)')
  .option('--timeout <ms>', 'Response timeout in milliseconds', '5000')
  .action(async (opts: { ipcDir?: string; timeout: string }) => {
    await statusCommand({
      ipcDir: opts.ipcDir,
      timeoutMs: parseInt(opts.timeout, 10),
    });
  });

program
  .command('migrate')
  .description('Apply database migrations')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action((opts: { config: string }) => {
    migrateCommand({ configPath: opts.config });
  });

program
  .command('backup')
  .description('Backup database, config, personas, and skills')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--output <path>', 'Backup output directory (overrides default)')
  .action(async (opts: { config: string; output?: string }) => {
    await backupCommand({
      configPath: opts.config,
      backupPath: opts.output,
    });
  });

program
  .command('reload')
  .description('Hot-reload configuration without restarting')
  .option('--ipc-dir <path>', 'IPC directory (overrides config default)')
  .option('--timeout <ms>', 'Response timeout in milliseconds', '5000')
  .action(async (opts: { ipcDir?: string; timeout: string }) => {
    await reloadCommand({
      ipcDir: opts.ipcDir,
      timeoutMs: parseInt(opts.timeout, 10),
    });
  });

program
  .command('doctor')
  .description('Check system requirements and configuration')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { config: string }) => {
    await doctorCommand({ configPath: opts.config });
  });

program
  .command('setup')
  .description('First-time setup: detect environment, create directories, generate config')
  .option('--config <path>', 'Path to write talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--data-dir <path>', 'Data directory path', 'data')
  .action(async (opts: { config: string; dataDir: string }) => {
    await setupCommand({
      configPath: opts.config,
      dataDir: opts.dataDir,
    });
  });

program
  .command('add-channel')
  .description('Add a channel connector to talond.yaml')
  .requiredOption('--name <name>', 'Unique channel name (e.g. my-telegram)')
  .requiredOption('--type <type>', 'Connector type (e.g. telegram, slack, discord)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { name: string; type: string; config: string }) => {
    await addChannelCommand({
      name: opts.name,
      type: opts.type,
      configPath: opts.config,
    });
  });

program
  .command('add-persona')
  .description('Scaffold a persona directory and add it to talond.yaml')
  .requiredOption('--name <name>', 'Persona name (e.g. assistant)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--templates-dir <path>', 'Path to templates directory', 'templates')
  .option('--model <model>', 'Model name')
  .option('--provider <provider>', 'Provider name')
  .option(
    '--capabilities <caps>',
    'Comma-separated capabilities allow list',
    parseCommaSeparatedOption,
  )
  .option(
    '--require-approval <caps>',
    'Comma-separated capabilities requiring approval',
    parseCommaSeparatedOption,
  )
  .option('--skills <skills>', 'Comma-separated skill names', parseCommaSeparatedOption)
  .option('--system-prompt-file <path>', 'Path to a system prompt markdown file')
  .option(
    '--description <text>',
    'Short description of what this persona does (written to system.md frontmatter)',
  )
  .option(
    '--native-tools',
    'Give the persona provider-native shell/filesystem tools on the host (trusted users only; off by default)',
  )
  .action(
    async (opts: {
      name: string;
      nativeTools?: boolean;
      config: string;
      templatesDir: string;
      model?: string;
      provider?: string;
      description?: string;
      capabilities?: string[];
      requireApproval?: string[];
      skills?: string[];
      systemPromptFile?: string;
    }) => {
      await addPersonaCommand({
        name: opts.name,
        description: opts.description,
        configPath: opts.config,
        templatesDir: opts.templatesDir,
        model: opts.model,
        provider: opts.provider,
        capabilities: opts.capabilities,
        requireApproval: opts.requireApproval,
        skills: opts.skills,
        systemPromptFile: opts.systemPromptFile,
        ...(opts.nativeTools ? { nativeTools: true } : {}),
      });
    },
  );

program
  .command('add-skill')
  .description('Scaffold a skill directory and add it to a persona in talond.yaml')
  .requiredOption('--name <name>', 'Skill name (e.g. web-search)')
  .requiredOption('--persona <persona>', 'Persona to attach the skill to')
  .option('--format <format>', 'Skill format: yaml or skillmd', 'yaml')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { name: string; persona: string; format: string; config: string }) => {
    if (opts.format !== 'yaml' && opts.format !== 'skillmd') {
      console.error(`Error: invalid format "${opts.format}". Must be "yaml" or "skillmd".`);
      process.exit(1);
    }
    await addSkillCommand({
      name: opts.name,
      personaName: opts.persona,
      format: opts.format,
      configPath: opts.config,
    });
  });

program
  .command('queue-purge')
  .description('Purge queue items by status (default: pending, failed, completed)')
  .option('--ipc-dir <path>', 'IPC directory (overrides config default)')
  .option('--timeout <ms>', 'Response timeout in milliseconds', '5000')
  .option(
    '--statuses <list>',
    'Comma-separated statuses to purge (pending,failed,completed,dead_letter,claimed,processing)',
  )
  .option('--all', 'Purge all statuses including in-flight items')
  .action(async (opts: { ipcDir?: string; timeout: string; statuses?: string; all?: boolean }) => {
    await queuePurgeCommand({
      ipcDir: opts.ipcDir,
      timeoutMs: parseInt(opts.timeout, 10),
      statuses: opts.statuses?.split(',').map((s) => s.trim()),
      all: opts.all,
    });
  });

program
  .command('chat')
  .description('Connect to a Talon persona via terminal channel')
  .option('--host <host>', 'Terminal connector host', '127.0.0.1')
  .option('--port <port>', 'Terminal connector port', '7700')
  .option('--token <token>', 'Authentication token (or set TERMINAL_TOKEN env var)')
  .option('--client-id <id>', 'Client identity for persistent threads')
  .option('--persona <name>', 'Persona to connect to (overrides channel default)')
  .option('--tls', 'Use wss:// (TLS) instead of ws://')
  .action(
    async (opts: {
      host: string;
      port: string;
      token?: string;
      clientId?: string;
      persona?: string;
      tls?: boolean;
    }) => {
      const token = opts.token ?? process.env.TERMINAL_TOKEN;
      if (!token) {
        console.error('Error: --token is required (or set TERMINAL_TOKEN env var).');
        process.exit(1);
      }
      await chatCommand({
        host: opts.host,
        port: parseInt(opts.port, 10),
        token,
        clientId: opts.clientId,
        persona: opts.persona,
        tls: opts.tls,
      });
    },
  );

// ---------------------------------------------------------------------------
// New commands (CLI-008 through CLI-017)
// ---------------------------------------------------------------------------

program
  .command('list-channels')
  .description('List all configured channels')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { config: string }) => {
    await listChannelsCommand({ configPath: opts.config });
  });

program
  .command('list-personas')
  .description('List all configured personas')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { config: string }) => {
    await listPersonasCommand({ configPath: opts.config });
  });

program
  .command('list-skills')
  .description('List all skills (optionally filter by persona)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--persona <name>', 'Filter skills by persona name')
  .action(async (opts: { config: string; persona?: string }) => {
    await listSkillsCommand({ configPath: opts.config, personaName: opts.persona });
  });

program
  .command('list-capabilities')
  .description('List all available capability labels for persona config')
  .action(() => {
    listCapabilitiesCommand();
  });

program
  .command('set-capabilities')
  .description('Set capability labels on a persona')
  .requiredOption('--persona <name>', 'Persona name')
  .option('--allow <labels>', 'Replace allow list (comma-separated)')
  .option('--add <labels>', 'Add to allow list (comma-separated)')
  .option('--remove <labels>', 'Remove from allow list (comma-separated)')
  .option('--require-approval <labels>', 'Replace requireApproval list (comma-separated)')
  .option('--show', 'Show current capabilities without modifying')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (opts: {
      persona: string;
      allow?: string;
      add?: string;
      remove?: string;
      requireApproval?: string;
      show?: boolean;
      config: string;
    }) => {
      await setCapabilitiesCommand({
        persona: opts.persona,
        allow: opts.allow,
        add: opts.add,
        remove: opts.remove,
        requireApproval: opts.requireApproval,
        show: opts.show,
        configPath: opts.config,
      });
    },
  );

program
  .command('bind')
  .description('Bind a persona to a channel, or to one conversation on it with --thread')
  .requiredOption('--persona <name>', 'Persona name')
  .requiredOption('--channel <name>', 'Channel name')
  .option(
    '--thread <id>',
    'Bind only this conversation, e.g. a Telegram forum topic "-1001234567890:42" (send /chatid in the topic to get it)',
  )
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { persona: string; channel: string; thread?: string; config: string }) => {
    await bindCommand({
      persona: opts.persona,
      channel: opts.channel,
      ...(opts.thread !== undefined ? { thread: opts.thread } : {}),
      configPath: opts.config,
    });
  });

program
  .command('unbind')
  .description('Remove a persona-channel binding, or one conversation binding with --thread')
  .requiredOption('--persona <name>', 'Persona name')
  .requiredOption('--channel <name>', 'Channel name')
  .option('--thread <id>', 'Remove the binding of this one conversation only')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { persona: string; channel: string; thread?: string; config: string }) => {
    await unbindCommand({
      persona: opts.persona,
      channel: opts.channel,
      ...(opts.thread !== undefined ? { thread: opts.thread } : {}),
      configPath: opts.config,
    });
  });

program
  .command('add-mcp')
  .description('Add an MCP server to a skill')
  .requiredOption('--skill <name>', 'Skill name')
  .requiredOption('--name <name>', 'MCP server name')
  .requiredOption('--transport <type>', 'Transport type (stdio, sse, http)')
  .option('--command <cmd>', 'Command to run (required for stdio)')
  .option('--args <args...>', 'Command arguments (space-separated)')
  .option('--url <url>', 'Server URL (required for sse/http)')
  .option('--headers <pairs>', 'HTTP headers (KEY=VALUE,KEY2=VALUE2; use ${ENV_VAR} for secrets)')
  .option('--auth <kind>', 'HTTP auth mode (oauth2)')
  .option('--client-id-env <name>', 'Environment variable containing a pre-registered OAuth client id')
  .option('--client-secret-env <name>', 'Environment variable containing a pre-registered OAuth client secret')
  .option('--authorization-server-issuer <url>', 'Pinned OAuth authorization-server issuer for a pre-registered client')
  .option('--scopes <scopes...>', 'Explicit OAuth scopes to request during authorization')
  .option('--token-endpoint-auth-method <method>', 'OAuth token auth method (client_secret_post or client_secret_basic)')
  .option('--env <pairs>', 'Stdio environment (KEY=VALUE; use ${ENV_VAR} for secrets)')
  .option('--timeout-ms <ms>', 'Per-request timeout in milliseconds (integer >= 1000)')
  .option('--tool-output-cap <chars>', 'Per-tool output cap in characters (integer >= 0)')
  .option('--skills-dir <path>', 'Skills directory', 'skills')
  .action(
    async (opts: {
      skill: string;
      name: string;
      transport: string;
      command?: string;
      args?: string[];
      url?: string;
      headers?: string;
      auth?: string;
      clientIdEnv?: string;
      clientSecretEnv?: string;
      authorizationServerIssuer?: string;
      scopes?: string[];
      tokenEndpointAuthMethod?: string;
      env?: string;
      timeoutMs?: string;
      toolOutputCap?: string;
      skillsDir: string;
    }) => {
      const auth = opts.auth === 'oauth2'
        ? {
            kind: 'oauth2' as const,
            ...(opts.clientIdEnv ? { clientIdEnv: opts.clientIdEnv } : {}),
            ...(opts.clientSecretEnv ? { clientSecretEnv: opts.clientSecretEnv } : {}),
            ...(opts.authorizationServerIssuer
              ? { authorizationServerIssuer: opts.authorizationServerIssuer }
              : {}),
            ...(opts.scopes ? { scopes: opts.scopes } : {}),
            ...(opts.tokenEndpointAuthMethod
              ? { tokenEndpointAuthMethod: opts.tokenEndpointAuthMethod as 'none' | 'client_secret_post' | 'client_secret_basic' }
              : {}),
          }
        : undefined;
      const envPairs = opts.env ? parseKeyValuePairs(opts.env) : undefined;
      const headerPairs = opts.headers ? parseKeyValuePairs(opts.headers) : undefined;
      let timeoutMs: number | undefined;
      if (opts.timeoutMs !== undefined) {
        const parsed = parseCliDecimalInteger(opts.timeoutMs);
        if (parsed === null || parsed < 1000) {
          console.error(`Error: --timeout-ms must be an integer number of milliseconds >= 1000 (got "${opts.timeoutMs}").`);
          process.exit(1);
          return;
        }
        timeoutMs = parsed;
      }
      let toolOutputCap: number | undefined;
      if (opts.toolOutputCap !== undefined) {
        const parsed = parseCliDecimalInteger(opts.toolOutputCap);
        if (parsed === null) {
          console.error(`Error: --tool-output-cap must be an integer number of characters >= 0 (got "${opts.toolOutputCap}").`);
          process.exit(1);
          return;
        }
        toolOutputCap = parsed;
      }
      if (opts.auth && !auth) {
        console.error(`Error: unsupported MCP auth mode "${opts.auth}". Use "oauth2".`);
        process.exit(1);
        return;
      }
      if (!opts.auth && (
        opts.clientIdEnv
        || opts.clientSecretEnv
        || opts.authorizationServerIssuer
        || opts.scopes
        || opts.tokenEndpointAuthMethod
      )) {
        console.error('Error: OAuth client options require --auth oauth2.');
        process.exit(1);
        return;
      }
      await addMcpCommand({
        skillName: opts.skill,
        name: opts.name,
        transport: opts.transport as 'stdio' | 'sse' | 'http',
        command: opts.command,
        args: opts.args,
        url: opts.url,
        headers: headerPairs,
        auth,
        env: envPairs,
        timeoutMs,
        toolOutputCap,
        skillsDir: opts.skillsDir,
      });
    },
  );

program
  .command('env-check')
  .description('Check environment variables referenced in config and MCP server definitions')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--skills-dir <path>', 'Skills directory', 'skills')
  .action(async (opts: { config: string; skillsDir: string }) => {
    await envCheckCommand({ configPath: opts.config, skillsDir: opts.skillsDir });
  });

program
  .command('remove-channel')
  .description('Remove a channel from talond.yaml')
  .requiredOption('--name <name>', 'Channel name to remove')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { name: string; config: string }) => {
    await removeChannelCommand({ name: opts.name, configPath: opts.config });
  });

program
  .command('remove-persona')
  .description('Remove a persona from talond.yaml')
  .requiredOption('--name <name>', 'Persona name to remove')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { name: string; config: string }) => {
    await removePersonaCommand({ name: opts.name, configPath: opts.config });
  });

program
  .command('config-show')
  .description('Show effective config with env vars substituted (secrets masked)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--show-secrets', 'Show secret values instead of masking them')
  .action(async (opts: { config: string; showSecrets?: boolean }) => {
    await configShowCommand({ configPath: opts.config, showSecrets: opts.showSecrets });
  });

// ---------------------------------------------------------------------------
// Schedule commands (CLI-018 through CLI-020)
// ---------------------------------------------------------------------------

program
  .command('add-schedule')
  .description('Create a scheduled task for a persona')
  .requiredOption('--persona <name>', 'Persona name')
  .requiredOption('--channel <name>', 'Channel to bind the schedule thread to')
  .requiredOption('--cron <expr>', 'Cron expression (5-field)')
  .requiredOption('--label <label>', 'Human-readable label')
  .option('--prompt <prompt>', 'Inline prompt text (mutually exclusive with --prompt-file)')
  .option(
    '--prompt-file <name>',
    "Prompt file basename in the persona's prompts/ dir (without .md), resolved by the scheduler at fire time",
  )
  .option('--script <name>', 'Stored script of the persona to run (mutually exclusive with --prompt and --prompt-file)')
  .option('--input <json>', 'JSON input of the script run (needs --script)')
  .option(
    '--origin <chatId>',
    'Chat the schedule serves (e.g. a Telegram chat_id or <chat_id>:<topic_id>): outbound defaults to it and memory tools reach it with scope "conversation"',
  )
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (opts: {
      persona: string;
      channel: string;
      cron: string;
      label: string;
      prompt?: string;
      promptFile?: string;
      script?: string;
      input?: string;
      origin?: string;
      config: string;
    }) => {
      if (opts.script !== undefined) {
        if (opts.prompt !== undefined || opts.promptFile !== undefined) {
          console.error('Error: --script is mutually exclusive with --prompt and --prompt-file');
          process.exit(1);
          return;
        }
        if (!SCRIPT_NAME_PATTERN.test(opts.script)) {
          console.error(`Error: invalid script name "${opts.script}"`);
          process.exit(1);
          return;
        }
      } else {
        if (opts.input !== undefined) {
          console.error('Error: --input needs --script');
          process.exit(1);
          return;
        }
        if (opts.prompt && opts.promptFile) {
          console.error('Error: --prompt and --prompt-file are mutually exclusive');
          process.exit(1);
          return;
        }
        if (!opts.prompt && !opts.promptFile) {
          console.error('Error: provide one of --prompt, --prompt-file or --script');
          process.exit(1);
          return;
        }
      }
      await addScheduleCommand({
        persona: opts.persona,
        channel: opts.channel,
        cron: opts.cron,
        label: opts.label,
        ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
        ...(opts.promptFile !== undefined ? { promptFile: opts.promptFile } : {}),
        ...(opts.script !== undefined ? { script: opts.script } : {}),
        ...(opts.input !== undefined ? { input: opts.input } : {}),
        ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
        configPath: opts.config,
      });
    },
  );

program
  .command('set-schedule-origin')
  .description(
    'Move a schedule onto the dedicated thread of a chat, so it serves that chat (outbound default, memory scope "conversation")',
  )
  .argument('<scheduleId>', 'Schedule ID (see list-schedules)')
  .requiredOption('--origin <chatId>', 'Chat external ID (e.g. Telegram chat_id or <chat_id>:<topic_id>)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (scheduleId: string, opts: { origin: string; config: string }) => {
    await setScheduleOriginCommand({ scheduleId, origin: opts.origin, configPath: opts.config });
  });

program
  .command('list-schedules')
  .description('List all scheduled tasks')
  .option('--persona <name>', 'Filter by persona name')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { config: string; persona?: string }) => {
    await listSchedulesCommand({ configPath: opts.config, persona: opts.persona });
  });

// ---------------------------------------------------------------------------
// OAuth for HTTP MCP servers
// ---------------------------------------------------------------------------

program
  .command('auth-mcp')
  .description('One-time interactive OAuth dance for an HTTP MCP server')
  .argument('<selector>', 'Skill + server in "<skill>:<server>" form (e.g. "glean:glean")')
  .option(
    '--headless',
    'Headless mode: print the auth URL + SSH forward command; do not open a browser',
    false,
  )
  .option(
    '--docker',
    'Docker Desktop mode: use the localhost-published callback and print the auth URL for the host browser',
    false,
  )
  .option('--port <port>', 'Localhost callback port (default 8788)', (v) => Number.parseInt(v, 10))
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--skills-dir <path>', 'Path to the skills/ directory', 'skills')
  .action(
    async (
      selector: string,
      opts: { headless: boolean; docker: boolean; port?: number; config: string; skillsDir: string },
    ) => {
      const { loadConfig } = await import('../core/config/config-loader.js');
      const configResult = loadConfig(opts.config);
      if (configResult.isErr()) {
        console.error(`Error loading config: ${configResult.error.message}`);
        process.exit(1);
        return;
      }
      // Resolve `dataDir` from the exact same config field the daemon uses
      // in daemon-bootstrap.ts (`resolve(config.dataDir)`). Using a
      // different source (e.g. derived from `storage.path`) would cause
      // talonctl to write tokens to one directory and the daemon to read
      // from another, producing "no cached tokens" failures at runtime
      // even after a successful auth flow.
      const dataDir = resolve(configResult.value.dataDir);
      try {
        await authMcp({
          selector,
          dataDir,
          skillsDir: opts.skillsDir,
          headless: opts.headless,
          dockerMode: opts.docker,
          ...(opts.port !== undefined ? { callbackPort: opts.port } : {}),
        });
      } catch (cause) {
        if (cause instanceof AuthMcpError) {
          console.error(`auth-mcp: ${cause.message}`);
        } else {
          console.error(`auth-mcp: ${(cause as Error).message ?? String(cause)}`);
        }
        process.exit(1);
      }
    },
  );

program
  .command('remove-schedule')
  .description('Permanently delete a scheduled task')
  .argument('<schedule-id>', 'Schedule ID to remove')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (scheduleId: string, opts: { config: string }) => {
    await removeScheduleCommand({ scheduleId, configPath: opts.config });
  });

// ---------------------------------------------------------------------------
// Sub-agent commands
// ---------------------------------------------------------------------------

program
  .command('run-subagent')
  .description('Manually invoke a sub-agent for testing (no daemon required)')
  .requiredOption('--name <name>', 'Sub-agent name (e.g. "session-summarizer")')
  .requiredOption('--input <json>', 'JSON input for the sub-agent')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .option('--subagents-dir <path>', 'Sub-agents directory (overrides config default)')
  .action(async (opts: { name: string; input: string; config: string; subagentsDir?: string }) => {
    await runSubAgentCommand({
      name: opts.name,
      input: opts.input,
      configPath: opts.config,
      subagentsDir: opts.subagentsDir,
    });
  });

// ---------------------------------------------------------------------------
// Provider commands
// ---------------------------------------------------------------------------

program
  .command('list-providers')
  .description('List all configured providers from agentRunner and backgroundAgent')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { config: string }) => {
    await listProvidersCommand({ configPath: opts.config });
  });

program
  .command('add-provider')
  .description('Add a provider to agentRunner, backgroundAgent, or both')
  .requiredOption('--name <name>', 'Provider name (e.g. gemini-cli)')
  .option(
    '--type <type>',
    'Provider implementation type when the provider name is an alias (e.g. openai-compatible)',
  )
  .requiredOption('--command <cmd>', 'CLI binary path (e.g. gemini or /usr/local/bin/gemini)')
  .option('--context <ctx>', 'Context: agent-runner, background, or both', 'both')
  .option('--context-window <tokens>', 'Context window size in tokens', '200000')
  .option(
    '--context-enabled <enabled>',
    'Enable context management for agent-runner providers (true/false)',
  )
  .option(
    '--trigger-metric <metric>',
    'Context rotation trigger metric (input_tokens, cache_read_input_tokens, cache_creation_input_tokens, or cache_total_input_tokens)',
  )
  .option('--threshold-ratio <ratio>', 'Context rotation threshold ratio 0-1 float', '0.5')
  .option('--recent-message-count <count>', 'Recent messages to preserve in fresh sessions', '10')
  .option(
    '--summarizer <name>',
    'Subagent name used for session summarization',
    'session-summarizer',
  )
  .option('--enabled', 'Enable the provider immediately (default: disabled)')
  .option('--default-model <model>', 'Set options.defaultModel (e.g. gemini-2.5-pro)')
  .option('--base-url <url>', 'Set options.baseUrl for OpenAI-compatible providers')
  .option('--provider-id <id>', 'Set options.providerId for OpenAI-compatible credential lookup')
  .option('--tool-output-cap <chars>', 'Set options.toolOutputCap for OpenAI-compatible providers')
  .option(
    '--api-mode <mode>',
    'OpenAI-compatible API mode: chat-completions or responses',
  )
  .option(
    '--session-mode <mode>',
    'OpenAI-compatible session mode: none or previous_response_id',
  )
  .option(
    '--omlx-responses',
    'Deprecated alias for --api-mode responses --session-mode previous_response_id',
  )
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (opts: {
      name: string;
      type?: string;
      command: string;
      context: string;
      contextWindow: string;
      contextEnabled?: string;
      triggerMetric?: string;
      thresholdRatio: string;
      recentMessageCount: string;
      summarizer: string;
      enabled?: boolean;
      defaultModel?: string;
      baseUrl?: string;
      providerId?: string;
      toolOutputCap?: string;
      apiMode?: string;
      sessionMode?: string;
      omlxResponses?: boolean;
      config: string;
    }) => {
      await addProviderCommand({
        name: opts.name,
        type: opts.type,
        command: opts.command,
        context: opts.context as 'agent-runner' | 'background' | 'both',
        contextWindowTokens: parseInt(opts.contextWindow, 10),
        contextEnabled:
          opts.contextEnabled === undefined ? undefined : parseBooleanOption(opts.contextEnabled),
        triggerMetric: opts.triggerMetric as
          | 'input_tokens'
          | 'cache_read_input_tokens'
          | 'cache_creation_input_tokens'
          | 'cache_total_input_tokens'
          | undefined,
        thresholdRatio: parseFloat(opts.thresholdRatio),
        recentMessageCount: parseInt(opts.recentMessageCount, 10),
        summarizer: opts.summarizer,
        enabled: opts.enabled ?? false,
        defaultModel: opts.defaultModel,
        baseUrl: opts.baseUrl,
        providerId: opts.providerId,
        toolOutputCap:
          opts.toolOutputCap === undefined ? undefined : parseInt(opts.toolOutputCap, 10),
        apiMode: opts.apiMode,
        sessionMode: opts.sessionMode,
        omlxResponses: opts.omlxResponses ?? false,
        configPath: opts.config,
      });
    },
  );

program
  .command('set-default-provider')
  .description('Switch the default provider for agent-runner or background context')
  .requiredOption('--name <name>', 'Provider name to set as default')
  .requiredOption('--context <ctx>', 'Context: agent-runner or background')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { name: string; context: string; config: string }) => {
    await setDefaultProviderCommand({
      name: opts.name,
      context: opts.context as 'agent-runner' | 'background',
      configPath: opts.config,
    });
  });

program
  .command('test-provider')
  .description('Test a provider by running a version check and minimal prompt')
  .requiredOption('--name <name>', 'Provider name to test')
  .option('--context <ctx>', 'Context: agent-runner or background', 'agent-runner')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { name: string; context: string; config: string }) => {
    await testProviderCommand({
      name: opts.name,
      context: opts.context as 'agent-runner' | 'background',
      configPath: opts.config,
    });
  });

program
  .command('list-threads')
  .description(
    'List persisted threads for a channel, including external IDs and latest provider info',
  )
  .requiredOption('--channel <name>', 'Channel name')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action((opts: { channel: string; config: string }) => {
    listThreadsCommand({
      channel: opts.channel,
      configPath: opts.config,
    });
  });

program
  .command('move-context')
  .description(
    'Move (or with --copy, copy) memory and message history from one conversation to another, e.g. from a main chat into a Telegram topic',
  )
  .requiredOption('--channel <name>', 'Channel name of the source conversation')
  .requiredOption(
    '--from <id>',
    'Source thread external ID. Use `talonctl list-threads --channel <name>` to discover values.',
  )
  .requiredOption(
    '--to <id>',
    'Target thread external ID, e.g. a Telegram topic "-1001234567890:42" (send /chatid in the topic)',
  )
  .option('--to-channel <name>', 'Channel of the target conversation, when it differs')
  .option('--copy', 'Leave the source conversation unchanged instead of emptying it')
  .option('--memory-only', 'Carry memory items and notebook files only, not the message history')
  .option('--dry-run', 'Show what would be moved without changing anything')
  .option('--yes', 'Bypass the confirmation prompt')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (opts: {
      channel: string;
      from: string;
      to: string;
      toChannel?: string;
      copy?: boolean;
      memoryOnly?: boolean;
      dryRun?: boolean;
      yes?: boolean;
      config: string;
    }) => {
      await moveContextCommand({
        channel: opts.channel,
        from: opts.from,
        to: opts.to,
        ...(opts.toChannel !== undefined ? { toChannel: opts.toChannel } : {}),
        copy: opts.copy === true,
        memoryOnly: opts.memoryOnly === true,
        dryRun: opts.dryRun === true,
        yes: opts.yes === true,
        configPath: opts.config,
      });
    },
  );

program
  .command('reset-provider-affinity')
  .description(
    'Reset provider affinity for channel threads. Use --all for all threads or --external-id for one.',
  )
  .requiredOption('--channel <name>', 'Channel name')
  .option(
    '--external-id <id>',
    'Thread external ID. Use `talonctl list-threads --channel <name>` to discover values.',
  )
  .option('--all', 'Reset affinity for all threads on this channel')
  .option('--yes', 'Bypass the confirmation prompt')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (opts: {
      channel: string;
      externalId?: string;
      all?: boolean;
      yes?: boolean;
      config: string;
    }) => {
      if (!opts.all && !opts.externalId) {
        console.error('Error: specify --external-id <id> or --all');
        process.exit(1);
        return;
      }
      if (opts.all && opts.externalId) {
        console.error('Error: --all and --external-id are mutually exclusive');
        process.exit(1);
        return;
      }
      await resetProviderAffinityCommand({
        channel: opts.channel,
        externalId: opts.externalId,
        all: opts.all,
        yes: opts.yes,
        configPath: opts.config,
      });
    },
  );

// ---------------------------------------------------------------------------
// WhatsApp Baileys authentication
// ---------------------------------------------------------------------------

program
  .command('whatsapp-auth')
  .description('Authenticate a WhatsApp Baileys channel by scanning a QR code')
  .option('--auth-dir <path>', 'Directory to store auth credentials', './baileys-auth')
  .option('--timeout <seconds>', 'Seconds to wait for QR scan', '120')
  .action(async (opts: { authDir: string; timeout: string }) => {
    const DEFAULT_TIMEOUT_SECONDS = 120;
    const parsedTimeout = parseInt(opts.timeout, 10);
    const timeout =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : (() => {
            console.error(
              `Invalid --timeout value "${opts.timeout}". Falling back to default of ${DEFAULT_TIMEOUT_SECONDS} seconds.`,
            );
            return DEFAULT_TIMEOUT_SECONDS;
          })();

    await whatsappAuthCommand({
      authDir: opts.authDir,
      timeout,
    });
  });

// ---------------------------------------------------------------------------
// Script commands (read-only)
// ---------------------------------------------------------------------------

/** Parses an optional version number option. Exits with an error when it is not a positive integer. */
function parseVersionOption(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`${flag} must be a positive integer`);
    process.exit(1);
  }
  return parsed;
}

const script = program
  .command('script')
  .description('Show stored scripts, their versions and runs (read-only)');

script
  .command('list')
  .description('List stored scripts with their newest, approved and last-run state')
  .option('--persona <name>', 'Filter by persona name')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { persona?: string; config: string }) => {
    await scriptListCommand({ configPath: opts.config, persona: opts.persona });
  });

script
  .command('show <persona> <name>')
  .description('Show the versions of a script, optionally with its code')
  .option('--version <n>', 'Show only this version number')
  .option('--code', 'Print the files of the version (the newest unless --version is given)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (
      persona: string,
      name: string,
      opts: { version?: string; code?: boolean; config: string },
    ) => {
      let version: number | undefined;
      if (opts.version !== undefined) {
        version = Number(opts.version);
        if (!Number.isInteger(version) || version < 1) {
          console.error('--version must be a positive integer');
          process.exit(1);
          return;
        }
      }
      await scriptShowCommand({
        configPath: opts.config,
        persona,
        name,
        ...(version !== undefined ? { version } : {}),
        ...(opts.code !== undefined ? { code: opts.code } : {}),
      });
    },
  );

script
  .command('diff <persona> <name>')
  .description('Show the added and removed files and the diff between two versions of a script')
  .option('--from <n>', 'Older version to compare against (default: its baseline)')
  .option('--to <n>', 'Newer version (default: the newest)')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (persona: string, name: string, opts: { from?: string; to?: string; config: string }) => {
      const from = parseVersionOption('--from', opts.from);
      const to = parseVersionOption('--to', opts.to);
      await scriptDiffCommand({
        configPath: opts.config,
        persona,
        name,
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      });
    },
  );

script
  .command('runs <persona> <name>')
  .description('List the recent runs of all versions of a script')
  .option('--limit <n>', 'Maximum number of runs to show', String(DEFAULT_RUN_LIMIT))
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (persona: string, name: string, opts: { limit: string; config: string }) => {
    const limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      console.error('--limit must be a positive integer');
      process.exit(1);
      return;
    }
    await scriptRunsCommand({ configPath: opts.config, persona, name, limit });
  });

// ---------------------------------------------------------------------------
// A2A commands
// ---------------------------------------------------------------------------

const a2a = program
  .command('a2a')
  .description('Agent-to-agent task management (testing and monitoring)');

a2a
  .command('list')
  .description('List A2A tasks with optional filters')
  .option(
    '--status <state>',
    'Filter by task state (submitted, working, completed, failed, canceled)',
  )
  .option('--target <persona>', 'Filter by target persona name')
  .option('--limit <n>', 'Maximum number of tasks to show', '20')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(async (opts: { status?: string; target?: string; limit: string; config: string }) => {
    const limit = parseInt(opts.limit, 10);
    if (isNaN(limit) || limit < 1) {
      console.error('--limit must be a positive integer');
      process.exit(1);
    }
    await a2aListCommand({
      configPath: opts.config,
      status: opts.status,
      target: opts.target,
      limit,
    });
  });

a2a
  .command('send <target-persona> <message>')
  .description('Submit a manual A2A task to a persona (for testing)')
  .option('--source <persona>', 'Source persona name (defaults to "cli")', 'cli')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (targetPersona: string, message: string, opts: { source: string; config: string }) => {
      await a2aSendCommand({
        configPath: opts.config,
        targetPersona,
        message,
        sourcePersona: opts.source,
      });
    },
  );

a2a
  .command('cancel <taskId>')
  .description('Cancel an A2A task (stops an in-flight run when talond is running)')
  .option('--reason <text>', 'Reason recorded on the canceled task')
  .option('--ipc-dir <path>', 'IPC directory (overrides config default)')
  .option('--timeout <ms>', 'Milliseconds to wait for the daemon before falling back to the database', '5000')
  .option('--config <path>', 'Path to talond.yaml', DEFAULT_CONFIG_PATH)
  .action(
    async (
      taskId: string,
      opts: { reason?: string; ipcDir?: string; timeout: string; config: string },
    ) => {
      await a2aCancelCommand({
        configPath: opts.config,
        taskId,
        reason: opts.reason,
        ipcDir: opts.ipcDir,
        timeoutMs: parseInt(opts.timeout, 10),
      });
    },
  );

// ---------------------------------------------------------------------------
// Run commands
// ---------------------------------------------------------------------------

const run = program
  .command('run')
  .description('In-flight agent runs of the running daemon (list, stop)');

run
  .command('list')
  .description('List agent runs that are in flight right now')
  .option('--ipc-dir <path>', 'IPC directory (overrides config default)')
  .option('--timeout <ms>', 'Milliseconds to wait for the daemon', '5000')
  .action(async (opts: { ipcDir?: string; timeout: string }) => {
    await runListCommand({ ipcDir: opts.ipcDir, timeoutMs: parseInt(opts.timeout, 10) });
  });

run
  .command('cancel <target>')
  .description(
    'Stop an in-flight run by run ID, or the foreground run of a thread by thread ID (like /stop in the chat)',
  )
  .option('--ipc-dir <path>', 'IPC directory (overrides config default)')
  .option('--timeout <ms>', 'Milliseconds to wait for the daemon', '5000')
  .action(async (target: string, opts: { ipcDir?: string; timeout: string }) => {
    await runCancelCommand({
      target,
      ipcDir: opts.ipcDir,
      timeoutMs: parseInt(opts.timeout, 10),
    });
  });

program.parse();
