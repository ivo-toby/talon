<p align="center">
    <img src="assets/logo-inverted/talon-logo-inverted.png" alt="Talon" width="200" />
  </p>

# Talon

**Self-hosted AI agents that work where you do.**

[![Node](https://img.shields.io/badge/node-%3E%3D24-blue)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-AGPL--3.0-green)](LICENSE)
[![TypeScript](https://img.shields.io/badge/typescript-strict-blue)](https://www.typescriptlang.org)

---

## What is Talon?

Talon (`talond`) is a daemon that runs AI personas on your own hardware. You talk to a persona through the chat channels that you already use: Telegram, Slack, WhatsApp, email, a terminal or your browser. Each persona has its own system prompt, model provider, tools and capabilities.

Talon gets work done in two ways:

- **The agent.** A model reads your message, reasons about it, calls tools and writes an answer. Use it for work that needs judgment.
- **Scripts.** A script is a small TypeScript program for a routine with fixed steps. An agent writes it, you approve it in the chat, and a schedule runs it in a Docker container. No model runs between the tool calls, so a run costs no model tokens between the tool calls.

|  | Agent | Script |
| --- | --- | --- |
| Who decides the steps | The model, at each turn | The approved code |
| Model tokens | Each step of each run | None between tool calls |
| Where it runs | The provider runtime on the host | A new Docker container for each run |
| What changes it | A new message | A new version and a new approval |
| Good for | Questions, judgment, new tasks | Routines that repeat, such as a daily mail summary |

Talon is self-hosted software, not a hosted AI service. Talon keeps its data in a local SQLite database. External model providers and MCP servers get only the data that you send to them.

### Why Talon?

- **Use the tools you already have.** Connect chat channels, schedules, skills and MCP servers to one assistant.
- **Run it where you choose.** You deploy Talon yourself and select the model endpoint and the integrations.
- **Keep working after the message.** A durable queue, persistent threads and background agents keep work alive across restarts and long tasks.
- **Make routines cheap and predictable.** The agent can write a script for a task that is the same each day. After your approval, the routine runs with no model and no model tokens between the tool calls.
- **Set clear limits.** A persona gets only the host-tool capabilities that you give it. Talon writes each side effect on the host to the audit log. A script runs only the exact version that you approved.
- **Combine personas.** Use one persona for one job, or let personas hand tasks to each other.

---

## Set up with a coding agent

A coding agent can set up Talon with you. Clone the repository, or extract the starter bundle, and open a coding agent in that folder. In the repository the skills are in `.agents/skills/`. The starter bundle ships them in `.claude/skills/`, which Claude Code reads; another agent can read that folder if you point it there. Ask the agent to set up Talon.

- `talon-setup` is for an install from source. It checks the environment, helps you pick a provider and channels, writes the config with `talonctl` commands, and checks the result with `talonctl doctor` and `talonctl test-provider`.
- `talon-setup-docker` is for the starter bundle. It asks about the provider and the channel one question at a time, helps you fill in `.env` and `config/talond.yaml`, starts the daemon, and checks it with `talonctl doctor`.
- The `add-<channel>` skills (for example `add-telegram` and `add-slack`) add one channel later.

The skills never ask for a secret. Real tokens go in `.env`. If you prefer to do it by hand, use the quick starts below.

---

## Quick start (Docker)

This is the fastest way to run Talon. You do not clone, build or install a toolchain. Download
the starter bundle, add your tokens, and start it:

```bash
# 1. Download and extract the starter bundle
curl -fsSL https://github.com/ivo-toby/talon/releases/latest/download/talon-starter.tar.gz | tar xz
cd talon-starter

# 2. Install the talonctl helper (no sudo)
./install.sh

# 3. Configure
cp .env.example .env                              # add your bot token + provider key
cp config/talond.example.yaml config/talond.yaml  # set allowedChatIds, pick a provider

# 4. Run
docker compose up -d
talonctl status
```

The daemon image is at `ghcr.io/ivo-toby/talond`, for linux/amd64 and linux/arm64,
with a `:latest` tag and a tag for each release. The compose file pulls the image.
You build nothing.

**Guided setup.** The bundle has a setup skill. See [Set up with a coding agent](#set-up-with-a-coding-agent).

**Scripts are not supported in the Docker deployment.** Talon starts a script container through the Docker socket. Do not mount that socket into the talond container. To use scripts, run Talon from source. See [Host safety](docs/manual/scripts.md#host-safety).

Full bundle reference: [`starter/README.md`](starter/README.md).

## Quick start (from source)

Use this path for a systemd service or for development. You need Node.js 24 or later, Docker and a model provider: an OpenAI-compatible endpoint (a base URL, and an API key if it needs one), or an authenticated Claude Code, Codex CLI or Gemini CLI.

```bash
git clone https://github.com/ivo-toby/talon.git && cd talon
npm install && npm run build
npx talonctl setup && npx talonctl doctor
node dist/index.js --config talond.yaml
```

The daemon starts with no channel and no persona. Add a channel and a persona first, see Deployment.

The full steps, the systemd service and the wake-only timer are in [Deployment](docs/manual/deployment.md).

---

## How it works

A message from a channel goes through these steps:

```
Channel connector → MessagePipeline (normalize, dedup, route, persist)
  → Durable queue (SQLite, FIFO per thread)
  → QueueProcessor (limits how many runs are active)
  → AgentRunner (runs the persona's provider)
  → Host-tools bridge (MCP on a Unix socket, filtered by capability)
  → Channel connector (formats and sends the answer)
```

The agent uses Talon through host tools: schedules, channels, memory, HTTP, the database, sub-agents, background agents and scripts. The persona's capabilities decide which of these tools the agent sees. The diagrams and the details are in [Architecture](docs/manual/architecture.md), and the core tools are in [Host tools](docs/manual/host-tools.md).

### How a script is made

You ask for a routine, for example "each morning, sort my new mail and send me a summary". The agent asks you what the script must do, one question at a time. It writes a specification in plain language (What, Where, When, Not and Steps) and shows it to you. After your yes, it writes the code, a manifest of the tools and channels, and unit tests. Talon runs the unit tests with fixed tool answers, and then does one dry run on real data: read tools run, and Talon records each write and skips it. Talon sends you a message with the specification, the tools that the script read, each write that it wanted to do, and a one-time code. You read the planned writes and answer `/approve <code>`. Then a schedule runs the approved version. Before each run, Talon checks that the files still match the approved hash. The full flow is in [Scripts](docs/manual/scripts.md).

To turn on scripts on a source install:

1. Pull a Node.js 22.18+ image. Talon does not pull it. Copy the digest from `docker image inspect`.
2. Add a `scripts` section to `talond.yaml`. The section is fixed for the life of the process, so restart Talon after a change.

   ```yaml
   scripts:
     enabled: true
     root: data/scripts
     image: node@sha256:<64 hex>   # a Node.js 22.18+ image that is present locally
     dockerSocket: /run/user/<uid>/docker.sock   # rootless Docker, see Host safety
     approvalTtlMinutes: 1440
   ```

3. Give the persona the capability labels:

   | Label | Effect |
   | ----- | ------ |
   | `script.manage:own` | The agent can write, test and send a script for approval with `script_manage` |
   | `script.run:*` | The persona can run each of its approved scripts |
   | `script.run:<name>` | The persona can run the approved script with that name |

A schedule that runs a script has a `script` field in its payload, and Talon enqueues nothing for an agent:

```json
{ "label": "Mail intake", "script": "mail-intake", "input": { "quiet": true } }
```

The agent makes the schedule with `schedule_manage`, or you run `talonctl add-schedule --script <name>`.

To stop a script, remove its `script.run` label from the persona and reload, or remove its schedule.

---

## Features

### Home Assistant add-on

Home Assistant users can install Talon using the [Home Assistant add-on](talon-haos/README.md). It provides a managed daemon, an ingress-protected terminal and private persistent workspaces. See the add-on documentation for storage, access restrictions and upgrade considerations. The add-on image is versioned separately from the daemon.

### Channels

- Telegram (long polling)
- Slack (Socket Mode)
- Discord (gateway events and the REST API, inbound messages are not implemented yet)
- WhatsApp, through Baileys (WhatsApp Web) or the Business Cloud API
- Email (IMAP polling and SMTP)
- Terminal, through the `talonctl chat` client
- Browser voice (see below)

You can run more than one connector of the same type. On Claude Code and the OpenAI-compatible provider, a message that you send during a run steers the agent. `/stop` stops the run. On Telegram and WhatsApp the agent sees replies and reactions, and a Telegram forum topic is a separate conversation. See [Channels](docs/manual/channels.md) and [Telegram topic workspaces](docs/manual/telegram-topics.md).

### Providers

You choose the provider: Claude Code, Codex CLI, Gemini CLI or an OpenAI-compatible endpoint (Ollama, vLLM, Groq, OpenAI and others). When no default is set, Talon uses an enabled OpenAI-compatible provider (by name or `type`), else an enabled `claude-code`, else the first enabled provider. Foreground and background work can use different providers. Each provider has its own context window and session rotation policy. See [Providers](docs/manual/providers.md), [Configuration](docs/manual/configuration.md) and the [Config reference](docs/manual/config-reference.md).

### Personas and capabilities

A persona has a system prompt, a provider, a model, skills, sub-agents and capabilities. Capabilities are default-deny: a persona gets only the tools that its `capabilities.allow` list names. `requireApproval` is not an approval gate today. A label in that list shows the tool the same as `allow`. The one exception is `script.run`, which asks you in the chat before a run that the agent starts. An example:

```yaml
personas:
  - name: alfred
    description: Personal assistant
    model: claude-sonnet-5-5
    provider: claude-code
    systemPromptFile: personas/alfred/system.md
    skills:
      - web-search
      - calendar
    capabilities:
      allow:
        - channel.send:telegram
        - schedule.manage
        - memory.access
        - script.manage:own
        - script.run:*
```

Most changes to the configuration, personas and skills take effect without a restart. See [Personas](docs/manual/personas.md).

### Skills and MCP

A skill is a declarative bundle of prompts and MCP servers, with no executable code. Talon puts only the name and the description of each skill in the system prompt. The agent uses the `skill_load` tool to load the full skill. MCP servers can use stdio, HTTP or SSE, and HTTP servers can use OAuth. See [Skills and MCP](docs/manual/skills-and-mcp.md).

### Sub-agents and background agents

Sub-agents send mechanical tasks (file search, memory retrieval, memory grooming, summaries, image questions) to a cheaper model, with model overrides and failover. Background agents are long-running provider workers that do not block the conversation. A persona can send its background work to a different provider and model. See [Sub-agents](docs/manual/sub-agents.md) and [Background agents](docs/manual/background-agents.md).

### Scripts

An agent writes a TypeScript script, Talon tests it and does a dry run, and you approve the exact version with a one-time code. A schedule then runs it in a Docker container with no model step between the tool calls. A script can call Talon tools and the MCP tools of its persona. The manifest can also allow one model request or a decision model. The feature is off by default and experimental. See [Scripts](docs/manual/scripts.md).

### Scheduling

Agents create, change and delete their own cron schedules with the `schedule_manage` tool. A scheduled task goes through the same queue as a message. A schedule can also run an approved script, and then no agent runs. See [Scheduling](docs/manual/scheduling.md).

### Memory

Each thread has a workspace with a transcript, notes that you can edit, structured memory (facts and summaries) and artifacts. A rolling context window rotates long sessions and adds a compressed history to the new session. See [Architecture](docs/manual/architecture.md#memory-system) and [Sub-agents](docs/manual/sub-agents.md#rolling-context-window).

### Images

You can send photos on Telegram, WhatsApp or email. A vision sub-agent answers questions about them and saves the answers as text Findings. The main agent stays text-only, so a persona on a text-only model can work with images too. See [Images](docs/manual/images.md).

### Browser voice

An opt-in voice channel at `/voice/` uses authenticated WebRTC sessions. It uses the durable queue and the policy of a normal persona. See [Browser voice](docs/manual/voice.md).

### Agent-to-agent (A2A)

A persona can give a task to another persona with `persona_send` and get the result later. Talon uses the task model of Google's A2A protocol, in-process only. See [A2A](docs/manual/a2a.md).

### Sandboxed execution (Sprites)

Background agents can do their work in isolated [Sprites.dev](https://sprites.dev) Firecracker VMs, with file transfer, checkpoints and automatic cleanup. See [Execution environments](docs/manual/execution-environments.md).

### Observability

Talon can send a trace of each agent run to Langfuse (cloud or self-hosted) through OpenTelemetry. When Langfuse is off, Talon makes no Langfuse network calls. Talon records token usage per run in the `runs` table. See [Observability](docs/manual/observability.md).

---

## Security in brief

- **Default-deny capabilities.** A capability label must allow each host tool for a persona. Talon writes each side effect to the audit log.
- **Provider-native tools are off by default.** A provider's own shell and file tools run on the host as the daemon's user. A persona gets them only with `nativeTools: true`. Give this only to personas that need a host shell and that only trusted people talk to.
- **Approval codes never reach the model.** The message pipeline handles `/approve <code>` before a thread or an agent sees it. A tool result never holds a code, so a model cannot approve a script.
- **Host safety for scripts.** Talon starts script containers through the Docker socket, and access to a rootful Docker socket is root on the host. Run Talon with scripts on a dedicated VM, or use rootless Docker and point `scripts.dockerSocket` at its socket. For a persona with `nativeTools: true`, a script approval is not a security boundary.
- **Secrets stay out of the configuration file.** Use `${ENV_VAR}` substitution for credentials.

See [Security](docs/manual/security.md) and the Host safety part of [Scripts](docs/manual/scripts.md#host-safety).

---

## Documentation

- [Talon manual](docs/manual/README.md): the full reference, page by page.
- [Setup guide](docs/setup-guide.md): a native deployment, step by step.
- [Starter bundle](starter/README.md): the Docker deployment.
- Agent skills in [`.agents/skills/`](.agents/skills/): guided setup with a coding agent, for example `talon-setup`, `talon-setup-docker` and the `add-<channel>` skills.

---

## Is Talon a fit?

Talon is for operators of self-hosted software who want to connect AI to
their own channels and services. Talon is not a consumer assistant and not a
hosted SaaS. It does not make an external model provider, integration or
automation safe. Your configuration and your review do that.

## Development

Build with `npm run build`, test with `npm test`, and lint with `npm run lint`.
See [Development](docs/manual/development.md) for the full workflow and the code conventions.

## License

[AGPL-3.0](LICENSE)
