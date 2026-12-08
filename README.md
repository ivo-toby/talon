<p align="center">
    <img src="assets/logo-inverted/talon-logo-inverted.png" alt="Talon" width="200" />
  </p>

# Talon

**Self-hosted AI agents that work where you do.**

[![Tests](https://img.shields.io/badge/tests-2135%20passing-brightgreen)](#testing)
[![Node](https://img.shields.io/badge/node-%3E%3D24-blue)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-AGPL--3.0-green)](LICENSE)
[![TypeScript](https://img.shields.io/badge/typescript-strict-blue)](https://www.typescriptlang.org)

---

## What is Talon?

Talon is an open-source runtime for long-lived AI workflows. Connect a persona to the channels and tools you already use, choose its model provider and tool boundaries, and run it on infrastructure you control.

It is for operators who want more than another chat window: a personal or small-team assistant that can retain context, run scheduled work, and use explicitly configured integrations. Talon is self-hosted software, not a hosted AI service. External model providers and MCP servers receive only the data you choose to send to them.

### Why Talon?

- **Useful across your existing tools** — connect chat channels, schedules, skills, and MCP integrations around one assistant.
- **Runs where you choose** — deploy Talon yourself and select the model endpoint and integrations that fit your needs.
- **Built to keep working** — a durable queue, persistent threads, and background execution support work that outlives a single message.
- **Explicit boundaries** — personas receive only configured host-tool capabilities; host-side effects are audit logged.
- **Composable by design** — use one persona for one job or route work among specialised personas when the workflow warrants it.

---

## Quick start (Docker)

The fastest way to run Talon — no clone, no build, no toolchain. Download
the starter bundle, add your tokens, and bring it up:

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

The daemon image is published to `ghcr.io/ivo-toby/talond` — multi-arch
(linux/amd64 + linux/arm64), `:latest` plus per-release tags. The compose
file pulls it for you; there is nothing to build.

**Guided setup with Claude Code.** The bundle ships a setup skill — run
`claude` in the extracted folder and type `/talon-setup-docker` to be
walked through provider choice, channel config, and first boot
conversationally.

Full bundle reference: [`starter/README.md`](starter/README.md). Prefer
running from a source clone as a systemd service? See
[Quick start (from source)](#quick-start-from-source).

### Is Talon a fit?

Talon is a good fit if you are comfortable operating self-hosted software and
want to connect AI to your own channels and services. It is not a consumer
assistant, a hosted SaaS, or a guarantee that an external model provider,
integration, or automation is safe without your configuration and review.

---

## Features

### Channels

- **Telegram** — Long polling with MarkdownV2 formatting
- **Slack** — Socket Mode with mrkdwn formatting
- **Terminal** — WebSocket server with `talonctl chat` client, rendered markdown output, persistent threads
- **Discord** — Gateway events with REST API, rate limit handling _(inbound not yet implemented)_
- **WhatsApp** — WhatsApp Web bridge via Baileys, supports dedicated number or self-chat mode
- **Email** — IMAP polling + SMTP send (imapflow / nodemailer), thread tracking via References / In-Reply-To headers _(IMAP polling verified against a live KPN mailbox; SMTP send not yet verified live)_
- **Browser voice** — Opt-in authenticated WebRTC sessions at `/voice/`, backed by the durable queue and configured persona policy
- **Steer a running agent** — A message you send while the agent is still working reaches the run mid-turn, so "put 5 milk on the list… oh wait, make that 2" just works (claude-code, openai-compatible). See [Steering a Run](#steering-a-run)
- **Stop a running agent** — Send `/stop` (or `/cancel`) in the chat to abort the run that is working on your message, or use `talonctl run cancel`. See [Stopping a Run](#stopping-a-run)
- **Replies, threads and reactions** — On Telegram and WhatsApp the agent sees which message a user replied to, can answer as a native reply, can react with an emoji instead of writing (👍 for "understood"), and is told when a user reacts to one of its messages. Telegram forum topics are separate conversations. See [Replies, Threads and Reactions](#replies-threads-and-reactions)

### Agent System

- **Persona-per-channel** — Each channel gets its own agent with a dedicated system prompt, model, tools, and capabilities
- **Provider-based execution** — Agents run through the configured provider runtime (Claude uses the Anthropic SDK path; Gemini and Codex use CLI strategies)
- **Per-thread memory** — Each conversation thread gets its own workspace with transcript, working memory, and artifacts
- **Skills** — Modular prompt and tool bundles with lazy loading (metadata-only in system prompt, full content on demand)
- **MCP integration** — Connect external MCP tool servers via stdio, HTTP, or SSE; Talon applies persona policy to its own host-tools bridge
- **Image understanding** — Upload photos on Telegram, WhatsApp, or email; a configurable vision sub-agent answers questions about them and saves textual Findings. The main agent stays text-only. See [Images](#images)
- **Scripts**: a schedule can run an approved TypeScript script in a Docker container with no model in the loop. You approve the dry-run behavior with a one-time code in the chat. Off by default. See [Scripts](#scripts)

### Provider choice

Choose the model runtime that fits your deployment. Talon keeps personas, channels, scheduling, and host-tool policy in its own layer while provider adapters execute the model call.

Under the hood, the provider layer separates the daemon from the model runtime, so changing or adding a provider does not require changes to the runner, queue, or context management. Each provider prepares an execution invocation, parses output, estimates context usage, and creates a runtime strategy. The daemon resolves providers separately for foreground and background agents.

The current provider matrix is deliberately implementation detail: Claude Code is the default; Gemini CLI and Codex CLI are supported; and the **experimental** Mastra-backed OpenAI-compatible provider can use Ollama, vLLM, Groq, and other compatible endpoints. Provider entries can set `type` to reuse an implementation under another name, such as `ollama-mac` alongside an Ollama Cloud entry.

This matters because it means you can:

- Run different providers for foreground vs background work (e.g., Claude for interactive, a local model for batch tasks)
- Add new providers without touching core pipeline code — implement the interface, register in config, done
- Configure provider-specific context windows and context-management policy per agent-runner provider
- Keep provider defaults simple while failing fast on removed legacy `context` config that now requires migration

```yaml
agentRunner:
  defaultProvider: claude-code
  providers:
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 200000
      contextManagement:
        enabled: true
        triggerMetric: cache_read_input_tokens
        thresholdRatio: 0.5
        recentMessageCount: 10
        summarizer: session-summarizer
    codex-cli:
      enabled: false
      command: codex
      contextWindowTokens: 400000
      contextManagement:
        enabled: true
        triggerMetric: cache_read_input_tokens
        thresholdRatio: 0.8
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        defaultModel: gpt-5.4
    openai-compatible: # experimental
      enabled: false
      command: node
      contextWindowTokens: 256000
      contextManagement:
        enabled: true
        triggerMetric: input_tokens
        thresholdRatio: 0.75
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        baseUrl: http://127.0.0.1:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama
    ollama-mac: # alias using the same implementation
      enabled: false
      type: openai-compatible
      command: node
      contextWindowTokens: 128000
      contextManagement:
        enabled: true
        triggerMetric: input_tokens
        thresholdRatio: 0.75
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        baseUrl: http://mac.local:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama-mac
        providerOptions:
          chat_template_kwargs:
            enable_thinking: false

backgroundAgent:
  enabled: true
  maxConcurrent: 3
  defaultProvider: openai-compatible
  providers:
    openai-compatible:
      enabled: true
      command: node
      contextWindowTokens: 256000
      options:
        baseUrl: http://mac.local:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama-mac
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 200000
    codex-cli:
      enabled: false
      command: codex
      contextWindowTokens: 400000
      options:
        defaultModel: gpt-5.4
    openai-compatible:
      enabled: false
      command: node
      contextWindowTokens: 256000
      options:
        baseUrl: http://127.0.0.1:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama
    ollama-mac:
      enabled: false
      type: openai-compatible
      command: node
      contextWindowTokens: 128000
      options:
        baseUrl: http://mac.local:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama-mac
        providerOptions:
          chat_template_kwargs:
            enable_thinking: false
```

### Infrastructure

- **Durable queue** — SQLite-backed message queue with crash recovery, retry, and dead-letter
- **Scheduler** — Agent-managed cron, interval, and one-shot scheduled tasks
- **Host-tools MCP bridge** — Built-in host tools (schedule, channel, memory, http, db, execution env, subagent, background agent) exposed via Unix socket
- **Sub-agent system** — Route mechanical LLM tasks (summarization, memory grooming, search) to API models or an existing Claude Code subscription via pluggable sub-agents
- **Background agents** — Launch long-running provider workers for deep tasks without blocking the foreground conversation
- **Sandboxed execution environments** — Isolate background agent work in persistent Firecracker VMs via [Sprites.dev](https://sprites.dev), with file transfer, checkpointing, and automatic cleanup
- **Hot reload** — Change config, personas, and skills without restarting the daemon
- **Systemd integration** — Watchdog heartbeat, graceful shutdown, timer-based wake-only mode
- **Session persistence** — Resumable agent sessions resume across messages in the same thread, scoped by provider, model, and configured reasoning effort so model or effort swaps start fresh
- **Provider-scoped context management** — Per-provider session rotation policy for latency or cost control, with compressed history injection into fresh sessions

### Observability (Langfuse)

- **Trace every agent run** — Each message-to-response cycle becomes a Langfuse trace with spans for agent execution, tool calls, and LLM generations
- **OpenTelemetry-native** — Built on the `@langfuse/otel` span processor and the standard `NodeTracerProvider`
- **No overhead when disabled** — A noop service replaces the real one; no Langfuse initialization or network traffic
- **Self-hosted or cloud** — Point `baseUrl` at your own Langfuse instance or use Langfuse Cloud

### Security

- **Default-deny capabilities** — Tools are gated by capability labels (`channel.send`, `schedule.manage`, etc.)
- **Scoped host-tool access** — Personas expose only the configured host tools
- **Secrets management** — Credentials via `${ENV_VAR}` substitution, never hardcoded in config
- **Audit logging** — Every side-effecting operation recorded with full provenance

---

## Architecture

Messages arrive from channels, pass through a durable queue, and get dispatched to the agent runner. The runner resolves a provider from the registry and executes via that provider's strategy (SDK streaming or CLI). Agents interact with the host through MCP host-tools on a Unix socket. Background agents run as separate provider-managed processes.

```mermaid
graph TB
    subgraph Channels
        TG[Telegram]
        SL[Slack]
        DC[Discord]
        WA[WhatsApp]
        EM[Email]
        TM[Terminal]
    end

    subgraph "talond (Host Daemon)"
        CR[Channel Registry]
        NP[Normalize + Dedup]
        RT[Router / Bindings]
        Q[Durable Queue]
        SCH[Scheduler]
        HT[Host-Tools MCP Server]
        AR[Agent Runner]
        PR[Provider Registry]
        CXR[Context Roller]
    end

    subgraph "Provider Layer"
        P1[Claude Code Provider]
        P2[Gemini CLI Provider]
        P3[Codex CLI Provider]
    end

    subgraph "Execution"
        SDK[SDK Strategy]
        BG[Background CLI]
    end

    DB[(SQLite)]

    TG & SL & DC & WA & EM & TM --> CR
    CR --> NP --> RT --> Q
    Q --> AR
    AR --> PR
    PR --> P1 & P2 & P3
    P1 --> SDK
    P1 --> BG
    SDK & BG -->|"MCP: schedule, channel,<br/>memory, http, db, subagent,<br/>background agent"| HT
    HT --> CR
    HT --> DB
    SCH --> Q
    Q --> DB
    AR --> CXR
    CXR --> DB
```

### Message flow

```mermaid
sequenceDiagram
    participant Ch as Channel
    participant D as talond
    participant Q as Queue
    participant AR as Agent Runner
    participant PR as Provider Registry
    participant P as Provider

    Ch->>D: Inbound message
    D->>D: Normalize + dedup
    D->>D: Route via bindings
    D->>Q: Enqueue (FIFO per thread)
    Q->>AR: Dispatch
    AR->>PR: Resolve provider
    PR-->>AR: Provider + strategy
    AR->>P: Execute (SDK stream or CLI)
    P->>D: MCP host-tool call (Unix socket)
    D->>D: Execute tool
    D->>P: Tool result
    P-->>AR: Result + usage metrics
    AR->>AR: Check context rotation
    AR->>D: MCP: channel.send
    D->>Ch: Outbound reply
```

---

## Quick start (from source)

Run Talon from a clone — the path for native/systemd deployments and
local development. For the zero-build container path, see
[Quick start (Docker)](#quick-start-docker) above.

For the full deployment walkthrough, see the [setup guide](docs/setup-guide.md).

### Prerequisites

- **Node.js 24+**
- **Claude Code** (default provider), and optionally **Gemini CLI** and/or **Codex CLI** installed and authenticated
- **SQLite** (ships with better-sqlite3, no separate install)

For **Codex CLI**, Talon looks for operator credentials (`auth.json`) in `CODEX_HOME` if set, otherwise in `~/.codex`. Each invocation uses a separate temporary Codex home seeded with those credentials. In Home Assistant, `CODEX_HOME` can point to persistent add-on storage such as `/data/talon/codex-home`.

### Install

```bash
git clone https://github.com/ivo-toby/talon.git
cd talon
npm install
npm run build
```

### First-Time Setup

```bash
# Run interactive setup — checks environment, creates directories, generates config
npx talonctl setup

# Add a Telegram channel
npx talonctl add-channel --name my-telegram --type telegram

# Add a persona (copies system.md from templates/ if available)
npx talonctl add-persona --name assistant

# Run database migrations
npx talonctl migrate

# Check everything is ready
npx talonctl doctor
```

### Start the Daemon

```bash
# Direct
node dist/index.js --config talond.yaml

# Or via npm
npm run talond
```

---

## Configuration

Talon uses a single YAML configuration file. A fully annotated example ships at [`talond.yaml.example`](talond.yaml.example).

### Minimal Configuration

```yaml
storage:
  type: sqlite
  path: data/talond.sqlite

queue:
  maxAttempts: 3
  backoffBaseMs: 1000
  backoffMaxMs: 60000
  concurrencyLimit: 5

backgroundAgent:
  enabled: true
  maxConcurrent: 3
  defaultTimeoutMinutes: 30
  claudePath: claude # legacy shortcut for claude-code; prefer defaultProvider + providers

personas:
  - name: assistant
    model: claude-sonnet-5-5
    systemPromptFile: personas/assistant/system.md
    skills: []
    subagents:
      - session-summarizer
      - memory-groomer
      - memory-retriever
      - file-searcher
    capabilities:
      allow:
        - channel.send:telegram
        - fs.read:*
        - memory.access:*
        - subagent.invoke:*
        - subagent.background
    maxConcurrent: 2

channels:
  - name: my-telegram
    type: telegram
    enabled: true
    config:
      token: ${TELEGRAM_BOT_TOKEN}
      allowedUserIds:
        - 123456789
      pollIntervalMs: 1000

scheduler:
  tickIntervalMs: 5000

auth:
  mode: subscription
  providers:
    anthropic:
      apiKey: ${SUBAGENT_ANTHROPIC_API_KEY}
    openai:
      apiKey: ${OPENAI_API_KEY}

agentRunner:
  defaultProvider: claude-code
  providers:
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 1000000
      contextManagement:
        enabled: true
        triggerMetric: cache_read_input_tokens
        thresholdRatio: 0.5
        recentMessageCount: 10
        summarizer: session-summarizer
    openai-compatible: # experimental
      enabled: false
      command: node
      contextWindowTokens: 256000
      contextManagement:
        enabled: true
        triggerMetric: input_tokens
        thresholdRatio: 0.75
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        baseUrl: http://127.0.0.1:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama

logLevel: info
dataDir: data
```

### Configuration Sections

| Section                | Purpose                                                                       |
| ---------------------- | ----------------------------------------------------------------------------- |
| `storage`              | Database backend and SQLite path                                              |
| `queue`                | Retry/backoff/concurrency controls for durable queue processing               |
| `agentRunner`          | Foreground provider config, including provider-scoped context management      |
| `backgroundAgent`      | Enable and tune long-running background provider workers                      |
| `personas`             | Persona profiles: model, system prompt, skills, capabilities                  |
| `channels`             | Channel connector entries with `type`, `name`, and connector `config` payload |
| `bindings`             | Channel-to-persona routing with default persona per channel                   |
| `schedules`            | Agent-managed schedule entries (cron, interval, one-shot)                     |
| `scheduler`            | Scheduler tick interval                                                       |
| `auth`                 | `subscription` or `api_key` authentication mode                               |
| `voice`                | Optional browser voice listener, authentication, live model, and lifecycle limits |
| `attachments`          | Outbound attachments: allowed roots, denylist, size/count limits, allowed MIME types |
| `subagentCli`          | Opt-in direct Claude Code adapter for bounded sub-agent generations             |
| `subagentSandbox`      | Opt-in contained Codex runner (`codex-sandbox`) for bounded sub-agent generations |
| `subagents`            | Per-sub-agent model failover chains overriding the manifest model             |
| `a2a`                  | Persona delegation limits: hops, per-target concurrency/backlog, TTL, notification window |
| `images`               | Image ingestion limits and normalized-file retention (fixed until restart)    |
| `langfuse`             | Langfuse observability: API keys, base URL, environment, flush settings       |
| `sprites`              | Sprites.dev execution environments: token, resource limits, defaults          |
| `scripts`              | Model-written scripts in a Docker container: image, limits, approval lifetime. See [Scripts](#scripts) |
| `sandbox` / `ipc`      | Sandbox runtime limits and IPC socket/polling settings                        |
| `logLevel` / `dataDir` | Runtime logging level and data root                                           |

Every field, type and default is listed in [docs/reference/config-schema.mdx](docs/reference/config-schema.mdx).

For the context-management strategies and migration details, see [docs/context-management.md](docs/context-management.md).

### Environment Variable Substitution

Credential fields support `${ENV_VAR}` syntax so you never hardcode secrets:

```yaml
channels:
  - name: my-telegram
    type: telegram
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
```

---

### Background Agent Workers

Talon includes a `background_agent` host tool for work that should keep running after the foreground turn returns. Typical examples are repo-wide refactors, large code searches, or longer research/coding tasks that should not block the active conversation.

This was added because Talon already had two extremes:

- the normal foreground agent turn, which is interactive and should stay responsive
- short synchronous sub-agents, which are useful for mechanical delegation but intentionally limited

Some tasks need the full provider CLI runtime and the persona's prompt + external MCP context, but they should still run out-of-band. Background agents fill that gap: the foreground agent starts a worker, gets a task ID immediately, and Talon tracks the worker to completion in SQLite.

The lifecycle is durable:

- Talon persists task state in the database
- the daemon enforces a concurrency limit
- completion, failure, timeout, and cancellation are recorded
- the originating thread gets a normal completion message through the existing queue and channel-send path

Background workers get a filtered version of Talon's host-tools MCP server based on the persona's capabilities. The `background_agent` tool is always excluded to prevent recursive spawning. When `sandbox=true`, the worker also gets the `execution_env` tool for running commands, transferring files, and checkpointing inside an isolated Sprite VM.

For sandboxed execution environments, see [Execution Environments (Sprites)](#execution-environments-sprites) below.

#### Configuration

```yaml
backgroundAgent:
  enabled: true
  maxConcurrent: 3
  defaultTimeoutMinutes: 30
  # defaultProvider is not set: with openai-compatible enabled below, it is the default
  providers:
    openai-compatible:
      enabled: true
      command: node
      contextWindowTokens: 256000
      options:
        baseUrl: ${OLLAMA_BASE_URL}
        defaultModel: ${OLLAMA_AGENT_MODEL}
        providerId: ollama
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 200000
    # gemini-cli and codex-cli can be enabled here the same way they are in `agentRunner.providers`.
```

| Option                  | Meaning                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `enabled`               | Globally enable or disable background workers                                       |
| `maxConcurrent`         | Maximum number of background provider workers allowed at once                       |
| `defaultTimeoutMinutes` | Default wall-clock timeout when a tool call does not provide one                    |
| `defaultProvider`       | Provider used for tasks that do not name one. Not set: an enabled `openai-compatible`, else an enabled `claude-code`, else the first enabled provider. An explicit value is kept |
| `providers`             | Per-provider config; mirrors `agentRunner.providers`             |

##### Per-persona override

Personas can route their background agents through a different provider/model than their foreground runtime by setting `backgroundProvider` and (optionally) `backgroundModel`:

```yaml
personas:
  - name: assistant
    model: qwen3-coder:30b
    provider: openai-compatible # foreground stays on Ollama
    backgroundProvider: claude-code # background runs on Claude Code
    backgroundModel: claude-sonnet-5-5
  - name: work-context-manager
    model: qwen3-coder:30b
    provider: openai-compatible
    # no backgroundProvider — falls back to backgroundAgent.defaultProvider
```

`backgroundProvider` must be enabled under `backgroundAgent.providers`; the daemon refuses to start otherwise. `backgroundModel` is paired with `backgroundProvider` — setting it without `backgroundProvider` is rejected at config load. When a background run resolves its provider/model from persona configuration, Talon also forwards that persona's `reasoningEffort`; explicitly supplied background provider/model tool arguments do not inherit it.

Resolution order at spawn time:

1. Provider given explicitly in the `background_agent` tool call (strict)
2. Persona's `backgroundProvider`
3. Persona's foreground `provider` — **only** if it is also enabled in `backgroundAgent.providers`
4. `backgroundAgent.defaultProvider`

##### Using `openai-compatible` for background agents

`openai-compatible` (**experimental**) works as a background provider alongside the foreground `agentRunner` entry. Add it under `backgroundAgent.providers` the same way you would for the main agent:

```yaml
backgroundAgent:
  enabled: true
  maxConcurrent: 2
  defaultTimeoutMinutes: 30
  # no defaultProvider: openai-compatible is enabled here, so it is the default
  providers:
    openai-compatible:
      enabled: true
      command: node # the bundled wrapper runs under node
      contextWindowTokens: 256000
      options:
        baseUrl: ${OLLAMA_BASE_URL} # e.g. https://ollama.com/v1
        defaultModel: ${OLLAMA_AGENT_MODEL}
        providerId: ollama # triggers auth.providers.ollama lookup
```

Notes:

- **Credentials are shared.** The background factory resolves them the same way the foreground one does — `auth.providers.<options.providerId>` first (e.g. `auth.providers.ollama`), falling back to `auth.providers.openai-compatible`. Nothing extra under `auth:` is needed if the agentRunner entry already works.
- **Background runs don't stream.** The wrapper still runs Mastra's streaming API internally, but only emits a terminal summary on stdout and writes the full response to a temp `last-message.txt` file. This bypasses the 100 KB stdout buffer cap, so long outputs are never truncated.
- **Tool calls still execute.** The background worker uses the same filtered host-tools MCP bridge as `claude-code`/`codex-cli` background workers; per-persona capabilities apply. Tool-call messages just aren't streamed to a channel because background runs don't have a live connection.
- **Per-task override.** Pass a provider explicitly when you dispatch a background task (same mechanism as routing to `codex-cli`). Built-in profiles run only on `openai-compatible`, so keep that provider for them.

To let a persona use the feature, grant `subagent.background`:

```yaml
personas:
  - name: assistant
    capabilities:
      allow:
        - subagent.background
```

#### Built-in background profiles

Talon ships two background profiles for research and script building:

- `researcher` finds out what a tool returns before you promise it. Spawn it with `action: "spawn"`, `profile: "researcher"` and `wait: true`. Set `tools` to 1 to 10 read tools, each named `<server>.<tool>`. Put one question in `prompt`. It returns `result`, at most 4,000 characters. The researcher needs the script runtime. When scripts are disabled, the spawn fails with `built-in researcher needs the script runtime`. The read tools must come from MCP servers in the skills of the calling persona.
- `script-writer` writes and tests one script from an approved specification. Spawn it with `action: "spawn"`, `profile: "script-writer"` and `wait: true`. Put the full `spec.md` and the research answers in `prompt`. It returns the script name, the `versionId`, the test result and unfinished parts. It never requests approval. The calling persona needs `script.manage`.

A built-in agent sees only its task, so put everything it needs in the task. A wait lasts at most 30 minutes. On timeout the call returns `status: "running"`, and the result arrives later as a message.

A wait has these limits:

- Only a main agent on `openai-compatible` waits. Its MCP client gives a host tool call the full 30 minutes. Claude Code, Codex CLI and Gemini CLI use shorter tool call timeouts. On those providers `wait: true` acts as `wait: false`. The call returns `status: "running"` with a `note`, and the result arrives as a message.
- A wait ends 30 seconds before the main agent's own query timeout (`queryTimeoutMinutes`, default 10). With less than 30 seconds left, the spawn does not wait at all.
- `/stop` cancels a task that the run still waits for.
- When the run ends any other way (it finishes, times out or fails), the task keeps running. Its result arrives as a message.

Built-in profiles run only on a background provider that enforces MCP `allowedTools`. Today only `openai-compatible` does. Other providers need a filtering MCP proxy first, which [issue #363](https://github.com/ivo-toby/talon/issues/363) tracks.

> **Default provider:** when `backgroundAgent.defaultProvider` is not set, it is an enabled `openai-compatible`, else an enabled `claude-code`, else the first enabled provider under `backgroundAgent.providers` in config order. A config that sets nothing and keeps `claude-code` enabled keeps running its background agents on `claude-code`. An explicit value is kept as it is. The daemon logs a warning at startup only for an explicit default that is not enabled there. Spawns then use the first enabled provider, and the warning names it. Built-in profiles fail unless that provider enforces `allowedTools`.

A persona with the name `researcher` or `script-writer` wins over the built-in profile of that name: `profile: "researcher"` then spawns the persona. Talon logs a warning at start and on reload, and the built-in profile is not available until you rename the persona. To run built-in profiles, enable `openai-compatible` under `backgroundAgent.providers`, with `options.baseUrl` and `options.defaultModel` set. It then becomes the default when you do not set `defaultProvider`. A persona whose own `provider` is enabled under `backgroundAgent.providers` runs its background agents on that provider instead. For such a persona, set `backgroundProvider: openai-compatible` to run built-in profiles.

Parallel tool calls: When the main agent runs on `openai-compatible`, Mastra runs up to 10 tool calls from one step at the same time. This is the Mastra default tool call concurrency of 10. Talon does not set a lower limit. At most `backgroundAgent.maxConcurrent` (default 3) background tasks run at once. A spawn with `wait: true` waits for a free slot within the same wait bound, then fails. A run that stops or ends during that slot wait starts nothing. If any tool in the active set needs approval or can suspend, all tool calls run one at a time. This comes from reading the code and is not verified in a live run.

---

## Channel Connectors

Each connector implements the `ChannelConnector` interface: `start()`, `stop()`, `onMessage()`, `send()`, and `format()`. All connectors convert Markdown output to channel-native formatting automatically.

#### Common Channel Options

Every channel entry supports these optional top-level fields in addition to the connector-specific `config` block:

| Option          | Type    | Default | Description                                                                   |
| --------------- | ------- | ------- | ----------------------------------------------------------------------------- |
| `enabled`       | boolean | `true`  | Enable or disable the channel                                                 |
| `showToolCalls` | boolean | `false` | Send a human-readable message to the channel each time the agent calls a tool |

When `showToolCalls` is enabled, each tool invocation produces a short status message in the channel (e.g. _"🌐 Using Brave Search: query"_), giving users visibility into what the agent is doing behind the scenes.

```yaml
channels:
  - name: my-channel
    type: slack
    showToolCalls: true # sends a message like "🌐 Using Brave Search: web search" on each tool call
    config:
      botToken: ${SLACK_BOT_TOKEN}
      appToken: ${SLACK_APP_TOKEN}
```

#### Steering a Run

A message you send while the agent is still working on your previous one reaches the running run, without a prefix or command:

> put 5 milk on the shopping list
> oh wait, make that 2

The agent sees the second message between its tool calls, marked as sent while it was working, and can correct course before it answers.

- **Providers:** claude-code (the SDK's streaming input; the message is folded in between tool rounds, or answered in a follow-up turn of the same run) and openai-compatible (added before the wrapper's next model step; the Responses API mode does not steer). Gemini CLI and Codex CLI cannot take a message mid-run: there the message waits in the queue and runs next, as before.
- **Nothing gets lost:** the message is stored and queued as usual before it is offered to the run. Its queue item is settled when the run ends: completed when the run succeeded and its model saw the message, or when its answer was already delivered (so a run that fails later does not answer it twice); otherwise left in the queue, so it runs on its own. After a failed run that can be before the failed message's retry, because the queue skips a failed item while it waits for its backoff. A daemon crash leaves it queued too.
- **Order is kept:** a message is not steered while an older message of the conversation still waits in the queue (for example a photo sent just before "use that one"); it then waits behind it. Once one message of a run could not be steered, later ones queue behind it as well.
- **Scope:** only foreground runs of the same conversation and persona. Schedule, A2A and voice runs never take steering messages; reactions and image messages never steer. At most 10 messages are steered into one run; more queue.
- **Answers:** when the message arrives after Claude finished its turn, Claude answers it in a follow-up turn of the same run. Each turn's answer is delivered as soon as that turn ends, as its own message (a turn that is only `NO_REPLY` stays silent). Token usage of all turns is summed on the run; the cost is the query's running total.
- Set `agentRunner.steering: false` to turn it off (every message then waits in the queue). Hot reload applies it to new messages.

`/stop` is the hard stop: it ends the run and drops every message you sent while it was working, steered or not. After "put 5 milk on the list", "oh wait, make that 2" and `/stop`, nothing more happens.

#### Stopping a Run

Send `/stop` or `/cancel` in a conversation to abort the agent run that is working on it. The command is answered by Talon itself, in every chat channel (Telegram, Slack, Discord, WhatsApp, email, terminal):

- It is handled before queueing, so it never waits behind the run it should stop, and it is never stored as a message or shown to the agent.
- Only a sender who passes the chat's normal gates (`allowedChatIds`, allowed senders, group rules such as `requireMention`) can use it. In a Telegram group with `requireMention`, send `/stop@YourBot`, send `@YourBot /stop`, or reply to one of the bot's messages with `/stop`. A plain `/stop` and `/stop@OtherBot` are ignored.
- Talon replies `Stopped.`, or `Nothing is running.` when no run is in flight.
- The whole message must be the command, apart from leading bot mentions: in a Slack channel, where Talon only sees messages that mention it, send `@YourBot /stop`. A reply in a Slack thread is a separate conversation from the channel message that started the run, so `/stop` there answers "Nothing is running." An email reply that quotes the previous mail is a normal message, and Slack's client may treat a bare `/stop` as a slash command (start it with a space or a mention, or use the CLI).
- A stop that arrives after the agent finished working (while its answer is being delivered) answers "Nothing is running.": the answer is already on its way.
- The provider is stopped, not just ignored: the Claude SDK query is aborted, and CLI providers (Gemini CLI, Codex CLI, the openai-compatible wrapper) get SIGTERM and, after 5 s, SIGKILL. In-flight host-tool calls of the run stop waiting, and `execution_env` sandboxes the run created with `autoDestroy` are destroyed.
- The run is recorded as `cancelled` and its queue item completes without a retry, so it does not come back after a restart. An A2A run stopped with `talonctl run cancel` is stopped by canceling its A2A task: the task is `canceled`, and the run is recorded `failed` with "A2A task canceled", as for `persona_task_cancel`.
- `/stop` is a hard stop: messages you sent while the run was working (between its start and the `/stop`) are dropped too, whether or not they were steered into it. Messages that were already waiting when the run started, and anything you send after `/stop`, run as usual. Text the agent already delivered is kept in the conversation. A2A tasks the run delegated and background agents keep running; cancel those with `persona_task_cancel`, `talonctl a2a cancel` or `background_agent` `cancel`. Voice sessions end with their own lifecycle and are not stopped by `/stop`.
- Every stop request is audit-logged as `run.cancel` (who, which channel, which run, and whether anything was running).

From the host, `talonctl run list` shows the in-flight runs and `talonctl run cancel <run-id|thread-id>` stops one (see [Runs](#runs)).

#### Replies, Threads and Reactions

Telegram, WhatsApp Baileys and WhatsApp Business support native replies and emoji reactions in both directions. The other connectors ignore these features and behave as before.

**What the agent sees.** A reply or a reaction arrives as one bracketed line at the top of the message, so every provider and every stored transcript reads it the same way:

```text
[Replying to your message (id 4521): "Shall I book the 14:00 slot?"]
yes please

[Reaction: the user reacted with 👍 to your message (id 4521): "Shall I book the 14:00 slot?"]
```

The `(id …)` is the channel's own message ID. The agent passes it to `channel_react` or to `channel_send`'s `replyTo` to address that exact message.

**Replies from users.** The replied-to message is resolved from Talon's message ledger (the `message_refs` table), which records the provider ID of every message Talon receives and sends. A reply to a message from before the ledger existed is shown as "an earlier message" with whatever text the channel delivered.

**Replies from Talon.** `replyToTrigger` in the connector `config` controls whether an answer is sent as a native reply to the message that triggered it:

| `replyToTrigger`   | Behaviour                                                                              |
| ------------------ | -------------------------------------------------------------------------------------- |
| `groups` (default) | Quote the triggering message in group chats only, where it shows who is being answered |
| `always`           | Quote the triggering message in every chat                                             |
| `never`            | Never quote automatically                                                              |

Only the first message of an answer quotes; later messages of the same run are plain. A reply the agent asks for explicitly (`channel_send` with `replyTo`) is always sent as a native reply, whatever the setting.

**Reactions from Talon.** The `channel_react` tool places an emoji on a message, by default the one the agent is answering. It needs the `channel.react` capability, which is separate from `channel.send`:

```yaml
personas:
  - name: assistant
    capabilities:
      allow:
        - channel.react:*
```

With no `messageId` the tool reacts to the message that started the run. For any other message the agent passes an ID from a header, or asks the tool for the conversation's recent messages with `list: true`. An ID the message ledger does not know is refused with that same listing instead of being sent to the channel, so a number read from the database (on Telegram the stored key is an `update_id`, not a message ID) cannot end in a provider error.

To acknowledge without sending text, the agent reacts and then makes its whole response `NO_REPLY`. A response that is only that word is never delivered to the chat. Telegram accepts only its standard reaction set (👍 👎 ❤ 🔥 🎉 🙏 👌 🤔 👀 and about sixty more); anything else returns an error listing the alternatives, so the agent can pick one.

**Reactions from users.** A reaction a user places on one of Talon's messages starts an agent run on that conversation, with the reaction as the message. The agent can answer, react back, or stay silent with `NO_REPLY`. This is how a 👍 on "Shall I book it?" becomes a yes. Set `inboundReactions: false` in the connector `config` to turn it off. Three limits apply:

- Only reactions on messages Talon sent are forwarded. Reactions on other people's messages, and on messages sent before the ledger existed, are ignored.
- Removing a reaction is ignored.
- Each forwarded reaction is one agent run, with the usual model cost.

**Sending files.** With the `channel.attach` capability (in addition to `channel.send`), `channel_send` takes `attachments: [{ path, filename?, mimeType?, caption? }]`, so an agent can send a screenshot, chart, log or report as a native attachment. Supported on **Telegram** (photos via `sendPhoto`, other files via `sendDocument`, topics and replies included), **Slack** (Slack's external upload API into the channel or thread; the app needs the `files:write` scope) **Discord** (one message per file with the caption as text; the bot needs the Attach Files permission; 20 MB per file), **WhatsApp** Baileys and Business (JPEG/PNG up to 5 MB as images, other files as documents up to 100 MB; Business uploads to the Cloud API media endpoint first) and **email** (MIME attachments on the reply, captions listed under the body; if the server refuses the mail, the text goes alone). The terminal channel and browser voice refuse with `channel_unsupported`, and the agent falls back to describing the file.

```yaml
personas:
  - name: tester
    capabilities:
      allow:
        - channel.send:*
        - channel.attach:*

attachments:
  outbound:
    threadArtifacts: true          # default: the run's own <dataDir>/threads/<id>/artifacts/
    allowedRoots: []               # extra absolute directories files may be sent from
    deniedPaths: []                # extra absolute prefixes that are never sent
    maxBytes: 20971520             # per file; each connector may cap lower (Telegram 50 MB)
    maxPerMessage: 5
    allowedMimeTypes: [image/png, image/jpeg, image/gif, image/webp, application/pdf, text/plain, text/csv, text/markdown, application/json]
```

The host checks every path, but what that protects depends on the persona. A persona without native tools (the default since `nativeTools` became opt-in) cannot create or copy files on the host, so it can only attach files that reach an allowed folder another way, such as an `execution_env` download into its thread folder, an MCP tool, or a folder you allowed. A persona with `nativeTools: true` has a shell and could copy any file it can read into `artifacts/` first, so for it the checks only stop direct references; Talon logs a warning at startup for every persona that combines `channel.attach` with `nativeTools: true`. Paths must be absolute and must lie inside an allowed root both before and after symlink resolution. System directories, key and credential files (`.ssh`, `.env`, `*.pem`, …) and Talon's own data directory and config are always refused; the exception is the run's own artifacts directory. The type is sniffed from the bytes, not taken from the extension. Any refused item (each with its own code, such as `outside_allowed_roots`, `symlink_escape`, `too_large` or `mime_not_allowed`) fails the whole call before anything is sent. If the text arrives but an upload fails at the channel, the human gets a short notice and the agent gets the per-file result. Delivered attachment messages enter the message ledger, so replies and reactions to them work. The stored message keeps only filename, type, size and hash. To answer with a file, the agent calls `channel_send` into the current conversation and then responds `NO_REPLY`; the final reply text itself never carries files. Changing `attachments` needs a restart; `talonctl reload` keeps the running values and logs a warning. Design: [docs/adr/0003-outbound-attachments.md](docs/adr/0003-outbound-attachments.md).

**Telegram topics.** A message inside a topic (a forum supergroup topic, or a topic in a private chat with the bot) belongs to its own Talon thread, `<chat_id>:<topic_id>`. Each topic has its own conversation, session and memory, and answers go back into the topic. Messages outside a topic keep using the plain `chat_id` thread.

> **Upgrading:** topic messages previously shared the chat's single thread and were answered in the General topic. After this change each topic starts a fresh conversation; the old shared thread keeps serving messages outside topics.

#### Telegram Topic Workspaces

One forum group can serve as a workspace of separate conversations: a "Groceries" topic, a "Calendar" topic, each with its own history and optionally its own persona. The full walkthrough is in [docs/guides/telegram-topics.mdx](docs/guides/telegram-topics.mdx); the short version:

1. Create a group, turn on **Topics**, add the bot and make it an **administrator**.
2. Send `/chatid@YourBotName` in the group. The bot answers with the chat ID (and, inside a topic, the topic ID and the `Talon thread` key). The command is answered by the connector, never reaches the agent, and works before the group is configured. With `allowedChatIds` set, only a listed sender gets an answer.
3. Configure the group:

```yaml
channels:
  - name: my-telegram
    type: telegram
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
      allowGroupChats: true
      allowedChatIds:
        - '123456789' # your private chat
        - '-1004452318413' # the forum group
      chats:
        '-1004452318413':
          requireMention: false # answer every message, no @mention
          replyToTrigger: never # plain answers, no quoting
```

`chats` holds per-chat overrides of `requireMention` and `replyToTrigger`, so a topic workspace and an ordinary multi-person group can behave differently on the same bot. A key can also be one topic, `'<chat_id>:<topic_id>'`, which wins over the chat's entry. That lets several bots share a group, each answering unprompted in its own topic: give each bot's channel a `chats` entry for its topic only, and do not set `requireMention: false` on the chat ID itself. A bot that answers every message still leaves a message alone when it @mentions, commands or replies to a different bot. Listing a chat there does not admit it; `allowGroupChats` and `allowedChatIds` still decide that.

4. Optionally give a topic its own persona with a thread-scoped binding:

```bash
npx talonctl bind --persona groceries --channel my-telegram --thread '-1004452318413:42'
```

```yaml
bindings:
  - persona: assistant
    channel: my-telegram
    isDefault: true
  - persona: groceries
    channel: my-telegram
    thread: '-1004452318413:42'
```

A thread-scoped binding wins over the channel default. Unbound topics and General use the default persona. All personas speak through the same bot account. Bindings are applied at startup; removing the entry returns the topic to the default.

To bring an existing conversation into a topic, so the agent there does not start from nothing, use [`talonctl move-context`](#thread-and-provider-affinity):

```bash
npx talonctl move-context --channel my-telegram --from 123456789 --to '-1004452318413:42'
```

A reminder or schedule created inside a topic is delivered into that topic, unless the scheduled run passes an explicit `externalChatId`. The `channel.send: message sent successfully` log line names the `recipient` and the `recipientSource` (`schedule origin`, `externalChatId argument` or `current thread`).

### Telegram

Long-polling connector using the Telegram Bot API.

```yaml
channels:
  - name: my-telegram
    type: telegram
    enabled: true
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
      pollingTimeoutSec: 30
      allowedChatIds:
        - 123456789
      allowGroupChats: false # default: false — answer in group chats
      requireMention: true # default: true — see "Group chats" below
      # chats: per-chat overrides of requireMention / replyToTrigger,
      #        see "Telegram Topic Workspaces"
      replyToTrigger: groups # never | groups (default) | always
      inboundReactions: true # default: true
```

- **Inbound**: Long polling via `getUpdates`, subscribed to `message` and (unless `inboundReactions: false`) `message_reaction`
- **Outbound**: `sendMessage` with MarkdownV2 parse mode; native replies via `reply_parameters`; reactions via `setMessageReaction`
- **Idempotency key**: `update_id`
- **Thread mapping**: `chat_id`, or `chat_id:message_thread_id` for a message inside a topic
- **Group chats**: off by default. With `allowGroupChats: true` the bot answers an @mention, a trigger word, a command addressed to it (`/command@YourBot`), or a native reply to one of its own messages. Add `requireMention: false` to answer every message in the group, which suits a forum group where each topic is a conversation with the bot. Three things to know:
  - Telegram only delivers every group message when the bot is a group administrator or has Group Privacy turned off in BotFather.
  - Set `allowedChatIds` alongside it. Without an allow-list the bot answers everything in any group it is added to, and logs a warning at startup.
  - Every member of an allowed group can talk to the bot, and each message is one agent run.
- **Reactions**: Telegram delivers user reactions in private chats and in groups where the bot is an administrator. See [Replies, Threads and Reactions](#replies-threads-and-reactions)

### Slack

Event-driven connector for Slack's Events API or Socket Mode.

```yaml
channels:
  - name: my-slack
    type: slack
    enabled: true
    config:
      botToken: ${SLACK_BOT_TOKEN}
      appToken: ${SLACK_APP_TOKEN}
      signingSecret: ${SLACK_SIGNING_SECRET}
```

- **Inbound**: Events API webhooks or Socket Mode
- **Outbound**: `chat.postMessage` Web API
- **Idempotency key**: `event_id` > `client_msg_id` > `channel:ts`
- **Thread mapping**: `channel_id:thread_ts`
- **Format**: Slack mrkdwn (`*bold*`, `_italic_`, `` `code` ``)

### Discord

> **Not yet implemented**: The connector has send support and a `feedEvent()` ingestion method, but no Gateway WebSocket client to actually receive events from Discord. Needs a Gateway client similar to the Slack Socket Mode implementation. See TASK-043.

Push-based connector using the Discord Gateway and REST API.

```yaml
channels:
  - name: my-discord
    type: discord
    enabled: true
    config:
      botToken: ${DISCORD_BOT_TOKEN}
      applicationId: '123456789'
      allowedChannelIds:
        - '987654321'
```

- **Inbound**: Gateway `MESSAGE_CREATE` events
- **Outbound**: REST API `POST /channels/{id}/messages`
- **Idempotency key**: Message snowflake ID
- **Thread mapping**: `channel_id:message_id`
- **Rate limiting**: Automatic retry with `Retry-After` header handling

### WhatsApp Business (Cloud API)

Meta Cloud API connector with an embedded webhook HTTP server for inbound events. Requires a Meta Business account with a WhatsApp-enabled phone number.

```yaml
channels:
  - name: my-whatsapp-business
    type: whatsappBusiness
    enabled: true
    config:
      phoneNumberId: '123456789'
      accessToken: ${WHATSAPP_ACCESS_TOKEN}
      verifyToken: ${WHATSAPP_VERIFY_TOKEN}
      appSecret: ${WHATSAPP_APP_SECRET} # enables inbound webhook server
      webhookPort: 3000 # default: 3000
      webhookHost: '0.0.0.0' # default: 0.0.0.0
      webhookPath: '/webhook' # default: /webhook
      replyToTrigger: groups # never | groups (default) | always
      inboundReactions: true # default: true
```

- **Inbound**: Embedded HTTP server handles Meta webhook verification (GET) and signed event delivery (POST with HMAC-SHA256 validation). Requires a public URL — use a reverse proxy (nginx, Caddy) or ngrok for local dev.
- **Outbound**: REST API `POST /v21.0/{phoneNumberId}/messages`
- **Idempotency key**: WhatsApp message ID
- **Thread mapping**: Sender phone number
- **Replies and reactions**: contextual replies (`context.message_id`) and `type: reaction` messages in both directions. The Cloud API has no group chats, so the default `replyToTrigger: groups` never quotes automatically; set `always` to quote every answer. See [Replies, Threads and Reactions](#replies-threads-and-reactions)

### WhatsApp Baileys

WhatsApp Web bridge using the [Baileys](https://github.com/WhiskeySockets/Baileys) library. Connects as a regular WhatsApp Web client — no Meta Business account, no webhook server, no Cloud API.

> **Optional dependency**: `@whiskeysockets/baileys` is not bundled. Install it separately: `npm install @whiskeysockets/baileys`

Two usage modes: **dedicated number** (default) or **self-chat** (use your personal WhatsApp).

**Dedicated number** — a second WhatsApp account receives messages from others:

```yaml
channels:
  - name: my-whatsapp
    type: whatsappBaileys
    enabled: true
    config:
      authDir: './baileys-auth'
      allowedSenders: # Restrict who can message the bot
        - '96490886312027'
```

**Self-chat** — the bot listens in your own "Message Yourself" thread. No second phone needed:

```yaml
channels:
  - name: my-whatsapp
    type: whatsappBaileys
    enabled: true
    config:
      authDir: './baileys-auth'
      selfChat: true
      triggerWords: ['@Talon'] # Optional — filter by trigger word
```

#### Self-Chat Mode

Set `selfChat: true` to use your personal WhatsApp number. The bot only listens to messages you send in your own "Message Yourself" conversation (WhatsApp's built-in self-chat). All other conversations are ignored. No `allowedSenders` needed — only your own messages are processed.

#### Trigger Words

`triggerWords` filters messages so only those starting with a listed word are processed. The trigger word is stripped before the message reaches the agent — e.g. `@Talon what's the weather?` becomes `what's the weather?`. Case-insensitive.

Useful in self-chat mode (so not every note-to-self triggers the bot) or with a dedicated number in group-like scenarios. When omitted or empty, all direct and self-chat messages pass through.

Add `triggerMatch: anywhere` to also accept a trigger word elsewhere in the message, as a whole word: `hey Talon, what's the weather?` is processed, `my talons are sharp` is not. A trigger word found mid-message stays in the text, so the sentence reaches the agent unchanged; a leading one is still stripped. The default, `start`, keeps the prefix-only behaviour.

With a dedicated number in groups, the same `triggerWords` also apply to direct chats. Add `requireTriggerInDirectChats: false` to answer every direct message from an allowed sender, while group messages still have to address the bot. A leading trigger word is still stripped. Self-chat mode is not affected.

#### Group Chats

Off by default. With `allowGroupChats: true` (dedicated number only) the bot answers a group message that:

- @mentions the bot's account (the `@<number>` token is stripped before the message reaches the agent),
- starts with one of the `triggerWords` (stripped), or
- quotes a message sent from the bot's account, so a conversation can continue without addressing the bot again.

Add `requireMention: false` to answer every message in the groups the bot is in. Combine it with `allowedSenders`, or the bot answers anyone in any group it is added to. Direct chats are not affected by `requireMention`.

```yaml
config:
  authDir: './baileys-auth'
  allowGroupChats: true
  # requireMention: false   # answer every group message (default: true)
  allowedSenders:
    - '96490886312027'
```

A reply counts as addressing the bot when it quotes any message from the bot's account, including one the account's owner typed by hand. Whether the quoted message was really Talon's is still decided by the message ledger when the reply is rendered for the agent.

#### Access Control

For dedicated-number mode, use `allowedSenders` to restrict who can message the bot. When omitted or empty, all senders are accepted.

**Finding sender IDs:** WhatsApp uses opaque "LID" identifiers (e.g. `96490886312027@lid`) rather than phone numbers in many cases. You cannot predict which format a contact will use, so discover IDs from the logs:

1. Set `logLevel: debug` in `talond.yaml`
2. Start (or restart) talond
3. Send a test message from each phone that should be allowed
4. Find the log line `whatsapp-baileys: inbound message received` — the `jid` field shows the full identifier
5. Copy the part **before the `@`** (e.g. `96490886312027`) into `allowedSenders`
6. Set `logLevel` back to `info` and restart

#### Authentication

Baileys authenticates by scanning a QR code, like linking a new device in WhatsApp. Use the standalone CLI command to authenticate before starting the daemon:

```bash
# Authenticate — prints QR code, waits for scan, saves credentials
npx talonctl whatsapp-auth --auth-dir ./baileys-auth

# Custom timeout (default: 120s)
npx talonctl whatsapp-auth --auth-dir ./baileys-auth --timeout 180
```

Once authenticated, the daemon uses the saved credentials — no QR code display needed at runtime. To re-authenticate, delete the `authDir` folder and run the command again.

- **Access control**: Optional `allowedSenders` allowlist (dedicated-number mode) or `selfChat: true` (personal number)
- **Trigger words**: Optional `triggerWords` filter — trigger is stripped before reaching the agent
- **Group chats**: opt-in with `allowGroupChats`; answers an @mention of the bot's account, a trigger word, or a quoted reply to the bot (`requireMention: false` answers every message). See [Group Chats](#group-chats)
- **Inbound**: WhatsApp Web socket via Baileys, text messages from individual chats only (group and media messages logged and skipped in v1)
- **Outbound**: Send via Baileys socket using WhatsApp JID (e.g. `447700900000@s.whatsapp.net`)
- **Idempotency key**: Baileys message ID
- **Thread mapping**: Sender JID
- **Replies and reactions**: quoted replies and emoji reactions in both directions (`replyToTrigger`, `inboundReactions`). A reaction passes the same `allowedSenders` / self-chat / group checks as a message but needs no trigger word. See [Replies, Threads and Reactions](#replies-threads-and-reactions)
- **Reconnection**: Automatic on disconnect; logged-out sessions require re-authentication (delete `authDir` and re-run `talonctl whatsapp-auth`)

### Email

> **Partly verified live**: IMAP polling (including the `ARC-Authentication-Results` / `requireDmarcPass` check) has been run against a live KPN mailbox. SMTP send is implemented and unit-tested but not yet verified against a live SMTP server. See TASK-049.

Dual-mode connector with IMAP polling and SMTP outbound.

```yaml
channels:
  - name: my-email
    type: email
    enabled: true
    config:
      imapHost: imap.gmail.com
      imapPort: 993
      imapUser: agent@example.com
      imapPass: ${EMAIL_PASSWORD}
      imapSecure: true
      smtpHost: smtp.gmail.com
      smtpPort: 587
      smtpUser: agent@example.com
      smtpPass: ${EMAIL_PASSWORD}
      smtpSecure: false
      fromAddress: 'Talon <agent@example.com>'
      # Optional
      allowedSenders:                  # see note below
        - 'alice@example.com'
      requireDmarcPass: true           # recommended when allowedSenders is set; needs trustedAuthServId
      trustedAuthServId: 'mx.kpnmail.nl'  # your provider's authserv-id (see below)
      pollingIntervalMs: 30000         # default 30000
      mailbox: 'INBOX'                 # default INBOX
```

- **Inbound**: IMAP polling of unseen messages (up to 20 per poll, oldest first; each message is marked `\Seen` after it parses). Webhook delivery via `feedInbound()` is also supported.
- **Outbound**: SMTP (nodemailer) with HTML formatting and a plain-text alternative
- **Idempotency key**: `Message-ID` header
- **Thread mapping**: the thread anchor is the root of the `References` chain (falling back to `In-Reply-To`, then `Message-ID`), so every reply in a conversation maps to one Talon thread. Replies carry the matching `Re:` subject and `In-Reply-To` / `References` headers.
- **Format**: Markdown to HTML conversion
- **`allowedSenders`**: matched against the `From` header, which is trivially forgeable. Use `requireDmarcPass: true` so inbound mail is only accepted when your mail provider reports `dmarc=pass` for the sender's domain. It defaults to `false`.
- **`requireDmarcPass`**: only works together with `trustedAuthServId`. Without it, every message is dropped (fail closed). The check reads `Authentication-Results` and `ARC-Authentication-Results` headers, but only values whose authserv-id equals `trustedAuthServId` are trusted; values from other hosts are ignored because a sender can forge them. The first trusted value must contain `dmarc=pass` and a `header.from=` matching the sender's domain.
- **`trustedAuthServId`**: the authserv-id your provider writes at the start of its `Authentication-Results` / `ARC-Authentication-Results` header. For KPN mail this is `mx.kpnmail.nl`. To find yours, open a received message's source (raw headers) from your mailbox and look at the first token after `i=1;` (or after the header name, if there is no `i=` tag) in the `ARC-Authentication-Results` or `Authentication-Results` line, for example `ARC-Authentication-Results: i=1; mx.kpnmail.nl; spf=pass ...`.
- **Size limit**: messages larger than 10 MiB are skipped and marked as read, so they are not retried.
- **Delivery caveat**: messages are marked as read in the mailbox before the agent handles them. If the daemon crashes in between, that one message is not processed.
- **`pollingIntervalMs`**: delay between IMAP polls (default 30 seconds). Errors back off exponentially up to 60 seconds.
- **`mailbox`**: IMAP folder to poll (default `INBOX`).

### Terminal

WebSocket-based connector for direct CLI access to any persona. Connect from any machine with `talonctl chat`.

```yaml
channels:
  - name: my-terminal
    type: terminal
    enabled: true
    config:
      port: 7700
      host: 0.0.0.0
      token: ${TERMINAL_TOKEN}
```

- **Inbound**: WebSocket JSON messages from `talonctl chat`
- **Outbound**: JSON response over WebSocket, client renders with `marked-terminal`
- **Auth**: Shared token with constant-time comparison, 64KB max payload, 10s auth timeout
- **Thread mapping**: `clientId` — same client always gets the same conversation thread
- **Persona override**: `--persona` flag switches persona at connect time
- **Format**: Raw markdown passthrough (client handles rendering)

#### Connecting

```bash
# Set token via env var or --token flag
export TERMINAL_TOKEN=your-secret-token

# Connect to a running Talon instance
talonctl chat --host 10.0.1.95 --port 7700 --persona assistant

# Or with explicit token
talonctl chat --host 10.0.1.95 --port 7700 --token your-secret-token

# Custom client ID for persistent thread identity
talonctl chat --host 10.0.1.95 --port 7700 --client-id my-laptop
```

The client provides:

- Rendered markdown output via `marked-terminal`
- Typing spinner (`ora`) while the agent works
- Persistent conversation — reconnecting with the same `clientId` resumes the thread
- Graceful disconnect on Ctrl+C

---

## Multi-Connector Setup

You can run N connector instances of the same channel type — for example, multiple Slack bots — each with its own credentials and default persona binding. Channels are identified by `name` (unique), not by `type`.

### Use cases

- **Virtual team** — deploy per-persona bots in a single Slack workspace: PM-bot, Dev-bot, Content-bot, each responding in character.
- **Per-persona Telegram bots** — multiple bots in a shared group, each bound to a different persona.

### Configuration

Add multiple entries of the same `type` under `channels:`, give each a unique `name`, and create a `bindings:` entry for each:

```yaml
channels:
  - name: slack-pm
    type: slack
    enabled: true
    config:
      botToken: ${SLACK_PM_BOT_TOKEN}
      appToken: ${SLACK_PM_APP_TOKEN}
      signingSecret: ${SLACK_PM_SIGNING_SECRET}

  - name: slack-dev
    type: slack
    enabled: true
    config:
      botToken: ${SLACK_DEV_BOT_TOKEN}
      appToken: ${SLACK_DEV_APP_TOKEN}
      signingSecret: ${SLACK_DEV_SIGNING_SECRET}

bindings:
  - persona: product-manager
    channel: slack-pm
    isDefault: true
  - persona: developer
    channel: slack-dev
    isDefault: true
```

### Bot-self filtering

Connectors automatically filter inbound messages from all bot accounts to prevent feedback loops — no configuration needed:

- **Slack** — drops all messages with a `bot_id` field.
- **Discord** — drops all messages from `author.bot` accounts.
- **Telegram** — drops all messages where `from.is_bot` is true.
- **WhatsApp Baileys** — filters via JID-based self-detection.

WhatsApp Business (Cloud API) does not implement bot-self filtering; avoid running multiple Talon bots that share the same WhatsApp Business account.

### Channel routing

The `channel_send` tool routes by channel `name`, so a persona bound to `slack-pm` posts through the PM bot identity and a persona bound to `slack-dev` posts through the Dev bot identity.

### WhatsApp note

If you run multiple WhatsApp Business connectors with inbound webhooks, each must use a unique `webhookPort`.

---

## Personas

A persona defines an AI agent's identity, capabilities, and channel bindings. Bindings are managed separately via `talonctl bind`.

```yaml
personas:
  - name: alfred
    description: Personal assistant
    model: claude-sonnet-5-5
    provider: claude-code
    # Optional for Codex CLI and OpenAI-compatible Responses personas.
    # OpenAI Responses: none, minimal, low, medium, high, xhigh, max, ultra.
    # Codex CLI: minimal, low, medium, high, xhigh, max, ultra.
    # reasoningEffort: medium
    systemPromptFile: personas/alfred/system.md
    skills:
      - web-search
      - calendar
    capabilities:
      allow:
        - channel.send:telegram
        - channel.send:slack
        - net.http
        - schedule.manage
        - memory.access
        - db.query:own

bindings:
  - persona: alfred
    channel: my-telegram
    isDefault: true
  - persona: alfred
    channel: my-slack
    isDefault: true
```

`reasoningEffort` is a persona-level knob for Codex CLI and OpenAI-compatible Responses providers. Talon rejects it at config load for unsupported providers, values unsupported by the persona's provider, and OpenAI-compatible chat-completions mode. Codex CLI accepts `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`; omit the field to use the provider default because Codex CLI does not support `none`. OpenAI-compatible Responses additionally accepts `none`. Use the base model name in `model`; Talon does not support model-name suffix aliases for effort levels.

### Persona templates

Default system prompt templates live in `templates/<name>/system.md` and are safe to commit. The `personas/` directory is gitignored — personal prompts stay local.

When creating a persona, `add-persona` checks `templates/<name>/system.md` first. If a named template exists it is copied to `personas/<name>/system.md`; otherwise a generic starter prompt is generated. Existing files are never overwritten — your customisations are safe.

### Capability Labels

Tools are gated by scoped capability labels. Anything not listed in a persona's
capability configuration is denied by default. Today, tools listed in either
`allow` or `requireApproval` are exposed to the provider runtime. The latter
field is reserved for bridge-level approval enforcement; it does not currently
prompt a user or block execution. The one exception is `script.run`: in
`requireApproval`, it asks the user in the chat before each run that the agent
starts. See [Scripts](#scripts).

| Capability               | Description                                                                 |
| ------------------------ | --------------------------------------------------------------------------- |
| `channel.send:<channel>` | Send messages to a specific channel                                         |
| `channel.react:*`        | React with an emoji to messages in the current conversation (Telegram, WhatsApp) |
| `channel.attach:*`       | Attach files from `attachments.outbound` roots to `channel_send` (every channel except terminal); needs `channel.send` too |
| `persona.send:*`         | Delegate to any persona, list personas, and fetch or cancel delegated tasks |
| `persona.send:<persona>` | Delegate only to that persona (repeat the label for several); same list/status/cancel tools |
| `schedule.manage`        | Create/modify/delete scheduled tasks                                        |
| `memory.access`          | Read/write per-thread structured memory                                     |
| `net.http`               | Fetch external URLs                                                         |
| `db.query`               | Execute read-only database queries                                          |
| `subagent.invoke`        | Invoke sub-agents for delegated tasks                                       |
| `subagent.background`    | Launch and manage background workers                                        |
| `execution.env`          | Manage sandboxed Sprite execution environments                              |
| `script.manage:own`      | Write, test and send scripts for approval                                   |
| `script.run:<name>`      | Run that approved script. `script.run:*` covers all scripts of the persona  |

### Capability Resolution

When an agent requests a tool:

```mermaid
flowchart LR
    A[Tool request] --> B{In persona's<br/>capability configuration?}
    B -->|not listed| C[Reject]
    B -->|allow or requireApproval| D[Expose tool to provider runtime]
```

---

## Skills

Skills are modular bundles of prompts, tools, and configuration that snap onto personas. Skills use **lazy loading** — only metadata (name + description) is injected into the system prompt. Full instructions are loaded on demand when the agent calls the `skill_load` tool.

### Skill Formats

Two on-disk formats are supported:

**SKILL.md** (recommended) — single file with YAML frontmatter:

```
skills/<skill_name>/
  SKILL.md             # YAML frontmatter + markdown instructions
  mcp/*.json           # MCP server definitions (optional)
  tools/*.yaml         # tool manifests (optional)
  migrations/*.sql     # DB migrations (optional)
```

**skill.yaml + prompts/** (legacy) — separate manifest and prompt files:

```
skills/<skill_name>/
  skill.yaml           # metadata, required capabilities
  prompts/*.md         # prompt instruction fragments
  mcp/*.json           # MCP server definitions (optional)
  tools/*.yaml         # tool manifests (optional)
  migrations/*.sql     # DB migrations (optional)
```

### Adding a Skill

```bash
# SKILL.md format (recommended)
npx talonctl add-skill --name web-search --persona assistant --format skillmd

# Legacy YAML format
npx talonctl add-skill --name web-search --persona assistant
```

### Lazy Loading

Only skill name and description are included in the agent's system prompt per run. When the agent needs a skill's full instructions, it calls `skill_load`. MCP servers from skills still connect eagerly at startup.

| Scenario           | Eager (old) | Lazy (current) |
| ------------------ | ----------- | -------------- |
| 7 skills, using 1  | ~21k tokens | ~3.7k tokens   |
| 20 skills, using 0 | ~60k tokens | ~2k tokens     |

Background agents use eager loading to ensure full access without calling `skill_load`.

#### Per-skill eager opt-in

Some skills describe reflexive behaviors (e.g. "search memory before answering") that smaller models miss when only the description is available. Mark such a skill `eager: true` in its `SKILL.md` frontmatter (or `skill.yaml`) and its full body is merged into the persona system prompt at startup — the rest of the persona's skills stay lazy.

```yaml
---
name: my-skill
description: Use when …
eager: true
---
```

Defaults to `false`. Useful when a persona runs on a model that doesn't reliably autonomously call `skill_load` for indirect triggers (most open-weight ≤70B-effective models).

The Talon + Postgram starter stack includes an eager `postgram-memory` skill. Its search guidance treats compact Postgram hits as matched chunks: before answering factual status, policy, completion, or verification questions from memory, the agent recalls the relevant full entities by ID and reports when the answer cannot be confirmed. See [`starter-stack/README.md`](starter-stack/README.md#how-the-agent-uses-postgram).

### Skill Resolution

Persona capabilities and skill requirements are intersected at runtime:

```
granted = persona.capabilities ∩ skill.requiredCapabilities
```

Skills with unmet capabilities produce a warning at startup and are skipped.

### HTTP MCP Servers and OAuth

For HTTP / SSE MCP servers that require OAuth (e.g. Glean, GitHub Enterprise),
Talon owns the token lifecycle directly — no `mcp-remote` or other stdio
bridge process at runtime. The auth flow supports Dynamic Client Registration
or a pre-registered OAuth client whose credentials are referenced from the
daemon environment.

The interactive OAuth dance lives in `talonctl auth-mcp`, runs once per
server, and writes a refreshable token bundle into Talon's data dir. The
daemon reads + refreshes that bundle on every agent run and injects the
resulting `Authorization: Bearer <token>` header into the MCP server config
before the provider sees it. Providers never receive the OAuth cache or client
credentials; Talon applies a native-tool restriction for runs that use an
OAuth-authenticated MCP server.

**Add an OAuth-protected server:**

```bash
talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2
```

By default, `talonctl auth-mcp` uses Dynamic Client Registration when the
authorization server advertises it. For a pre-registered client, set the
client credential variable names (not their values) when adding the server:

```bash
talonctl add-mcp --skill work-search --name enterprise-search --transport http \
  --url https://search.example.com/mcp --auth oauth2 \
  --scopes search:read \
  --client-id-env SEARCH_OAUTH_CLIENT_ID \
  --authorization-server-issuer https://identity.example.com \
  --client-secret-env SEARCH_OAUTH_CLIENT_SECRET \
  --token-endpoint-auth-method client_secret_basic
```

`client_secret_post` is also supported. With a client secret, the default is
`client_secret_basic`; if no secret is needed, omit `--client-secret-env` and
the client defaults to the public `none` method. Put
the actual values in `.env`, which Docker Compose injects into the daemon.
Talon requests no OAuth scopes by default; use `--scopes <scope...>` to ask
only for the scopes this persona needs, rather than automatically requesting
every scope advertised by the provider.
Register `http://127.0.0.1:8788/callback` as an allowed redirect URI for a
pre-registered client (and use the matching port if you change it).
If the MCP resource URL or configured scopes change, rerun `auth-mcp`; Talon
rejects a cached token bundle whose authorization context no longer matches.
Talon expands `${ENV_VAR}` references in MCP headers and stdio environment
values once. If the resulting value still contains provider-expandable
environment syntax (for example `$VAR` or `${VAR}`), Talon fails closed before
provider startup because some provider CLIs expand those references in their
MCP configuration.

For an MCP server using a static API token instead, use an environment
placeholder in an HTTP header or stdio environment value. Quote the argument
so your shell does not expand it before Talon writes the skill definition:

```bash
talonctl add-mcp --skill work-search --name internal-search --transport http \
  --url https://search.example.com/mcp \
  --headers 'Authorization=Bearer ${SEARCH_API_TOKEN}'
```

`talonctl env-check` reports missing variables referenced by `talond.yaml` and
by MCP server definitions under `skills/*/mcp/*.json`. It reports names and
status only, never values.

**Skill config shape:**

```json
{
  "name": "glean",
  "config": {
    "name": "glean",
    "transport": "http",
    "url": "https://contentful-be.glean.com/mcp/default",
  "auth": {
    "kind": "oauth2",
    "clientIdEnv": "SEARCH_OAUTH_CLIENT_ID",
    "clientSecretEnv": "SEARCH_OAUTH_CLIENT_SECRET",
    "authorizationServerIssuer": "https://identity.example.com",
    "tokenEndpointAuthMethod": "client_secret_basic"
    }
  }
}
```

The skill loader stamps `auth.tokenStore: "<skillName>/<serverName>"` when
omitted. Token bundles live at `<dataDir>/mcp-auth/<tokenStore>.json` (mode
0600, atomic temp+rename writes).

**One-time authorisation:**

```bash
# Native install (operator's desktop — opens local browser)
talonctl auth-mcp work-search:glean

# Docker starter on the same desktop: open the printed URL in the host browser
talonctl auth-mcp work-search:glean --docker

# Remote native daemon (operator connects over SSH)
talonctl auth-mcp work-search:glean --headless
# Prints the auth URL plus an `ssh -L <port>:localhost:<port> server`
# command. Run the SSH forward from your local machine, then open the URL
# in your local browser — the callback comes back over the forward.
```

The Docker starter publishes the callback on host loopback only
(`127.0.0.1:8788`). `--docker` listens on the container interface only while
the one-time authorization command is running; it does not expose the callback
to the LAN. If you change `--port`, change the Compose port mapping to match.

OAuth MCP resource URLs must use HTTPS. The command performs Dynamic Client
Registration (RFC 7591) when configured without a client id, generates a PKCE
challenge, runs the standard authorisation-code flow, and persists the
resulting access + refresh tokens.
For pre-registered clients, `authorizationServerIssuer` is required and pins
metadata discovery to the configured HTTPS issuer; pre-registered credentials
use environment-variable references and the client secret is not copied into
the token bundle. DCR-issued token
bundles are stored under `<dataDir>/mcp-auth/` with mode `0600`; the daemon
picks up a new bundle on the next agent run, with no restart required.

When a persona uses an OAuth-authenticated HTTP/SSE MCP server, or does not
set `nativeTools: true` (see [Provider-native tools](#provider-native-tools)),
Talon disables the provider's native shell and filesystem tools. Provider web search/fetch,
Talon's capability-gated host tools, and configured MCP servers remain
available. Codex CLI cannot disable its native tools, so those runs fail closed
with a provider-switch message. This limits model-visible tool access; it is
not OS-level isolation from another process running as the daemon's Unix user.

**Refresh:** the daemon automatically refreshes access tokens that fall
within 60 s of expiry, using the cached `refresh_token` and the OAuth
provider's `token_endpoint`. If both access and refresh have expired,
agent runs fail loudly with a "re-run `talonctl auth-mcp`" message.

---

## Sub-Agents

### Why Sub-Agents?

The main agent (Claude Sonnet) is powerful but expensive. Many tasks it performs are mechanical — searching files, retrieving memories, grooming stale data, summarizing transcripts. These don't need Sonnet-level reasoning; a cheaper model like Haiku can handle them in a fraction of the cost and time.

Sub-agents solve this by offloading specific, well-scoped tasks to cheap models. The main agent stays focused on conversation and decision-making, while sub-agents handle the grunt work and return structured results. This keeps per-message costs low without sacrificing capability.

### How Sub-Agents Work

1. The main agent calls `subagent_invoke` via MCP, specifying a sub-agent name and input
2. The daemon validates that the persona is assigned this sub-agent and has the required capabilities
3. The **ModelResolver** creates an AI SDK model instance for the configured API provider or an isolated direct CLI adapter for an enabled subscription provider
4. The sub-agent's `run()` function executes with a system prompt, model, and injected services
5. Results flow back to the main agent as structured data

### Model Overrides and Failover

By default, each sub-agent uses the model declared in its `subagent.yaml` manifest. Operators can override this in `talond.yaml` without editing manifests, and configure an ordered failover chain so if the primary model is unavailable, the next is tried automatically.

```yaml
subagents:
  memory-groomer:
    model:
      - provider: ollama
        name: qwen3-30b
        # maxTokens: 4096     # optional — falls back to subagent.yaml default
        # timeoutMs: 120000   # optional per-model wall-clock timeout (min 1000)
      - provider: anthropic
        name: claude-haiku-5-5
  session-summarizer:
    model:
      - provider: openai
        name: gpt-5.4-spark
```

**Per-model fields:**

| Field             | Purpose                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `provider`        | Provider slot: `anthropic`, `openai`, `google`, `ollama`, `claude-code`, or `codex-sandbox` (required)                    |
| `name`            | Model name as the provider expects it (required)                                                                         |
| `maxTokens`       | Max output tokens; falls back to the manifest value. Advisory for subscription-backed adapters                          |
| `contextWindowTokens` | Context window of this model. On `session-observer` and `session-reflector` models it sets the observer transcript cap and the reflector input check (see [Context budget](docs/context-management.md#context-budget)) |
| `timeoutMs`       | Per-model wall-clock timeout. On expiry the runner aborts the in-flight AI SDK call and fails over to the next model     |
| `providerOptions` | Free-form record forwarded to the AI SDK call. Use this for vendor-specific knobs (see `providerOptions` below)         |

`anthropic`, `openai`, `google`, and `ollama` are AI SDK provider slots.
`claude-code` is a direct, subscription-authenticated adapter available only to
sub-agents after explicit opt-in under `subagentCli`. `codex-sandbox` is a
subscription-authenticated adapter that calls a separately deployed Codex
runner under `subagentSandbox`; neither uses the foreground/background
`AgentProvider` registry. `codex-cli`, `gemini-cli`, and `openai-compatible`
are not sub-agent model providers; use `ollama` for OpenAI-compatible
sub-agent endpoints. Direct Codex CLI remains deliberately excluded because its
agentic execution mode cannot enforce Talon's filesystem-read boundary.

#### Subscription-backed sub-agents

Use this for small, bounded sub-agent tasks when the daemon's OS user is already
logged into Claude Code, or when a separately contained runner is logged into a
dedicated Codex/ChatGPT account. Neither path uses `auth.providers` or an API
key. The Claude child receives an explicit environment allowlist containing its
normal Claude login paths and, for headless setups, `CLAUDE_CODE_OAUTH_TOKEN`.
API-key and alternate API-routing environment variables are excluded before it
starts.

```yaml
subagentCli:
  claudeCode:
    enabled: true
    command: claude # optional path or command name

subagentSandbox:
  codex:
    enabled: true
    endpoint: http://codex-runner:9700 # use http://127.0.0.1:9700 for a native daemon
    token: ${TALON_CODEX_RUNNER_TOKEN}
    startupTimeoutMs: 30000 # wait for the supervised runner before accepting work

subagents:
  session-summarizer:
    model:
      - provider: claude-code
        name: claude-sonnet-5-5
        timeoutMs: 60000
      - provider: codex-sandbox
        name: gpt-5.6-terra
        timeoutMs: 60000
      - provider: anthropic # ordinary API fallback, if configured
        name: claude-haiku-5-5
```

Each attempt is a single isolated generation, not an agent run: no Talon host
tools, MCP servers, provider sessions, or persona tool access are exposed.
Claude Code runs in safe mode with tools disabled and no session persistence.
The configured `timeoutMs` aborts the whole CLI process group, waits briefly
for cleanup, and then fails over. Claude Code does not provide a hard
`maxTokens` limit. Codex uses a fresh App Server process, ephemeral thread, and
empty temporary home/workspace per attempt. System instructions are passed in
the App Server's trusted developer-instruction field, while the task remains a
user message. It starts only with ChatGPT authentication; API-key and gateway
authentication fail closed. The runner has no Talon host-tools bridge, MCP
configuration, persona data, host mounts, or Docker socket. Any built-in Codex
tool activity is interrupted and returned as a failed attempt, so the next
model can take over.

##### Codex runner deployment

The runner is an optional, externally supervised sidecar, not a process inside
`talond`. It is the required containment boundary on Linux and macOS (via
Docker Desktop's Linux VM). Use a dedicated Codex/ChatGPT account: its runner
login remains sensitive subscription state even though it is never exposed to
Talon. When enabled, `talond` waits for the runner's authenticated `/readyz`
endpoint before it starts channels, scheduling, or queue processing. It never
starts Docker or Podman itself: granting the daemon container-runtime authority
would defeat this containment boundary.

For the Docker starter, add a random `TALON_CODEX_RUNNER_TOKEN` (at least 32
characters) to `.env`, then start the optional profile and authenticate inside
the isolated runner volume:

```bash
docker compose --profile codex-sandbox up -d
docker compose exec -e CODEX_HOME=/auth -it codex-runner codex login
docker compose exec -e CODEX_HOME=/auth codex-runner codex login status
```

This is a one-time deployment and login step. The Compose service uses
`restart: unless-stopped`, so Docker restarts it automatically after host
reboots; do **not** run `node dist/codex-runner/index.js` on the Talon host.
The Compose service has no host port, no Talon volume, and no Docker socket.

For a native Linux daemon managed by systemd, install the runner dependency
alongside Talon. The runner remains a separate Docker container and systemd
starts it before `talond` on every boot:

```bash
sudo ./deploy/install-service.sh --user talon --dir /home/talon/talon --codex-runner
sudo systemctl start talon-codex-runner
sudo docker compose -f deploy/docker-compose.yaml -f deploy/docker-compose.native-runner.yaml \
  --profile codex-sandbox exec -e CODEX_HOME=/auth codex-runner codex login
sudo systemctl start talond
```

Use `endpoint: http://127.0.0.1:9700` for that native setup. The interactive
login is the only manual runner action; its Docker service and `talond` then
start together after reboots. On macOS, create the same runner once with Docker
or rootless Podman and `--restart unless-stopped`; configure Docker Desktop (or
your container runtime) to start at login. The runner is published only on
loopback for a native daemon:

```bash
docker build -f deploy/Dockerfile.codex-runner -t talon-codex-runner .
docker volume create talon-codex-runner-auth
docker run --rm -it -v talon-codex-runner-auth:/auth -e CODEX_HOME=/auth \
  --entrypoint codex talon-codex-runner login
docker run -d --name talon-codex-runner --restart unless-stopped \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --cap-drop ALL --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges:true \
  -p 127.0.0.1:9700:9700 -v talon-codex-runner-auth:/auth \
  -e TALON_CODEX_RUNNER_TOKEN="$TALON_CODEX_RUNNER_TOKEN" talon-codex-runner
```

Authenticate Claude Code interactively as the same OS user that runs `talond`
before enabling it. Restart the daemon after changing `subagentCli`,
`subagentSandbox`, or a sub-agent model chain; hot reload does not rebuild the
resolver and bound sub-agent runners. Plan/quota consumption and any
subscription price are external to Talon, so sub-agent results may include token
counts where the CLI supplies them but never invent a `costUsd` value.
Authentication, quota, runner, or CLI failures are normal failover failures and
try the next entry in the chain.

**How failover works:**

1. The runner tries each model in the `model` array in order
2. If a model fails (missing credentials, provider down, runtime error), it logs a warning and tries the next
3. On timeout, the runner aborts the in-flight call via `AbortController` and fails over — timeouts are not terminal
4. After exhausting the override list, the manifest's `model` is tried as a final fallback
5. If all models fail, the error includes a summary of each attempt and why it failed

Overrides apply everywhere a sub-agent runs, including the context roller's summarizer path. Each attempt gets its own `timeoutMs` and `providerOptions` — settings do not leak across chain entries. `providerOptions` is ignored for subscription-backed entries.

Sub-agents with no entry in `subagents:` use their manifest model unchanged. All per-model fields except `provider` and `name` are optional.

#### Long-running limits for slow local models

Local models can spend many minutes on prompt evaluation or silent reasoning, and delegated tasks can run 30-60 minutes. Three limits matter:

- **Host-tools MCP client timeout** — the internal `__talond_host_tools` server is given a client timeout derived from `PERSONA_TASK_WAIT_MAX_MS` (30 min) plus the transport grace and a 60 s margin (`HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS` in `src/tools/tool-timeouts.ts`), so `persona_send` with `await_reply` and `persona_task_status` with `wait_ms` are no longer cut at Mastra's 60 s default. Applies to foreground runs and background-agent workers. Not configurable. Only the Mastra / OpenAI-compatible path has this client timeout to raise; Claude, Gemini CLI and Codex CLI runs keep the MCP tool-call limit of their own CLI.
- `options.requestIdleTimeoutSeconds` (openai-compatible providers, default `1800`, `0` = no limit, max `86400`) — how long the wrapper waits for response headers or between streamed body chunks before the request fails. Replaces Node's 300 s undici defaults (`UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT`).
- `options.commandTimeoutSeconds` (openai-compatible providers, default `30`, `1..86400`) — default timeout of the native `execute_command` tool. Agents can still pass `timeout` per call.

The persona's `queryTimeoutMinutes` remains the outer bound for the whole run (the background-agent timeout for background workers). Provider `options` are read once at startup: after changing them, restart the daemon — `talonctl reload` keeps the running values and logs a warning.

#### `providerOptions` — vendor knob passthrough

`providerOptions` is a free-form record of fields forwarded verbatim to the AI SDK call (`generateText` / `generateObject`). Use it to pass vendor-specific knobs like sampling parameters or custom chat template arguments.

**Effective only on the `ollama` slot.** The `ollama` provider is Talon's OpenAI-compatible passthrough entry point — point it at any OpenAI-compatible endpoint (real Ollama, llama.cpp, vLLM, a Cloudflare-tunneled node) via `auth.providers.ollama.baseURL`. Typed providers (`anthropic`, `openai`, `google`) and subscription CLI providers silently drop unknown fields, so keep `providerOptions` on the `ollama` entry of your chain.

**Example — route `session-summarizer` to Qwen3 on llama.cpp with thinking mode disabled, fall back to Claude:**

```yaml
auth:
  providers:
    ollama:
      baseURL: http://localhost:8080/v1 # llama.cpp OpenAI-compatible endpoint

subagents:
  session-summarizer:
    model:
      - provider: ollama
        name: Qwen3.5-35B-A3B-UD-Q4_K_XL
        timeoutMs: 180000
        maxTokens: 32768
        providerOptions:
          chat_template_kwargs:
            enable_thinking: false
      - provider: anthropic
        name: claude-sonnet-5-5
        timeoutMs: 60000
        # no providerOptions on the fallback — Claude would drop them anyway
```

The runner wraps `providerOptions` under the active model entry's provider name internally (the user-facing YAML shape is flat). On failover to the Anthropic entry, `providerOptions` is not carried over — the Qwen-specific `chat_template_kwargs` never reaches Claude.

**Built-in sub-agent names** (use these as keys under `subagents:` in `talond.yaml`):

| Name                 | Default model               | Description                                                   |
| -------------------- | --------------------------- | ------------------------------------------------------------- |
| `file-searcher`      | `claude-haiku-5-5`          | Search files by content, return ranked results with snippets  |
| `memory-retriever`   | `claude-haiku-5-5`          | Find relevant memories via keyword pre-filter + LLM rerank    |
| `memory-groomer`     | `claude-haiku-5-5`          | Prune stale, consolidate duplicate memory items               |
| `session-summarizer` | `claude-sonnet-5-5`         | Compress transcripts for rolling context window (legacy)      |
| `session-observer`   | `claude-sonnet-5-5`         | Generate dated, prioritized observations for long-term memory |
| `session-reflector`  | `claude-sonnet-5-5`         | Consolidate observations when log grows too large             |
| `spark-coder`        | `gpt-5.4-spark`             | Fast single-shot code generation (requires `OPENAI_API_KEY`)  |
| `vision`             | `claude-haiku-5-5`          | One-shot multimodal Inspection of thread Images (see [Images](#images)) |

Sub-agents are loaded from three locations at startup (later overrides earlier):

1. **Built-in** (`dist/subagents/default/`) — ships with the daemon
2. **Project-level** (`cwd()/subagents/`) — custom agents in the project directory
3. **Data directory** (`dataDir/subagents/`) — deployment-specific agents

### Sub-Agent Structure

```
src/subagents/default/<agent_name>/    # built-in agents (compiled with daemon)
  subagent.yaml          # manifest: model, capabilities, timeout
  index.ts               # entry point: run(ctx, input) -> Result<SubAgentResult>
  prompts/*.md           # system prompt fragments (concatenated in order)
  lib/                   # optional helper modules
```

### Authoring Custom Sub-Agents

The `run(ctx, input)` function receives a `SubAgentContext` from the runner. A custom sub-agent **must** forward the following context fields to any Vercel AI SDK `generateText` / `generateObject` call it makes:

```typescript
import { generateText } from 'ai';

export async function run(ctx, input) {
  const { text } = await generateText({
    model: ctx.model,
    system: ctx.systemPrompt,
    prompt: '...',
    maxOutputTokens: ctx.maxOutputTokens,
    experimental_telemetry: ctx.telemetry,
    abortSignal: ctx.abortSignal, // REQUIRED — see below
    providerOptions: ctx.providerOptions, // REQUIRED — for ollama passthrough
  });
  // ...
}
```

**`ctx.abortSignal` is a hard requirement, not a nice-to-have.** The runner creates an `AbortController` per model attempt and aborts it when the per-model `timeoutMs` fires. Sub-agents that do not forward `ctx.abortSignal` to their in-flight LLM calls will:

1. Keep consuming the upstream provider's resources (tokens, rate limit quota, compute) after the runner has given up on that model
2. Keep running in the background while failover already advances to the next model — producing overlapping, orphaned work
3. Resolve later with a result that nothing is listening for, masking incidents

All five built-in sub-agents forward both fields. Copy the pattern above when authoring new ones.

**`ctx.providerOptions`** is only non-undefined when the active model entry is on the `ollama` provider slot (Talon's OpenAI-compatible passthrough). The runner wraps the user's override record under the provider name, and typed providers (`anthropic`, `openai`, `google`) receive `undefined` so they never see foreign body fields.

### Built-in Sub-Agents

#### `file-searcher`

**Problem:** The main agent has no filesystem access outside its sandbox. When a user asks "find my notes about deployment," the agent would need to read every file itself — slow, expensive, and context-heavy.

**Solution:** Uses a cascading search backend (`rg` → `grep` → Node.js `readdir`/`readFile`) to find matches by content, then optionally ranks results with an LLM when there are too many hits. Returns ranked file paths with relevant snippets.

|                           |                                                                           |
| ------------------------- | ------------------------------------------------------------------------- |
| **Model**                 | Haiku 5.5                                                                 |
| **Required capabilities** | `fs.read:*`                                                               |
| **Timeout**               | 30s                                                                       |
| **Input**                 | `{ query, rootPaths?, extensions?, maxFileSize?, maxResultsWithoutLlm? }` |
| **Output**                | Ranked list of `{ path, snippet, relevance }`                             |

The search cascade tries `rg --json` first (fastest, with `--ignore-case`, `--max-filesize`, context lines), falls back to `grep -rni` if rg isn't installed, and finally to a pure Node.js implementation as a last resort. If fewer than 20 matches are found, they're returned directly without LLM ranking.

#### `memory-retriever`

**Problem:** As threads accumulate memory items (facts, summaries, notes), finding the right ones for context becomes a search problem. Loading all memories into the main agent's context is wasteful when only a few are relevant.

**Solution:** Reads all memory items for the current thread, applies a keyword pre-filter, then uses an LLM to rank the remaining candidates by relevance to the query. Returns the top-K results with relevance scores and reasoning.

|                           |                                                           |
| ------------------------- | --------------------------------------------------------- |
| **Model**                 | Haiku 5.5                                                 |
| **Required capabilities** | `memory.access:*`                                         |
| **Timeout**               | 30s                                                       |
| **Input**                 | `{ query, topK?, threshold? }`                            |
| **Output**                | Ranked list of `{ id, type, content, relevance, reason }` |

If fewer than 10 keyword matches are found, they're returned directly without LLM ranking. The LLM filters out items with relevance below 0.3.

#### `memory-groomer`

**Problem:** Memory items accumulate over time — duplicates, outdated facts, superseded summaries. Without grooming, context assembly pulls in stale data that confuses the main agent.

**Solution:** Reads memory items for the current thread (optionally filtered by time window), sends them to an LLM that classifies each as `prune` (delete), `consolidate` (merge duplicates into one), or `keep`. Executes the recommended actions against the database. Consolidation inserts the merged entry before deleting sources to prevent data loss.

|                           |                                                                 |
| ------------------------- | --------------------------------------------------------------- |
| **Model**                 | Haiku 5.5                                                       |
| **Required capabilities** | `memory.access:*`                                               |
| **Timeout**               | 30s                                                             |
| **Input**                 | `{ periodMs?, protectedKeyPrefixes? }` (optional: only groom items from the last N ms; skip keys starting with any given prefix) |
| **Output**                | `{ pruned, consolidated, kept }` counts                         |

Uses `generateObject` with a Zod discriminated union schema to ensure the LLM returns valid, typed actions.

**Protected keys:** pass `protectedKeyPrefixes` (e.g. `["mail:", "calendar:"]`) to exclude operational-state keys owned by other tasks (last-checked timestamps, dedup lists). Matching memory items (item id = `memory_access` key) are removed before the model sees the list and can never be pruned or consolidated; the summary reports how many were skipped.

#### `session-summarizer`

**Problem:** Long conversations consume context window space. When the agent resumes a thread, it needs the key facts without replaying the entire transcript.

**Solution:** Takes a raw conversation transcript and compresses it into a structured summary using `generateObject` with a Zod schema. Returns key facts (important decisions and information), open threads (unresolved topics), and a narrative summary.

|                           |                                                                  |
| ------------------------- | ---------------------------------------------------------------- |
| **Model**                 | Sonnet 5.5                                                        |
| **Required capabilities** | none                                                             |
| **Timeout**               | 30s                                                              |
| **Input**                 | `{ transcript }`                                                 |
| **Output**                | `{ keyFacts: string[], openThreads: string[], summary: string }` |

This sub-agent is called automatically by the **rolling context window** (see below) — it is not invoked manually by the agent.

#### `spark-coder`

**Problem:** Code generation tasks inside agentic loops are bottlenecked by the main model's speed. The parent agent already knows what code to generate — it just needs a fast model to produce it.

**Solution:** Uses OpenAI's `gpt-5.3-spark` for fast, single-shot code generation. Receives a task description, optional context files, and optional constraints, then returns structured file operations (create or replace) via `generateObject` with a Zod schema. The parent agent handles all filesystem I/O; this sub-agent is pure generation with no tool use or agentic loop.

|                           |                                                       |
| ------------------------- | ----------------------------------------------------- |
| **Model**                 | GPT-5.3 Spark (OpenAI)                                |
| **Required capabilities** | none                                                  |
| **Requires env**          | `OPENAI_API_KEY`                                      |
| **Timeout**               | 60s                                                   |
| **Input**                 | `{ task, contextFiles?, constraints? }`               |
| **Output**                | `{ files: [{ path, content, action }], explanation }` |

This sub-agent is only loaded when `OPENAI_API_KEY` is set in the environment. Pairs well with the `execution_env` host tool for a generate → test → fix loop where the parent agent orchestrates between spark-coder (fast generation) and Sprites (sandboxed execution).

#### `vision`

**Problem:** Personas often use text-only models, and providers retain prior inputs in a session. Sending every uploaded picture into the main agent's history is expensive, and it does not work at all for text-only personas.

**Solution:** Pixels go only to this dedicated sub-agent, in a single multimodal request. The main agent receives Image metadata and textual Findings instead. Every persona gets the same Inspection interface regardless of its own vision support, and image-token history never enters the main agent's session ([ADR-0001](docs/adr/0001-vision-subagent.md)).

|                           |                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Model**                 | Claude Haiku 5.5 (Anthropic) — override under `subagents.vision.model`                             |
| **Required capabilities** | none (gated by persona assignment + `subagent.invoke`)                                             |
| **Timeout**               | 60s                                                                                                  |
| **Input**                 | `{ imageIds: string[], question: string }`                                                          |
| **Output**                | `{ findingId, imageIds, answer, extractedText, uncertainty, model, usage }`                         |

Two rules distinguish it from the other sub-agents:

- **Vision-capable chain only.** Every entry in the chain must be `anthropic`, `openai`, `google`, or `ollama`. Config load rejects a text-only override (`claude-code`, `codex-sandbox`) rather than skipping it, and startup revalidates the entire effective chain — including the built-in manifest fallback — before any channel work. Missing credentials stay an explicit invocation error; an Inspection is never rerouted to the foreground model.
- **All-or-nothing input validation.** A nonempty `question` plus 1 to `images.maxPerInspection` distinct, current-thread, successfully-processed Image IDs. Unknown, cross-thread, duplicate, still-processing, Rejected or Unavailable IDs, and too many IDs, fail the **whole** call before any model request. Paths and URLs are never accepted, and the list is never truncated.

Failover keeps every image part: each retry is an independent request carrying the question and all images, rechecking availability and honouring timeouts. If the chain is exhausted, no Finding is created — Talon never drops pixels to manufacture an answer. See [Images](#images).

### Rolling Context Window

Long conversations eventually fill a provider's context window. Talon monitors provider-specific context metrics after each agent run and automatically rotates the session when the configured threshold is exceeded, keeping conversations seamless without jarring resets. For Claude latency optimization, `cache_total_input_tokens` is the strongest signal because it tracks the total cached session footprint after the run. For Codex, `cache_read_input_tokens` is the best latency-oriented signal because the CLI reports cached prompt reuse as `cached_input_tokens`, which Talon normalizes into `cache_read_input_tokens`.

**How it works:**

```
Agent run completes → selected trigger metric exceeds threshold?
  ├── No  → Continue normally (session resumes next time)
  └── Yes → ContextRoller triggers:
            1. Reconstruct transcript from messages table
            2. Call session-summarizer (cheap model, ~30s)
            3. Store summary as memory item (type: 'summary')
            4. Clear session → next run starts fresh
                               ↓
            ContextAssembler injects into fresh session:
            ┌─────────────────────────────────────────────────────┐
            │ ## Prior-conversation state (read-only)             │
            │ [Latest session summary / recent observations,      │
            │  bounded by a char budget]                          │
            │ ### Recent Messages                                 │
            │ [Every turn AFTER the most recent rotation (safety  │
            │  cap 200), tagged as "[turn N, user, <time>]: ..."] │
            └─────────────────────────────────────────────────────┘
```

**Key design decisions:**

- **80K threshold** — leaves headroom for current turn I/O (~10-20K) within Sonnet's 200K window. Fresh sessions start at ~10-15K, giving ~70K of organic conversation before the next rotation.
- **Summaries are memory items** — stored as `memory_items` with type `summary`, so they're subject to `memory-groomer` consolidation. Old summaries get merged/pruned automatically.
- **Daemon-side, not agent-side** — the agent never knows its session was rotated. The system prompt stays stable so prompt-prefix caches stay valid. The history block and the current time go at the start of the live prompt, before the user's message. Voice runs keep the time in the system prompt.
- **Awaited, not fire-and-forget** — rotation completes before the next queue item is processed, preventing race conditions.
- **Prompt injection mitigation** — injected historical content is framed as "prior-conversation state" and replayed turns use bracketed state tags (`[turn N, user, <time>]: …`) rather than `User:` / `Assistant:` role markers, so the main agent doesn't mistake historical context for live instructions. Recent Messages holds every turn AFTER the most recent rotation via `metadata.rotatedThroughTs` (safety cap 200), so rotation, not a fixed window, bounds the history; pre-rotation turns are already compressed in the summary/observation.
- **Bounded observation replay** — for the observational-memory path, the ContextAssembler replays observations up to a character budget (`max(20,000, reflectionThresholdChars)`) rather than concatenating the full log. This keeps prompt size flat over the thread's lifetime while preserving the newest state snapshot plus recent consolidated history.
- **Scheduled messages keep the session** — when a scheduled task (or another conversation, or a background task) sends into a chat with `channel.send` or `channel.broadcast`, the chat's provider session is kept. The next resumed run in that chat is shown every message it missed, oldest first, ahead of the user's message:

  ```
  [You sent this message to this chat at 2026-11-28 08:00, from a scheduled task (id 4521)]
  What's on your plate today?

  [New message in this chat]
  Mostly meetings
  ```

  "Missed" is worked out from the database (outbound rows from other threads' runs since the session's last completed run), so a daemon restart between the send and the reply loses nothing, and each message is shown once. A run that fails shows them again on the retry. At most 20 messages and 16,000 characters are shown; older ones are counted in an `[N earlier messages … are omitted]` line. Fresh sessions get the messages from Recent Messages instead. Voice, A2A and schedule runs never resume a session, so they are unaffected.
- **Summarizer falls back to the main model on openai-compatible** — the observer, reflector and legacy summarizer default to a hosted model. When none of a summarizer's models resolves from the configuration at startup (no API key, for example; this is a config check, not a network call), an openai-compatible provider runs it on its own endpoint and `options.defaultModel` instead, so rotation works without any cost beyond the main model. The fallback uses the provider's base URL, credential, `options.headers` and `options.providerOptions`, always over Chat Completions (also for a provider with `apiMode: responses`), with the summarizer's output budget capped at a quarter of `contextWindowTokens`. It needs `options.defaultModel`; the daemon logs which summarizer runs on which model, or why there is no fallback. A `subagents.<name>` override is never replaced, not even when it does not resolve (rotation then stays off and a warning says so). Claude Code and Codex compact their own sessions and get no fallback; neither does Gemini. Bindings are made at startup; a config reload does not change them.
- **Stateless providers observe on window overflow** — a provider without a provider-side session (openai-compatible without `sessionMode: previous_response_id`, Gemini CLI) rebuilds its context every run, so its prompt rarely reaches `thresholdRatio` and the usage trigger alone would leave everything between the last observation and the recent window unseen. With `summarizer: session-observer`, once `2 × recentMessageCount` messages are unobserved, the observer compresses all but the newest `recentMessageCount` and the observation boundary moves to the last observed message. These runs are shown up to `2 × recentMessageCount` recent messages, so every message is either in the observation log or shown verbatim. The observer runs roughly once per `recentMessageCount` messages; no session is rotated, no `continue` is queued, and a stale pre-roll tail is removed. The legacy `session-summarizer` re-summarizes the whole thread and does not do this; use `session-observer` for stateless providers. The usage trigger itself also counts the tool output of the run, which the next run never replays. For a stateless provider the roller therefore rotates on the usage trigger only when the stored history since the last observation fills at least a tenth of `contextWindowTokens`. Below that, a run full of tool output does not rotate.
- **Durable completion state** — each observation persists `taskComplete` in metadata. When the observer flags the prior turn as complete, the assembler suppresses "Current task:" / "Next step:" hints so stale task pointers don't survive rotation and cause the agent to re-enter old work.

**Files:** `src/daemon/context-roller.ts`, `src/daemon/context-assembler.ts`

#### Observational memory (long-term context)

The default `session-summarizer` produces a single summary blob that gets overwritten on each rotation — history beyond the last rotation is lost. For long-running conversations (e.g. Telegram threads spanning days), switch to **observational memory** by setting `summarizer: session-observer`.

Instead of overwriting, observations **append** over time as a dated, prioritized decision log:

```
Date: 2026-04-07
- 🔴 14:10 User wants to replace openai-compatible provider with Mastra Harness
- 🔴 14:12 Decision: keep existing provider, add new mastra-code provider alongside
- 🟡 14:15 LibSQL storage uses separate mastra.db to avoid WAL contention
- 🟢 14:20 Background invocations not supported yet

Date: 2026-04-07
- 🔴 16:30 Implemented observational memory for context roller
- 🟡 16:45 Reflector threshold set at 40K chars
```

When the observation log exceeds 40K characters, the `session-reflector` sub-agent consolidates — merging related observations, dropping superseded context, and preserving important decisions. This gives the agent long-term memory that survives many rotations. The reflector carries `taskComplete`, `currentTask`, `suggestedContinuation`, and the rotation-snapshot timestamp forward onto the consolidated row.

Each observation also carries `taskComplete`, `currentTask`, and `suggestedContinuation` metadata. When `taskComplete` is true, hints are neither persisted nor surfaced — so the agent resumes only when there is genuinely unfinished work, and stale task pointers don't drift across rotations. A stateless provider gets an automatic "continue" after a rotation only for unfinished work that does not wait for the user. If the agent's last message ends with a question, or the observer sets `waitingForUser` (the agent asked a question, proposed a plan or specification, or asked for approval), Talon sends no "continue" and the agent waits for the user's answer.

**Priority levels:** 🔴 high (critical decisions, goals, deadlines) · 🟡 medium (questions, preferences, conditional info) · 🟢 low (ephemeral context, minor details)

```yaml
# 1. Set the provider's summarizer to session-observer
contextManagement:
  enabled: true
  triggerMetric: input_tokens
  thresholdRatio: 0.75
  recentMessageCount: 10
  summarizer: session-observer # enables observational memory
  reflectionThresholdChars: 40000 # observation-log size that triggers session-reflector (default 40000)
  # Rotation bounds the replayed history. Talon derives the observer transcript cap and the
  # observation replay budget from these values: see docs/context-management.md#context-budget

# 2. Add the observer and reflector to the persona's subagents list
personas:
  - name: assistant
    subagents:
      - session-observer # required for observational memory
      - session-reflector # required for observation consolidation
      - memory-groomer
      - memory-retriever
      - file-searcher
```

**Important:** Personas only load sub-agents explicitly listed in their `subagents` config. Without `session-observer` and `session-reflector` in the list, the context-roller won't find them at runtime. You can remove `session-summarizer` from personas using OM since it won't be called.

For multi-step agent providers that expose both cumulative and final-step usage, Talon keeps cumulative usage for accounting and Langfuse, but gates context rotation on the final model step. Codex CLI provides this through its `token_count.last_token_usage` events; this prevents tool-heavy turns from rotating simply because cumulative billed input crossed the threshold.

### Provider Support

Sub-agents can use any supported AI provider. Configure API keys in `talond.yaml`:

```yaml
auth:
  providers:
    anthropic:
      apiKey: ${SUBAGENT_ANTHROPIC_API_KEY}
    openai:
      apiKey: ${OPENAI_API_KEY}
    google:
      apiKey: ${GOOGLE_API_KEY}
    ollama:
      baseURL: http://localhost:11434/v1
      # apiKey: ${OLLAMA_API_KEY}   # required for Ollama Cloud / authenticated endpoints
```

The `ollama` slot is Talon's OpenAI-compatible passthrough — use it for local Ollama, llama.cpp, vLLM, Ollama Cloud, or any OpenAI-compatible endpoint. `apiKey` is forwarded when set (required for authenticated endpoints) and falls back to a dummy value for local endpoints that either ignore auth or accept any token. Environment variable references like `${OLLAMA_API_KEY}` are substituted from the shell environment / `.env` file at config load.

### Persona Configuration

Personas must declare which sub-agents they can invoke and have the `subagent.invoke:*` capability:

```yaml
personas:
  - name: assistant
    model: claude-sonnet-5-5
    subagents:
      - session-summarizer
      - memory-groomer
      - memory-retriever
      - file-searcher
    capabilities:
      allow:
        - subagent.invoke:*
        - memory.access:*
        - fs.read:*
```

The agent also needs to know about its sub-agents in the system prompt. Add a section describing the available sub-agents and their input schemas so the agent knows when and how to use them.

### Testing Sub-Agents

Use `talonctl run-subagent` to test sub-agents without a running daemon:

```bash
# File search (no DB needed)
npx talonctl run-subagent --name file-searcher --input '{"query": "deployment"}'

# Session summarizer (no DB needed)
npx talonctl run-subagent --name session-summarizer --input '{"transcript": "User: hello\nAssistant: hi"}'

# memory-retriever and memory-groomer require a running daemon (they need DB access)
```

### Creating a Custom Sub-Agent

1. Create a directory under `subagents/` (in cwd or dataDir) with a `subagent.yaml` manifest
2. Write an `index.ts` (dev) or `index.js` (production) with an exported `run(ctx, input)` function returning `Result<SubAgentResult, SubAgentError>`
3. Add prompt fragments in `prompts/` (numbered for ordering: `01-system.md`, `02-examples.md`)
4. Declare required capabilities in the manifest — the daemon validates these against the persona at invocation time
5. Optionally add `requiresEnv` to the manifest — the loader skips the sub-agent if any listed env vars are missing (useful for provider-specific API keys)
6. Test with `talonctl run-subagent --name your-agent --input '{}'`

Custom sub-agents override built-in ones if they share the same name (dataDir takes precedence over cwd, which takes precedence over built-in).

---

## Images

You can send Talon pictures and ask about them. Talon stores an **Image** record
for each accepted upload, normalizes it to a bounded JPEG, and answers questions
about it through the **vision** sub-agent, which saves a textual **Finding**.

The important design point: **the main agent never sees pixels.** Pixels go only
to the vision sub-agent. The main agent gets text — Image descriptors (ID,
dimensions, filename, receipt and expiry, state, selected EXIF) and saved
Findings — so image support works identically for text-only personas and keeps
image-token history out of the main session
([ADR-0001](docs/adr/0001-vision-subagent.md)). Pixel bytes, base64 payloads and
download credentials never enter main-agent prompts, stored messages, queue
content, summaries, or logs.

### Enabling it

Running an **Inspection** takes exactly two things: the `vision` assignment on the
persona plus the existing `subagent.invoke` capability. The vision manifest
declares `requiredCapabilities: []`, so an Inspection needs no image capability of
its own. `image.read:thread` is a **separate, independent** grant for model-free
text lookup — recommended, not part of Inspection. **Existing personas do not gain
image ability automatically** when you upgrade; each grant is explicit.

```yaml
personas:
  - name: assistant
    subagents:
      - vision            # 1. assignment: allows Inspections
    capabilities:
      allow:
        - subagent.invoke:*   # 2. the tool call itself
        - image.read:thread   # separate grant: text lookup of Images/Findings
```

- **`vision` in `subagents`** — without it, `subagent_invoke` with `name:
  vision` is denied.
- **`subagent.invoke:*`** — the existing permission for the invoke tool.
- **`image.read:thread`** — exposes `image_lookup`: model-free, text-only
discovery of this thread's Images and Findings. It needs no vision assignment, no
invoke permission, no credential, and never calls a model or downloads anything,
so it is safe to grant where you would not grant vision. Grant it together with
vision so the persona can re-read an existing Finding instead of paying for a
repeat Inspection.

Uploading still works with none of the above — images are ingested, described,
and stored — but the persona cannot ask what they show.

### What is accepted

Supported input formats: **JPEG, static PNG, static WebP** (the non-standard `image/jpg` and `image/pjpeg` labels count as JPEG). Anything animated is
rejected explicitly, including WebP frame information and PNG/APNG
animation-control data, even when the decoder could read a single frame.

| Delivered item                                            | Outcome                          | Uses a slot |
| --------------------------------------------------------- | -------------------------------- | ----------- |
| Photo, ordinary image message, image-MIME document/email   | Evaluated as an Image            | Yes         |
| Unsupported image MIME, including HEIC and SVG             | Rejected / `unsupported_mime`    | Yes         |
| Document or email part with absent or non-image MIME       | Excluded silently                | No          |
| Email CID part embedded in the HTML body, or inline part with no filename | Excluded silently | No |
| Platform sticker, including a static WebP sticker          | Excluded silently                | No          |
| Another size/thumbnail of the same photo                   | Not another Image                | No          |

Ordinary WebP **documents** are eligible; Talon does not guess whether they were
stickers. Telegram album members stay separate messages. A document's filename
never establishes its MIME type.

**Channels:** Telegram photos and image-MIME documents, WhatsApp Business and
Baileys images and documents, and email image attachments. Existing sender, chat,
bot, group and trigger policies are unchanged; an eligible image-only message can
start a run, and captions and text are preserved. Email attachments are parsed
before sender/DMARC authorization, but only authorized parts are normalized.

### Settings

```
images:
  maxInputBytes: 10485760   # 10 MiB per Image
  maxPerMessage: 5          # upload slots per message
  maxPerInspection: 5       # Image IDs per Inspection
  maxEdge: 4096             # longest normalized edge, pixels
  jpegQuality: 85           # 1-100
  maxInputPixels: 100000000 # decoded source pixels (decompression-bomb guard)
  maxNormalizedBytes: 3750000 # normalized JPEG bytes; fits Anthropic's 5 MB base64 limit
  retentionHours: 24        # normalized FILE retention only
```

Changing any `images` setting needs a daemon restart; `talonctl reload` keeps the
running values and logs a warning. Lower `maxNormalizedBytes` if your vision
provider accepts smaller images than Anthropic's 5 MB.

`maxPerMessage` and `maxPerInspection` are independent — raising one does not
raise the other. Declared sizes are never trusted alone: actual bytes are checked
during download and again before staging or conversion.

**Email has a lower practical limit.** Email's unchanged 10 MiB whole-message cap
covers encoding, headers, body and every part combined, so base64 leaves roughly
**7.5 MiB or less** for a single decoded image once other overhead is counted.
Oversized whole emails keep the existing pre-ingestion skipping behaviour. When a
large photo must arrive, send it as its own email, or use Telegram/WhatsApp.

### Normalization

Accepted input is converted to **metadata-free JPEG**: EXIF is read first,
orientation applied, the image scaled to fit inside `maxEdge` preserving aspect
ratio (never cropped, never upscaled), alpha flattened onto white, then encoded
at `jpegQuality`. A source over `maxInputPixels` (width × height, read from the
header before decoding) is Rejected / `size_limit`. If the JPEG comes out larger
than `maxNormalizedBytes`, Talon re-encodes at quality 75, 65 and 55, then shrinks
the longest edge by 25% per step (down to 512 px) until it fits, so every vision
provider can accept it; an image that never fits is Rejected / `size_limit`. Other
decoder input limits stay enabled and a conversion that trips one is
`conversion_failed`.

Normalized files live in the thread workspace and are deleted when they expire:

```
data/threads/<thread_id>/attachments/images/<image_id>.jpg
```

### Retention, and what outlives the file

**Retention is file-only.** After `retentionHours` (default 24) the normalized
JPEG is removed — checked at startup and on a sweep at most every 60 seconds —
and the Image becomes `Unavailable / expired`.

**Not deleted by retention:** Image records, **GPS and other EXIF**, Findings, and
conversation text. These persist until separately deleted. Retention also does not
govern anything your model provider retains.

So a thread's personal data outlives its pictures. In groups admitted by the
existing connector group/trigger settings, extracted metadata is exposed the same
way as any other reply — **there is no separate image or GPS group switch.** GPS
and OCR-derived personal data can therefore appear in group responses and remains
after the file is gone. Only enable image handling in groups where that is
acceptable.

**Expiry is absolute.** Looking at an Image, asking about it, retrying, or
restarting the daemon never extends it. Because queue backlog or backoff can push
a run back, a message's first run may already see its own images as expired.
Re-upload is the only recovery, and it creates a **new Image ID** with a fresh
deadline — Findings stay attached to the old ID.

### Metadata

Dimensions and selected EXIF are exposed automatically: GPS
latitude/longitude/altitude, capture time with its recorded offset, camera
make/model, and original orientation. Missing values stay **unknown** — Talon does
not invent a location or a timezone, and EXIF location is kept distinct from a
model's guess about where something was shot.

Telegram and WhatsApp frequently strip EXIF from *photos*. When metadata matters,
send the **original as a document** or attach it to an **email** — this improves
the odds but cannot guarantee preservation.

### Asking about an image

An **Inspection** is one question about one or more Images, answered in a single
multimodal request:

```json
{
  "name": "vision",
  "input": {
    "imageIds": ["img-0001", "img-0002"],
    "question": "What error message is shown, and what does it say to do next?"
  }
}
```

A successful Inspection returns and **saves** a Finding: `{ findingId, imageIds,
answer, extractedText, uncertainty, model, usage }`. Findings are canonical rows
in SQLite, survive failed runs, context rotation, and file expiry, and are
attributable model output — pass `uncertainty` through rather than treating an
answer as ground truth.

Inspections run only inside a **foreground run** of the thread (a message or a
scheduled task). A background agent cannot Inspect: its call is refused before
any model is billed, because there is no foreground run to attach the Finding to.
It can still read existing Findings with `image_lookup`.

**`image_lookup`** reads that stored state without any model call
(`image.read:thread`):

| Operation       | Fields beyond `operation`                       | Returns                                             |
| --------------- | ----------------------------------------------- | ---------------------------------------------------- |
| `list_images`   | `limit`, `cursor`                               | `{ images, nextCursor }` — current descriptors        |
| `get_image`     | `imageId`                                       | `{ image }` — current state of one Image              |
| `list_findings` | `imageId` (filter), `limit`, `cursor`           | `{ findings, nextCursor }`                            |
| `get_finding`   | `findingId`                                     | `{ finding }` — the exact saved Finding                |

`list_images` deliberately includes Rejected and Unavailable Images — their
metadata and Findings survive the missing file. Images still processing are
omitted. Lists page 20 at a time (`limit` 1–100), newest first, with an opaque
`nextCursor` bound to the operation, filter and thread; reuse it unchanged, and
`null` means exhausted. Unknown, cross-thread, and still-processing IDs all
return the same not-found error.

### What the model sees, and when

- **Live message** — the descriptors for the current message are appended to what
every provider receives, in source order. Stored message and queue text is
  unchanged.
- **Fresh sessions and context rotation** — get the fuller inventory and Finding
  projections. Resumed sessions do **not** get the full inventory repeated on
every text-only turn; they use `image_lookup` for older Images and current state
  ([ADR-0002](docs/adr/0002-image-context-placement.md)).
- **Budgets** — 20 newest non-Processing descriptors (max 1,000 characters each,
  8,000 total) and 10 newest Findings (max 2,000 characters each, 8,000 total),
  shared between live and fresh sections. Omitted items stay reachable through
  `image_lookup`; a persona without that tool gets a neutral notice and is never
told about a tool it cannot use.
- **Descriptors in history are stale snapshots.** A descriptor from an earlier
  turn shows what was true then; its state and expiry may have lapsed.
  `get_image` reports current state.

### Failure reasons

Rejection reasons are a closed list — no connector-specific values:

| Reason                    | Meaning                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `unsupported_mime`        | Eligible image MIME outside the supported formats               |
| `count_limit`             | More eligible attachments than the message's upload slots       |
| `size_limit`              | Bytes, decoded pixels, or the normalized JPEG exceed their limit |
| `animated`                | Animated image, including APNG                                  |
| `download_failed`         | Channel media fetch failed or timed out                         |
| `conversion_failed`       | Input could not be decoded or normalized                        |
| `processing_interrupted`  | Recovery found no usable source before the processing deadline  |
| `processing_failed`       | Operational retries exhausted, or the deadline elapsed          |

Unavailability has exactly two reasons: `expired` and `file_missing`. Both mean
re-upload, and both preserve metadata and existing Findings.

Rejections are permanent for that Image; an Inspection or provider failure never
turns an Available Image into a Rejected one.

### Timing you will notice

- **Head-of-line delay, bounded per connector.** A sequential connector waits for
  each image-bearing message before delivering anything else **on that connector**
  — including messages for other chats. Connectors that download media (Telegram,
  WhatsApp) get a fixed 60-second remote-fetch budget per message **plus** a
  separate 60-second normalization deadline, so up to ~120 seconds. **Email has no
  remote-fetch budget at all**: IMAP delivers the whole message within the 10 MiB
  cap and the attachments are decoded before the connector sees them, so there is
  nothing to download and only the shared 60-second normalization deadline applies
  (on top of ordinary IMAP polling latency). Either way, at most 3 attempts per
  Image.
- **Attempts and deadlines survive restart.** Neither redelivery nor a restart
  resets them, and a crash consumes its started attempt.
- **Per-chat ordering on WhatsApp.** Both WhatsApp connectors hand a chat's
  messages to the pipeline one at a time, so a text sent right after a photo waits
  until the photo has been downloaded and normalized. Other chats are not held
  up. Messages recovered after a restart may still enqueue in completion order.
- **Image settings need a restart.** `talonctl reload` keeps the running
  `images` limits and logs a warning when they changed.

---

## CLI Reference

`talonctl` is the management CLI for the daemon. All commands are available via `npx talonctl <command>`. Most commands accept `--config <path>` to point at a non-default `talond.yaml`.

### Daemon Management

| Command  | Description                                                   |
| -------- | ------------------------------------------------------------- |
| `status` | Show daemon health, active channels, queue depth, token usage |
| `reload` | Hot-reload config without restarting the daemon               |
| `chat`   | Connect to a persona via the terminal channel                 |

**`status`** / **`reload`** options:

| Option             | Description                              | Default     |
| ------------------ | ---------------------------------------- | ----------- |
| `--ipc-dir <path>` | IPC directory (overrides config default) | from config |
| `--timeout <ms>`   | Response timeout in milliseconds         | `5000`      |

**`chat`** options:

| Option             | Description                                            | Default     |
| ------------------ | ------------------------------------------------------ | ----------- |
| `--host <host>`    | Terminal connector host                                | `127.0.0.1` |
| `--port <port>`    | Terminal connector port                                | `7700`      |
| `--token <token>`  | Authentication token (or set `TERMINAL_TOKEN` env var) | required    |
| `--client-id <id>` | Client identity for persistent threads                 | —           |
| `--persona <name>` | Persona to connect to (overrides channel default)      | —           |
| `--tls`            | Use `wss://` (TLS) instead of `ws://`                  | off         |

```bash
npx talonctl status --timeout 5000
npx talonctl reload
npx talonctl chat --token mytoken --persona assistant
```

### Setup and Configuration

| Command       | Description                                                                       |
| ------------- | --------------------------------------------------------------------------------- |
| `setup`       | First-time interactive setup (checks environment, creates dirs, generates config) |
| `add-channel` | Add a channel connector to config                                                 |
| `add-persona` | Scaffold a persona directory and add to config                                    |
| `add-skill`   | Scaffold a skill and attach to a persona                                          |
| `add-mcp`     | Add an MCP server to a skill                                                      |

**`setup`** options:

| Option              | Description               | Default       |
| ------------------- | ------------------------- | ------------- |
| `--config <path>`   | Path to write talond.yaml | `talond.yaml` |
| `--data-dir <path>` | Data directory path       | `data`        |

**`add-channel`** options:

| Option            | Description                                                                                             | Default       |
| ----------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| `--name <name>`   | Unique channel name (required)                                                                          | —             |
| `--type <type>`   | Connector type: telegram, slack, discord, whatsappBaileys, whatsappBusiness, email, terminal (required) | —             |
| `--config <path>` | Path to talond.yaml                                                                                     | `talond.yaml` |

**`add-persona`** options:

| Option                        | Description                                                              | Default       |
| ----------------------------- | ------------------------------------------------------------------------ | ------------- |
| `--name <name>`               | Persona name (required)                                                  | —             |
| `--model <model>`             | Model name                                                               | —             |
| `--provider <provider>`       | Provider name                                                            | —             |
| `--capabilities <caps>`       | Comma-separated capabilities allow list                                  | —             |
| `--require-approval <caps>`   | Set the `requireApproval` capability list (not currently bridge-enforced) | —           |
| `--skills <skills>`           | Comma-separated skill names                                              | —             |
| `--system-prompt-file <path>` | Path to a system prompt markdown file                                    | —             |
| `--description <text>`        | Short description (written to system.md frontmatter)                     | —             |
| `--templates-dir <path>`      | Path to templates directory                                              | `templates`   |
| `--config <path>`             | Path to talond.yaml                                                      | `talond.yaml` |

**`add-skill`** options:

| Option                | Description                               | Default       |
| --------------------- | ----------------------------------------- | ------------- |
| `--name <name>`       | Skill name (required)                     | —             |
| `--persona <persona>` | Persona to attach the skill to (required) | —             |
| `--format <format>`   | Skill format: `yaml` or `skillmd`         | `yaml`        |
| `--config <path>`     | Path to talond.yaml                       | `talond.yaml` |

**`add-mcp`** options:

| Option                | Description                                          | Default  |
| --------------------- | ---------------------------------------------------- | -------- |
| `--skill <name>`      | Skill name (required)                                | —        |
| `--name <name>`       | MCP server name (required)                           | —        |
| `--transport <type>`  | Transport type: `stdio`, `sse`, or `http` (required) | —        |
| `--command <cmd>`     | Command to run (required for stdio)                  | —        |
| `--args <args...>`    | Command arguments (space-separated)                  | —        |
| `--url <url>`         | Server URL (required for sse/http)                   | —        |
| `--headers <pairs>`   | HTTP headers (`KEY=VALUE,...`); use `${ENV_VAR}` for secrets | — |
| `--auth oauth2`       | Enable OAuth for an HTTP/SSE server                  | —        |
| `--client-id-env`     | Environment variable with a pre-registered client id | —       |
| `--client-secret-env` | Environment variable with its client secret          | —        |
| `--authorization-server-issuer` | Pin the pre-registered client's HTTPS OAuth issuer | — |
| `--scopes <scopes...>` | Explicit OAuth scopes to request; none by default | — |
| `--token-endpoint-auth-method` | `none`, `client_secret_post`, or `client_secret_basic` | — |
| `--timeout-ms <ms>`     | Per-MCP-request timeout in milliseconds (integer ≥ 1000, decimal digits only) | Mastra 60 000 ms (omitted) |
| `--tool-output-cap <chars>` | Per-server cap in characters before an MCP tool result enters message history (integer ≥ 0, decimal digits only; `0` disables excerpting for that server) | provider `toolOutputCap` fallback (or 4000) |
| `--env <pairs>`       | Stdio environment (`KEY=VALUE,...`); use `${ENV_VAR}` for secrets | — |
| `--skills-dir <path>` | Skills directory                                     | `skills` |

Both `--timeout-ms` and `--tool-output-cap` must be strict decimal digit
strings representing safe integers (no signs, fractions, whitespace, or
exponents); the CLI rejects invalid values before writing any file.

```bash
npx talonctl setup --config talond.yaml --data-dir data
npx talonctl add-channel --name work-slack --type slack
npx talonctl add-persona --name web-researcher --model claude-sonnet-5-5 --provider claude-code \
  --capabilities "channel.send:slack,fs.read:*" --skills web-search
npx talonctl add-skill --name web-search --persona web-researcher --format skillmd
npx talonctl add-mcp --skill web-search --name tavily \
  --transport stdio --command npx --args @anthropic-ai/mcp-web-search
```

### Channel and Persona Management

| Command             | Description                                                            |
| ------------------- | ---------------------------------------------------------------------- |
| `list-channels`     | List all configured channels                                           |
| `list-personas`     | List all configured personas                                           |
| `list-skills`       | List all configured skills (optionally filter by persona)              |
| `list-capabilities` | List all available capability labels for persona config                |
| `set-capabilities`  | Set capability labels on a persona                                     |
| `bind`              | Bind a persona to a channel (first binding becomes default)            |
| `unbind`            | Remove a persona-channel binding                                       |
| `remove-channel`    | Remove a channel and its bindings                                      |
| `remove-persona`    | Remove a persona, its directory, and bindings                          |
| `env-check`         | Audit Talon config and MCP definitions for missing env vars            |
| `config-show`       | Display resolved config for local inspection; do not paste output      |

`env-check` also accepts `--skills-dir <path>` (default `skills`). It reports
variable names and set/missing status only; it never prints values.

**`list-skills`** options:

| Option             | Description                   | Default       |
| ------------------ | ----------------------------- | ------------- |
| `--persona <name>` | Filter skills by persona name | all           |
| `--config <path>`  | Path to talond.yaml           | `talond.yaml` |

**`set-capabilities`** options:

| Option                        | Description                                                          | Default       |
| ----------------------------- | -------------------------------------------------------------------- | ------------- |
| `--persona <name>`            | Persona name (required)                                              | —             |
| `--allow <labels>`            | Replace allow list (comma-separated)                                 | —             |
| `--add <labels>`              | Add to allow list (comma-separated)                                  | —             |
| `--remove <labels>`           | Remove from allow list (comma-separated)                             | —             |
| `--require-approval <labels>` | Replace `requireApproval` list (not currently bridge-enforced)      | —             |
| `--show`                      | Show current capabilities without modifying                          | —             |
| `--config <path>`             | Path to talond.yaml                                                  | `talond.yaml` |

**`config-show`** options:

| Option            | Description                                | Default       |
| ----------------- | ------------------------------------------ | ------------- |
| `--show-secrets`  | Show secret values instead of masking them | off           |
| `--config <path>` | Path to talond.yaml                        | `talond.yaml` |

```bash
npx talonctl list-channels
npx talonctl list-personas
npx talonctl list-skills --persona assistant
npx talonctl list-capabilities
npx talonctl set-capabilities --persona assistant --add "fs.write:workspace" --show
npx talonctl bind --persona assistant --channel my-telegram
npx talonctl unbind --persona assistant --channel old-slack
npx talonctl remove-channel --name old-slack
npx talonctl remove-persona --name old-bot
npx talonctl env-check
npx talonctl config-show --show-secrets
```

### Thread and Provider Affinity

| Command                   | Description                                                                    |
| ------------------------- | ------------------------------------------------------------------------------ |
| `list-threads`            | List persisted threads for a channel, including external IDs and provider info |
| `reset-provider-affinity` | Reset provider affinity for one channel thread                                 |
| `move-context`            | Move or copy memory and message history from one conversation to another       |

**`list-threads`** options:

| Option             | Description             | Default       |
| ------------------ | ----------------------- | ------------- |
| `--channel <name>` | Channel name (required) | —             |
| `--config <path>`  | Path to talond.yaml     | `talond.yaml` |

**`reset-provider-affinity`** options:

| Option               | Description                                                           | Default       |
| -------------------- | --------------------------------------------------------------------- | ------------- |
| `--channel <name>`   | Channel name (required)                                               | —             |
| `--external-id <id>` | Thread external ID (required). Use `list-threads` to discover values. | —             |
| `--yes`              | Bypass the confirmation prompt                                        | off           |
| `--config <path>`    | Path to talond.yaml                                                   | `talond.yaml` |

Foreground conversations are sticky by default: once a thread has run on one provider, Talon keeps using that provider for subsequent messages on the same thread. This preserves session continuity for resumable providers like Claude Code and Codex CLI. Resumable sessions are restored only for the same provider, model, and configured `reasoningEffort`; changing the configured model or effort starts a fresh provider session so Talon can inject the compressed session-observer/session-summarizer context. `reset-provider-affinity` does not rewrite run history — it stores a reset marker on the thread, which also prevents older persisted sessions from being restored after the reset.

The `external-id` value is connector-specific:

- Telegram: the `chat_id`
- Slack: `<channelId>:<thread_ts>` or just `<channelId>`
- Terminal: the `clientId`
- WhatsApp Business: the sender `wa_id`
- Email: `<address>:<messageId>`

```bash
npx talonctl list-threads --channel my-telegram
npx talonctl reset-provider-affinity --channel my-telegram --external-id 123456789
npx talonctl reset-provider-affinity --channel my-telegram --external-id 123456789 --yes
```

**`move-context`** options:

| Option                | Description                                                                 | Default       |
| --------------------- | --------------------------------------------------------------------------- | ------------- |
| `--channel <name>`    | Channel of the source conversation (required)                               | —             |
| `--from <id>`         | Source thread external ID (required). Use `list-threads` to discover values | —             |
| `--to <id>`           | Target thread external ID (required), e.g. a Telegram topic `<chat>:<topic>` | —             |
| `--to-channel <name>` | Channel of the target conversation, when it differs                         | `--channel`   |
| `--copy`              | Leave the source unchanged instead of emptying it                           | off (move)    |
| `--memory-only`       | Carry memory items and notebook files only, not the message history         | off           |
| `--dry-run`           | Show what would be moved without changing anything                          | off           |
| `--yes`               | Bypass the confirmation prompt                                              | off           |
| `--config <path>`     | Path to talond.yaml                                                         | `talond.yaml` |

`move-context` carries what makes a conversation remember — memory items (facts, notes, summaries, observations), message history, and the notebook files in the thread's `memory/` directory — to another conversation. The usual case is promoting a subject from a main chat into its own Telegram topic:

```bash
# Preview, then move the main chat's context into a topic
npx talonctl move-context --channel my-telegram --from 123456789 --to '-1004452318413:42' --dry-run
npx talonctl move-context --channel my-telegram --from 123456789 --to '-1004452318413:42'

# Keep the main chat as it is and give the topic a copy
npx talonctl move-context --channel my-telegram --from 123456789 --to '-1004452318413:42' --copy
```

- **Move** empties the source: it starts fresh afterwards. **Copy** leaves the source unchanged, and running the same copy twice adds nothing.
- The target is created when the conversation has no history yet. A target that already has history is merged by time; the preview warns about it.
- The daemon can keep running. Both affected conversations get a session reset, so the next message starts a fresh session that reads the migrated context.
- It refuses while either conversation has queued or running work.
- Not carried over: Images and Findings (they belong to the conversation they were sent in, so in move mode a message with images stays in the source), the reply/reaction message ledger, runs, schedules and bindings.

### Provider Management

| Command                | Description                                                        |
| ---------------------- | ------------------------------------------------------------------ |
| `list-providers`       | List all configured providers from agentRunner and backgroundAgent |
| `add-provider`         | Add a provider to agentRunner, backgroundAgent, or both            |
| `set-default-provider` | Switch the default provider for a context                          |
| `test-provider`        | Test a provider by running a version check and minimal prompt      |

**`add-provider`** options:

| Option                       | Description                                                                      | Default              |
| ---------------------------- | -------------------------------------------------------------------------------- | -------------------- |
| `--name <name>`              | Provider name, e.g. `gemini-cli` (required)                                      | —                    |
| `--type <type>`              | Provider implementation type when `--name` is an alias, e.g. `openai-compatible` | —                    |
| `--command <cmd>`            | CLI binary path, e.g. `gemini` (required)                                        | —                    |
| `--context <ctx>`            | Where to add: `agent-runner`, `background`, or `both`                            | `both`               |
| `--context-window <tokens>`  | Context window size in tokens                                                    | `200000`             |
| `--context-enabled <bool>`   | Enable context management (true/false)                                           | —                    |
| `--trigger-metric <metric>`  | Context rotation trigger metric                                                  | —                    |
| `--threshold-ratio <ratio>`  | Context rotation threshold (0-1)                                                 | `0.5`                |
| `--recent-message-count <n>` | Recent messages to preserve in fresh sessions                                    | `10`                 |
| `--summarizer <name>`        | Subagent name for session summarization                                          | `session-summarizer` |
| `--enabled`                  | Enable the provider immediately                                                  | disabled             |
| `--default-model <model>`    | Set `options.defaultModel`                                                       | —                    |
| `--base-url <url>`           | Set `options.baseUrl` for OpenAI-compatible providers                            | —                    |
| `--provider-id <id>`         | Set `options.providerId` for OpenAI-compatible credential lookup                 | —                    |
| `--tool-output-cap <chars>`  | Set `options.toolOutputCap` for OpenAI-compatible providers                      | —                    |
| `--api-mode <mode>`          | Set `options.apiMode` (`chat-completions` or `responses`)                        | —                    |
| `--session-mode <mode>`      | Set `options.sessionMode` (`none` or `previous_response_id`)                     | —                    |
| `--omlx-responses`           | Deprecated alias for `--api-mode responses --session-mode previous_response_id`  | off                  |
| `--config <path>`            | Path to talond.yaml                                                              | `talond.yaml`        |

**`set-default-provider`** options:

| Option            | Description                                        | Default       |
| ----------------- | -------------------------------------------------- | ------------- |
| `--name <name>`   | Provider name to set as default (required)         | —             |
| `--context <ctx>` | Context: `agent-runner` or `background` (required) | —             |
| `--config <path>` | Path to talond.yaml                                | `talond.yaml` |

**`test-provider`** options:

| Option            | Description                             | Default        |
| ----------------- | --------------------------------------- | -------------- |
| `--name <name>`   | Provider name to test (required)        | —              |
| `--context <ctx>` | Context: `agent-runner` or `background` | `agent-runner` |
| `--config <path>` | Path to talond.yaml                     | `talond.yaml`  |

```bash
npx talonctl list-providers
npx talonctl add-provider --name gemini-cli --command gemini \
  --context-window 1000000 --default-model gemini-2.5-pro --enabled
npx talonctl add-provider --name ollama-mac --type openai-compatible --command node \
  --context both --context-window 128000 --default-model qwen3-coder:30b \
  --base-url http://mac.local:11434/v1 --provider-id ollama-mac --enabled
# For stateful oMLX-style /v1/responses endpoints, add:
#   --api-mode responses --session-mode previous_response_id
npx talonctl set-default-provider --name gemini-cli --context agent-runner
npx talonctl test-provider --name gemini-cli
```

For `openai-compatible` (**experimental**), use the canonical provider name `openai-compatible` or add an alias with `type: openai-compatible` when you need multiple endpoints at once. Credentials are looked up under `auth.providers.<options.providerId>.{apiKey,baseURL}` (e.g. `auth.providers.ollama`, `auth.providers.ollama-mac`, `auth.providers.groq`), so the same slot can be reused by the matching sub-agent provider. If no entry matches `providerId`, the provider falls back to `auth.providers.openai-compatible.{apiKey,baseURL}`. The provider streams text deltas, tool calls, and tool results via a Mastra-backed wrapper CLI, so users see incremental responses and tool activity in the connected channel (no "Thinking..." placeholder).

OpenAI-compatible entries may set a flat `options.providerOptions` record for vendor-specific request body knobs. Talon wraps it under `options.providerId` before calling Mastra, so disabling Qwen thinking on an `ollama-mac` alias is `providerOptions.chat_template_kwargs.enable_thinking: false`, not a nested `providerOptions.openai` block.

For endpoints that expose OpenAI-compatible `/v1/responses`, set `agentRunner.providers.<name>.options.apiMode: responses` to use the Responses API instead of the default Mastra chat-completions path. If the endpoint also supports stateful `previous_response_id` chaining, set `options.sessionMode: previous_response_id` (or pass `talonctl add-provider --api-mode responses --session-mode previous_response_id`). In this mode Talon stores the returned response id as the provider session id and resumes later turns with `previous_response_id`, so stateful oMLX-style endpoints can reuse their response-state chain and prefix/KV cache across tool-call steps. Stored response ids are scoped by provider, model, and configured reasoning effort; if you test a different model or effort on the same provider, Talon starts a fresh session and injects the assembled prior-conversation state instead of resuming the old chain. Use `sessionMode: previous_response_id` only for foreground agent-runner endpoints that implement stateful `/v1/responses`; leave it off for background providers, Ollama, vLLM, Groq, Together, and ordinary OpenAI-compatible chat-completions servers. The old `options.omlxResponses: true` and `talonctl add-provider --omlx-responses` forms are still accepted as deprecated aliases for `apiMode: responses` plus `sessionMode: previous_response_id`.

For OpenAI-compatible Responses requests, persona `reasoningEffort` is merged as `reasoning.effort` after provider options, so it wins over `options.providerOptions.reasoning.effort` while preserving other provider-level `reasoning` fields such as `summary`. In chat-completions mode, configuring `reasoningEffort` is rejected with a clear provider error because there is no deterministic cross-server chat-completions request shape for this field.

> **Experimental provider.** `openai-compatible` uses a Mastra-backed wrapper with several workarounds for Mastra/AI-SDK gaps: fetch-level `stream_options` injection for usage reporting, a high `maxSteps` safety net to avoid Mastra's low default tool-call limit, and workspace tool output caps to prevent stalls from large directory listings. These workarounds may break with future Mastra versions. If you encounter issues, pin your `@mastra/core` version and report the problem.

##### Prompt caching with `openai-compatible`

The provider already reads `prompt_tokens_details.cached_tokens` from the upstream response (via Mastra / the AI SDK), maps it onto `cacheReadTokens` in the run's `AgentUsage`, and exposes all four cache metrics — `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_total_input_tokens` — to the context roller and Langfuse observations. That means you can set `contextManagement.triggerMetric: cache_read_input_tokens` the same way as for `claude-code` or `codex-cli`, and prompt-cache hits will show up in the dashboard.

Whether you actually see non-zero cache counts depends entirely on the **upstream server**, not on Talon:

| Endpoint                                                            | Emits cached token counts?                                                                                                                                     |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI (`api.openai.com/v1`)                                        | ✅ yes, automatic                                                                                                                                              |
| DeepSeek (`api.deepseek.com/v1`)                                    | ✅ yes                                                                                                                                                         |
| Zhipu GLM-4.5 / GLM-5 (`open.bigmodel.cn`)                          | ✅ yes (paid tier)                                                                                                                                             |
| vLLM (`--enable-prefix-caching`)                                    | ✅ yes                                                                                                                                                         |
| OpenRouter                                                          | depends on underlying model                                                                                                                                    |
| **Ollama (self-hosted or Cloud)**                                   | ❌ no — KV-cache is internal, not surfaced in the OpenAI-compatible usage object                                                                               |
| Groq / Together / Fireworks                                         | ❌ no                                                                                                                                                          |
| **Stateful Responses API with `sessionMode: previous_response_id`** | ✅ yes when `/v1/responses` usage includes cached token details; even when usage omits them, `previous_response_id` still avoids Talon reinjecting prior turns |

If your upstream does not emit `prompt_tokens_details`, `cache_read_input_tokens` will stay at 0 and `cache_creation_input_tokens` will equal `input_tokens` — that is the expected degradation, not a bug. Use `triggerMetric: input_tokens` for those endpoints.

### MCP Authentication

| Command                     | Description                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `auth-mcp <skill>:<server>` | One-time interactive OAuth flow for an HTTP MCP server. See [HTTP MCP Servers and OAuth](#http-mcp-servers-and-oauth). |

**`auth-mcp`** options:

| Option                | Description                                                                                                  | Default       |
| --------------------- | ------------------------------------------------------------------------------------------------------------ | ------------- |
| `--headless`          | Don't try to open a browser. Print the auth URL + suggested SSH forward command. Use this on remote daemons. | off           |
| `--docker`            | Use the callback published on host loopback by the Docker starter; open the printed URL on the host.         | off           |
| `--port <port>`       | Localhost callback port; custom ports must match the SSH forward or Compose mapping.                        | `8788`        |
| `--config <path>`     | Path to talond.yaml                                                                                          | `talond.yaml` |
| `--skills-dir <path>` | Path to the skills directory                                                                                 | `skills`      |

### Scheduling

| Command           | Description                           |
| ----------------- | ------------------------------------- |
| `add-schedule`    | Create a scheduled task for a persona |
| `list-schedules`  | List all scheduled tasks              |
| `remove-schedule` | Permanently delete a scheduled task   |
| `set-schedule-origin` | Make an existing schedule serve a chat |

**`add-schedule`** options:

| Option                 | Description                                                                                                                                           | Default       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `--persona <name>`     | Persona name (required)                                                                                                                               | —             |
| `--channel <name>`     | Channel to bind the schedule thread to (required)                                                                                                     | —             |
| `--cron <expr>`        | Cron expression, 5-field (required)                                                                                                                   | —             |
| `--label <label>`      | Human-readable label (required)                                                                                                                       | —             |
| `--prompt <prompt>`    | Inline prompt text. Mutually exclusive with `--prompt-file`.                                                                                          | —             |
| `--prompt-file <name>` | Prompt file basename (without `.md`) under `personas/<persona>/prompts/`. Resolved by the scheduler at fire time. Mutually exclusive with `--prompt`. | —             |
| `--script <name>`      | Name of a script of the persona. The schedule runs the approved version and starts no agent. Mutually exclusive with `--prompt` and `--prompt-file`.  | none          |
| `--input <json>`       | Input for the script, as JSON. Only with `--script`.                                                                                                  | none          |
| `--origin <chatId>`    | Chat the schedule serves (Telegram `chat_id`, or `<chat_id>:<topic_id>` for a topic). The schedule then runs on the same dedicated thread as one created from that chat with `schedule_manage`: `channel_send` defaults to the chat, and memory tools reach it with `scope: "conversation"`. Without it, CLI schedules share one `schedule:<persona>:<channel>` thread and have no chat. | —             |
| `--config <path>`      | Path to talond.yaml                                                                                                                                   | `talond.yaml` |

Exactly one of `--prompt`, `--prompt-file` or `--script` must be provided. `--prompt-file` is preferred for reusable, long-form prompts (e.g. `--prompt-file braintoss` resolves to `personas/<persona>/prompts/braintoss.md` at fire time).

**`list-schedules`** options:

| Option             | Description            | Default       |
| ------------------ | ---------------------- | ------------- |
| `--persona <name>` | Filter by persona name | all           |
| `--config <path>`  | Path to talond.yaml    | `talond.yaml` |

**`set-schedule-origin`** takes a positional `<schedule-id>` and a required `--origin <chatId>` (plus `--config`). It moves that one schedule onto the dedicated thread for its persona, channel and that chat, the thread `--origin` would have given it. Only the schedule moves: its memory items stay on the previous thread (it may be shared with other CLI schedules), and the command reports how many stay behind and warns when no conversation with that chat ID exists yet. Running it again is a no-op.

**`remove-schedule`** takes a positional `<schedule-id>` argument:

| Option            | Description         | Default       |
| ----------------- | ------------------- | ------------- |
| `--config <path>` | Path to talond.yaml | `talond.yaml` |

```bash
# Inline prompt
npx talonctl add-schedule --persona assistant --channel my-telegram \
  --cron "0 8 * * 1-5" --label "Morning briefing" --prompt "Give me a morning briefing"

# Reusable prompt file (resolves to personas/assistant/prompts/braintoss.md)
npx talonctl add-schedule --persona assistant --channel my-telegram \
  --cron "*/15 6-23 * * *" --label "Braintoss inbox" --prompt-file braintoss

npx talonctl list-schedules --persona assistant
npx talonctl remove-schedule abc123
```

**`script`** shows the stored scripts. These commands read the database and need no running daemon.

| Command | Description |
| ------- | ----------- |
| `script list [--persona <name>]` | Each script with its newest version, the approved version and the last run |
| `script show <persona> <name> [--version <n>] [--code]` | The versions with state and hash. With `--code`, the files of one version |
| `script diff <persona> <name> [--from <n>] [--to <n>]` | The added and removed files and the diff of each file, fixtures included |
| `script runs <persona> <name> [--limit <n>]` | The last runs: trigger, mode, result, error code and start time. Default 20 |

```bash
npx talonctl script list --persona assistant
npx talonctl script show assistant mail-intake --code
npx talonctl add-schedule --persona assistant --channel my-telegram \
  --cron "*/30 * * * *" --label "Mail intake" --script mail-intake --input '{"quiet":true}'
```

### Sub-Agent Testing

| Command        | Description                                      |
| -------------- | ------------------------------------------------ |
| `run-subagent` | Invoke a sub-agent directly (no daemon required) |

**`run-subagent`** options:

| Option                   | Description                                               | Default       |
| ------------------------ | --------------------------------------------------------- | ------------- |
| `--name <name>`          | Sub-agent name (required)                                 | —             |
| `--input <json>`         | JSON input for the sub-agent (required)                   | —             |
| `--config <path>`        | Path to talond.yaml                                       | `talond.yaml` |
| `--subagents-dir <path>` | Sub-agents directory (overrides default 3-source loading) | —             |

```bash
npx talonctl run-subagent --name session-summarizer \
  --input '{"transcript": "User: Hi\nAssistant: Hello!"}'
npx talonctl run-subagent --name memory-retriever \
  --input '{"query": "deployment steps"}'
npx talonctl run-subagent --name my-agent --input '{}' --subagents-dir ./subagents
```

### Database and Operations

| Command       | Description                                                    |
| ------------- | -------------------------------------------------------------- |
| `migrate`     | Apply pending database migrations                              |
| `backup`      | Backup database, config, personas, and skills                  |
| `doctor`      | Run diagnostic checks on environment, config, and dependencies |
| `queue-purge` | Purge queue items by status                                    |

**`backup`** options:

| Option            | Description             | Default        |
| ----------------- | ----------------------- | -------------- |
| `--config <path>` | Path to talond.yaml     | `talond.yaml`  |
| `--output <path>` | Backup output directory | auto-generated |

**`queue-purge`** options:

| Option              | Description                                                                                      | Default                  |
| ------------------- | ------------------------------------------------------------------------------------------------ | ------------------------ |
| `--ipc-dir <path>`  | IPC directory (overrides config default)                                                         | from config              |
| `--timeout <ms>`    | Response timeout in milliseconds                                                                 | `5000`                   |
| `--statuses <list>` | Comma-separated statuses to purge (pending, failed, completed, dead_letter, claimed, processing) | pending,failed,completed |
| `--all`             | Purge all statuses including in-flight items                                                     | off                      |

```bash
npx talonctl migrate --config talond.yaml
npx talonctl backup --output /backups/talon-$(date +%Y%m%d)
npx talonctl doctor --config talond.yaml
npx talonctl queue-purge
npx talonctl queue-purge --statuses dead_letter,failed
npx talonctl queue-purge --all
```

### Runs

| Command               | Description                                                                         |
| --------------------- | ----------------------------------------------------------------------------------- |
| `run list`            | List the agent runs that are in flight right now                                    |
| `run cancel <target>` | Stop a run by run ID, or the foreground run of a thread by thread ID (like `/stop`) |

Both talk to the running daemon over IPC; there is no database fallback, because only the daemon can abort a run. A stopped run is recorded as `cancelled` and its queue item is not retried. Cancelling an A2A run by run ID cancels its A2A task (the delegating persona is woken, like `talonctl a2a cancel`). The command exits 1 when nothing was stopped.

| Option             | Description                    | Default           |
| ------------------ | ------------------------------ | ----------------- |
| `--ipc-dir <path>` | Daemon IPC directory           | `data/ipc/daemon` |
| `--timeout <ms>`   | How long to wait for the daemon | `5000`            |

```bash
npx talonctl run list
npx talonctl run cancel 5f0c2a8e-2b1d-4a8e-9a55-0f4f3c1d2e77
```

### WhatsApp Authentication

| Command         | Description                                                   |
| --------------- | ------------------------------------------------------------- |
| `whatsapp-auth` | Authenticate a WhatsApp Baileys channel by scanning a QR code |

**`whatsapp-auth`** options:

| Option                | Description                         | Default          |
| --------------------- | ----------------------------------- | ---------------- |
| `--auth-dir <path>`   | Directory to store auth credentials | `./baileys-auth` |
| `--timeout <seconds>` | Seconds to wait for QR scan         | `120`            |

```bash
npx talonctl whatsapp-auth --auth-dir ./baileys-auth
npx talonctl whatsapp-auth --auth-dir ./baileys-auth --timeout 180
```

### A2A (Agent-to-Agent)

| Command                       | Description                                         |
| ----------------------------- | --------------------------------------------------- |
| `a2a list`                    | List A2A tasks with optional filters                |
| `a2a send <target> <message>` | Submit a manual A2A task to a persona (for testing) |
| `a2a cancel <taskId>`         | Cancel an A2A task (aborts an in-flight run when talond is running) |

**`a2a list`** options:

| Option               | Description                                                            | Default       |
| -------------------- | ---------------------------------------------------------------------- | ------------- |
| `--status <state>`   | Filter by task state (submitted, working, completed, failed, canceled) | all           |
| `--target <persona>` | Filter by target persona name                                          | all           |
| `--limit <n>`        | Maximum number of tasks to show                                        | `20`          |
| `--config <path>`    | Path to talond.yaml                                                    | `talond.yaml` |

**`a2a send`** options:

| Option               | Description         | Default       |
| -------------------- | ------------------- | ------------- |
| `--source <persona>` | Source persona name | `cli`         |
| `--config <path>`    | Path to talond.yaml | `talond.yaml` |

**`a2a cancel`** options:

| Option            | Description                                                             | Default            |
| ----------------- | ----------------------------------------------------------------------- | ------------------ |
| `--reason <text>` | Reason recorded on the canceled task                                    | `canceled via talonctl` |
| `--ipc-dir <path>`| Daemon IPC directory                                                    | `data/ipc/daemon`  |
| `--timeout <ms>`  | How long to wait for the daemon before falling back to the database     | `5000`             |
| `--config <path>` | Path to talond.yaml (used for the database fallback)                    | `talond.yaml`      |

```bash
npx talonctl a2a list
npx talonctl a2a list --status working --target software-engineer
npx talonctl a2a send software-engineer "Review the latest PR"
npx talonctl a2a send software-engineer "Run tests" --source james
npx talonctl a2a cancel 2b004602-b6ac-4dec-bd7b-f88e0565a16a --reason "superseded"
```

### Doctor Checks

`talonctl doctor` runs 7 structured checks:

1. **OS compatibility** — Verifies Linux or macOS
2. **Node.js version** — Checks for Node 24+
3. **Docker availability** — Verifies Docker is installed and running
4. **Directory structure** — Ensures data directories exist
5. **Config file** — Validates `talond.yaml` syntax and schema
6. **Database migrations** — Checks for pending migrations
7. **Config validation** — Deep validation of personas, channels, and references

---

## Deployment

Talon supports three deployment modes.

### 1. Native Daemon (systemd)

The recommended mode for Linux servers. The daemon runs as a systemd service with automatic restart on failure.

```bash
# Install the service (detects user, directory, and node path)
sudo ./deploy/install-service.sh

# Or with explicit options
sudo ./deploy/install-service.sh --user talon --dir /home/talon/talon

# Start the daemon
sudo systemctl start talond

# Check status and follow logs
sudo systemctl status talond
journalctl -u talond -f

# The daemon will auto-start on boot and restart on crash
```

The install script generates a systemd unit from `deploy/talond.service` with your paths substituted. It reads environment variables from `.env` in the project root via `EnvironmentFile`.

If Codex subscription sub-agents are enabled, add `--codex-runner` to the
install command. It installs a root-owned systemd dependency that launches the
contained runner through Docker Compose before `talond`; the daemon itself is
never given Docker-socket access. Complete the runner's one-time dedicated
Codex login when the installer prints the command, then start `talond` as
normal. See [Codex runner deployment](#codex-runner-deployment).

The service includes security hardening: `NoNewPrivileges`, `PrivateTmp`, `ProtectKernelTunables`, `SystemCallFilter=@system-service`, `RestrictAddressFamilies`, and more.

### 2. Containerized Daemon (Docker)

The zero-build path — a published multi-arch image plus a starter bundle
of config templates, a `talonctl` wrapper, and guided setup skills.

```bash
curl -fsSL https://github.com/ivo-toby/talon/releases/latest/download/talon-starter.tar.gz | tar xz
cd talon-starter
./install.sh
cp .env.example .env                              # fill in secrets
cp config/talond.example.yaml config/talond.yaml  # edit for your setup
docker compose up -d
```

The image is published at `ghcr.io/ivo-toby/talond` (`:latest` and
per-release tags, linux/amd64 + linux/arm64). The bundle bind-mounts
`config/`, `personas/`, `data/`, and `userdata/` so you edit everything
from the host. The image includes GitHub CLI (`gh`); set optional `GH_TOKEN`
in `.env` for authenticated GitHub operations. The token is available to
processes launched by `talond`, so scope it to the repositories and permissions
needed. See [`starter/README.md`](starter/README.md) for the full walkthrough,
[`starter/docs/providers.md`](starter/docs/providers.md) for provider configuration, and
[`starter/docs/troubleshooting.md`](starter/docs/troubleshooting.md) when
something misbehaves.

To build the image yourself instead of pulling the published one:

```bash
docker build -f deploy/Dockerfile -t talond .
```

### 3. Wake-Only Mode (Timer)

For low-traffic deployments. A systemd timer wakes the daemon periodically to process the queue, then exits.

```bash
sudo cp deploy/talond-wake.service /etc/systemd/system/
sudo cp deploy/talond.timer /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable talond.timer
sudo systemctl start talond.timer
```

Default: wakes every 5 minutes. Adjust `OnUnitActiveSec` in `talond.timer`.

### Deployment Files

| File                                                       | Purpose                                           |
| ---------------------------------------------------------- | ------------------------------------------------- |
| [`deploy/talond.service`](deploy/talond.service)           | systemd service unit template                     |
| [`deploy/install-service.sh`](deploy/install-service.sh)   | Install script (generates unit, enables service)  |
| [`deploy/talon-codex-runner.service`](deploy/talon-codex-runner.service) | Contained Codex runner systemd dependency |
| [`deploy/docker-compose.native-runner.yaml`](deploy/docker-compose.native-runner.yaml) | Loopback-only native daemon runner overlay |
| [`deploy/Dockerfile`](deploy/Dockerfile)                   | Multi-stage talond container image (node:24-slim) |
| [`deploy/Dockerfile.sandbox`](deploy/Dockerfile.sandbox)   | Agent sandbox image with SDK runtime              |
| [`deploy/docker-compose.yaml`](deploy/docker-compose.yaml) | Example Compose setup                             |
| [`deploy/talond.timer`](deploy/talond.timer)               | systemd timer (wake-only mode)                    |
| [`deploy/talond-wake.service`](deploy/talond-wake.service) | systemd oneshot for timer-triggered wake          |

---

## Security Model

Talon applies capability-based access control to its host tools and records
side effects in its audit log. That limits what Talon exposes through its MCP
bridge; it does not sandbox a provider runtime or make an external model or
MCP server safe by itself. Docker container isolation for agent sandboxing is
planned as an additional layer.

### Browser voice

Browser voice is disabled by default. When enabled, Talon binds the configured
`voice.host` HTTP listener (`127.0.0.1` by default) and a reverse proxy can
publish it over HTTPS. The browser exchanges an operator-configured token for
an expiring cookie session; the login page has an unchecked `Keep me signed in
for one year` option. The default omitted/unchecked request uses a fixed
15-minute grant; selecting the option sends `rememberMe: true` for a fixed
365-day grant. The browser stores no bearer credential in Web Storage. The
server stores only hashed session/CSRF verification values and keeps grants
across a normal restart; logout, credential/owner rotation, and configuration
reload revoke the affected authority. `voice.persona` then selects an existing
normal persona, its backend provider/model, ordinary tools, skills, and
configured MCP servers. The selected backend provider must be enabled, and its
normal provider, OAuth, and native-tool restrictions still apply.

Use environment references for both the browser token and live provider key:

```yaml
auth:
  providers:
    voice:
      apiKey: ${TALON_VOICE_ACCESS_TOKEN}
    openai:
      apiKey: ${OPENAI_API_KEY}

voice:
  enabled: true
  host: 127.0.0.1
  port: 8787
  publicHost: voice.example.com
  accessTokenRef: voice
  liveApiKeyRef: openai
  # provider: openai-compatible  # deprecated compatibility field; persona provider is authoritative
  persona: assistant
  # usdPerMinute: 0.00  # placeholder only; replace with a current provider rate; omitted means unavailable
  allowedOrigins:
    - https://voice.example.com
```

The old `voice.allowedToolNames` and `voice.allowedMcpServerNames` fields are
deprecated compatibility fields and are ignored. Voice inherits the selected
persona's normal capability and skill/MCP policy. A capability in
`requireApproval` remains unavailable to voice because there is no interactive
approval channel; grant only tools that can run without approval.
The selected persona policy remains authoritative for voice descendants:
approval-gated capability families are removed before child registration and
enforced again at the shared host-tools bridge if denial metadata is omitted.

When `voice.enabled` is true, `browser-voice` is reserved for Talon's internal
voice channel. Startup rejects a conflicting ordinary channel configuration and
does not overwrite an existing non-voice `browser-voice` database row.

The default loopback bind is suitable when the proxy shares the daemon's
network namespace. If the proxy is remote, set `voice.host` to a reachable
interface or `0.0.0.0` and restrict network access; `allowedOrigins`,
authentication, and CSRF checks still apply. The reverse proxy must preserve
the public `Host` and `Origin` and send `X-Forwarded-Proto: https`. Voice uses
one durable owner/persona thread across calls. Prompt history is bounded by
`DEFAULT_VOICE_HISTORY_ROWS` and `DEFAULT_VOICE_HISTORY_CHARACTERS`; durable
voice rows have no automatic TTL cleanup, and old calls or messages from other
channels are not imported. Talon stores bounded prompt fragments, output,
usage, and lifecycle state in local SQLite, not raw audio. Textless running
progress is retained as lifecycle state without creating an empty delivery;
terminal empty results remain delivery failures. Cloud provider
retention is controlled by the provider account. Completed backend results remain
durable after authority expiry or hangup, while expired authority suppresses
speech until claimed work reaches terminal cleanup. See the [browser voice guide](docs/guides/voice.mdx)
and [voice config reference](docs/reference/config-schema.mdx) for limits,
cost status, and validation boundaries.

The daemon selects the browser transport and live engine from trusted
configuration and denies required capabilities that are unsupported or
unknown before creating a provider session. Browser readiness still requires
the real RTC connection and the engine's readiness event; a server-side
connected status alone does not mark the call ready. The production browser
path remains WebRTC.

The delegation offset is a capture boundary, not an utterance cutoff. Only
event-identified native input/output transcript deltas with valid explicit
`start_ms` and `end_ms` can carry atomic chunk timing across that boundary;
missing or legacy timing remains fail-closed at capture.

Browser login retention and the live-call lifetime remain separate controls;
the [browser voice guide](docs/guides/voice.mdx) and
[voice configuration reference](docs/reference/config-schema.mdx)
describe both.

On page load, the browser first checks the cookie with the read-only
`GET /voice/auth/session` endpoint and only then attempts to read the optional
retained-call pointer. A valid cookie reaches the ready screen even when the
pointer is missing or stale; a retained-call 404 clears only that pointer.
Transient auth or retained-call failures keep recoverable pointers and show a
retry message instead of claiming that the login expired. Restore opens only
read-only status/history streams: it never requests microphone access, creates
a peer or paid audio session, connects a provider, enqueues backend work, or
replays old work automatically. Cookie retention still depends on the browser
cookie context; a separate Safari home-screen context or cleared browser data
may require a fresh login. Background/lock-screen audio and physical iPhone
retention are not promised by this setup.

The browser also sends bounded connection and playback proxies to
`POST /voice/sessions/:id/telemetry`. The route uses the current origin,
cookie login, CSRF token, and exact original session grant revision; output IDs
are accepted only when they belong to that session. Browser-local
`performance.now()` durations, RTC states, audio `play()` promise outcomes,
visibility, and interruptions remain separate from semantic `/playback` state.
A resolved promise is only a playback proxy, and a generic stream cannot mark a
specific output as played. Requests are content-free, limited to 16 samples per
batch and 256 per call, capped at 16 KiB and six batches per minute per exact
grant/call, use one in-flight request with a two-second abort, and discard
pending samples during cleanup. Telemetry failures do not change call controls,
cleanup, retries, provider actions, or backend execution.

When a live delegation arrives, the first notice remains provisional until a
1,000 ms quiet interval has passed after the latest meaningful captured USER
signature or safety classification change. A fixed 5,000 ms collection
deadline starts when that notice is received and never extends. An initial safe
snapshot still waits for quiet; an unsafe snapshot remains pending at quiet
expiry so a valid late transcript can settle before the absolute deadline. At
absolute expiry, a safe but unsettled snapshot is invalidated and follows the
clarification path. These timers are local policy, not a completeness proof,
and do not depend on an undocumented response-completion event.

Later notices require a fresh user turn and never reuse an earlier utterance.
Late assistant progress, completion timing, and notification speech do not
rewrite an admitted request; user corrections, ambiguous timing, truncation,
and provider replay conflicts remain unsafe. If the provider's missing
transcript arrives after first publication or expiry, it is treated as a late
change and fails closed. Optional diagnostics contain only local opaque
correlation IDs, fixed event/reason values, bounded durations, counts, and an
observation-scope marker; close summaries also report fixed availability,
opened, finalized, close-requested, and observation-duration fields. They
exclude transcript, prompt, provider ID, payload, error, hash, and credential
data. A zero observed-delegation count only describes the observed window and
does not prove that no provider event happened before observation began. The
provider offset is not treated as proof that a user turn was complete. Offline
checks cover transcript ordering, not provider-specific live audio timing or
causal attribution.

### Provider-native tools

Besides Talon's host tools, each provider runtime brings its own shell and
filesystem tools: Claude Code's Bash/Read/Write/Glob/Grep, Gemini CLI's core
tools, Codex CLI's shell, and the openai-compatible wrapper's Mastra workspace
tools (`list_files`, `read_file`, `grep`, `execute_command`). They run on the
host as the daemon's Unix user. The thread workspace is their *starting*
directory, not a boundary, so they can reach other threads' workspaces, the
SQLite database, channel auth state and `.env`.

They are **off by default**. A persona only gets them with an explicit
`nativeTools: true`, which you should reserve for personas that need a host
shell and that only you or other trusted people talk to:

```yaml
personas:
  - name: coder          # trusted: gets Bash/Read/Write on this host
    provider: claude-code
    nativeTools: true
  - name: public-bot     # default: no host shell or file access
    provider: ollama
```

> **Upgrading (breaking change):** before this release native tools were on
> by default. After upgrading, every persona without `nativeTools: true` loses
> Bash/Read/Write and the Mastra/Gemini workspace tools. Add
> `nativeTools: true` to each persona that needs a host shell, and to every
> persona that uses `codex-cli` (as `provider` or `backgroundProvider`):
> codex cannot switch its tools off, so the daemon now refuses to start
> without it. The same applies when `backgroundAgent.defaultProvider` is
> codex-cli and a persona with `subagent.background` would fall back to it:
> give that persona a non-codex `backgroundProvider`, or `nativeTools: true`.
> `talonctl doctor` and the `persona loaded` log line show which personas
> have native tools on.

With native tools off (the default), they are disabled for every run of
the persona, both foreground and background. A background agent spawned by
the persona inherits the restriction even if it uses a `profile` that allows
native tools. The same holds for delegation: a persona that receives a task
through `persona_send` (directly or further down a delegation chain) runs it
without native tools when any persona that delegated it has `nativeTools:
false`, and so do background agents that run spawns. Unreadable delegation
records fail closed. Provider web search/fetch, Talon host tools allowed by
`capabilities`, and configured MCP servers remain available, so a
locked-down persona can still be given exactly one folder through a
filesystem MCP server.

`codex-cli` cannot disable its built-in tools, so a persona without
`nativeTools: true` is rejected at config load when codex-cli would run it:

| Where codex-cli comes from | Fix named in the error |
|---|---|
| The persona's `provider` (or `agentRunner.defaultProvider`) | Add `nativeTools: true`, or use another provider |
| The persona's `backgroundProvider` | Add `nativeTools: true`, or use another provider |
| The implicit background fallback, for personas with `subagent.background`: their own `provider` if it is enabled under `backgroundAgent.providers`, otherwise `backgroundAgent.defaultProvider` if enabled, else the first enabled background provider | Set a non-codex `backgroundProvider`, or add `nativeTools: true` |

The error says whether native tools are off because the value is unset (the
default) or because the persona sets `nativeTools: false`. Two cases can only
fail at run time, with a message that also points at `nativeTools: true`: an
agent that names codex-cli explicitly in `background_agent`, and a codex-cli
persona that receives a task delegated by a persona without native tools.

**openai-compatible environment.** The openai-compatible wrapper and its
workspace shell are started with an allowlisted environment instead of the
daemon's full environment. They receive `PATH`, `HOME`, user, locale, `TERM`
and temp-dir variables; the wrapper additionally gets proxy and TLS-trust
variables, which are not forwarded to the shell. Provider API keys are
delivered through config and are not exposed as environment variables. If the
workspace shell needs more (for example `GH_TOKEN` for `gh`), list the names
under the provider's `options.envPassthrough`. Every listed value is readable
by the model. This only applies to environment variables: with native tools
enabled, secrets on disk or in other processes remain reachable, so keep
`nativeTools: true` away from personas that untrusted users can reach.
Running Talon itself in Docker protects the host, not Talon: a native shell
inside the Talon container can still read its database, `.env`, channel
tokens and config.

### Host-Tools MCP Bridge

Agents interact with the host through a small set of MCP tools exposed over a Unix socket. The daemon mediates all side effects — agents cannot access channels, databases, or the network directly.

| Tool                  | Purpose                                                                  |
| --------------------- | ------------------------------------------------------------------------ |
| `schedule_manage`     | CRUD + list scheduled tasks (supports `promptFile` for reusable prompts) |
| `channel_send`        | Send messages to channel connectors (supports `externalChatId` for explicit targeting and `replyTo` for a native reply to a message ID; CLI-created schedules must pass `externalChatId` or use `channel_list` / `channel_broadcast`) |
| `channel_list`        | List channels bound to the persona + their chat external_ids (discovery for `channel_send`) |
| `channel_broadcast`   | Fan out a message to every chat the persona is bound to; skips channel-default bindings (no `thread_id`) with a warning |
| `channel_react`       | Place or remove an emoji reaction on a message in the current conversation (Telegram, WhatsApp); defaults to the message being answered |
| `persona_send`        | Submit a delegated A2A task to another persona                           |
| `persona_task_status` | Fetch the status or result of a delegated A2A task                       |
| `persona_task_cancel` | Cancel a delegated A2A task you submitted (queued or running)            |
| `persona_list`        | List personas available for delegation                                   |
| `memory_access`       | Read/write per-thread memory                                             |
| `net_http`            | Fetch external URLs                                                      |
| `db_query`            | Read-only database queries                                               |
| `subagent_invoke`     | Invoke a sub-agent by name                                               |
| `background_agent`    | Launch and manage long-running background workers                        |
| `execution_env`       | Create, exec, upload, download, checkpoint, and restore Sprite VMs       |

### Capability System

```mermaid
flowchart TB
    subgraph "Provider Runtime (host process)"
        Agent["Agent calls MCP tool"]
    end

    subgraph "talond (policy enforcement)"
        PR[Policy Engine]
        CR[Capability Resolver]
        EX[Execute Tool]
        AU[Audit Log]
    end

    Agent --> PR
    PR --> CR
    CR -->|not configured| R[Reject + log]
    CR -->|configured| EX
    EX --> AU
    R --> AU
```

Every MCP tool call goes through:

1. **Policy Engine** — Validates the tool exists and maps to a capability label
2. **Capability Resolver** — Checks the persona's configured capability labels
3. **Audit Log** — Records the decision and result regardless of outcome

### Database Query Isolation

Agents can query the database via the `db.query` tool, but are constrained by five independent security layers:

| Layer                     | Mechanism                                                                   | What it prevents                                              |
| ------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1. Regex pre-check        | Rejects non-SELECT statements and forbidden keywords (INSERT, DROP, etc.)   | Write operations via SQL                                      |
| 2. Table whitelist        | Only 4 approved tables (`memory_items`, `schedules`, `messages`, `threads`) | Access to sensitive tables (personas, audit_log, queue_items) |
| 3. Thread/persona scoping | Auto-injects `WHERE thread_id = ? AND persona_id = ?` clauses (a schedule run: its own thread and its same-persona origin chat) | Cross-tenant data leakage between personas or threads         |
| 4. Row limit              | Hard cap at 1,000 rows per query                                            | Resource exhaustion via large result sets                     |
| 5. Read-only connection   | Separate SQLite connection opened with `{ readonly: true }`                 | Any write operation, even if all other layers are bypassed    |

Complex SQL patterns (UNION, subqueries, CTEs, INTERSECT, EXCEPT) are rejected to prevent whitelist bypass via query composition. User-supplied WHERE conditions are wrapped in parentheses to prevent OR-based scoping escapes.

### Secrets Management

- Credentials use `${ENV_VAR}` references in `talond.yaml` and MCP `headers` / `env` fields — never hardcoded
- Environment variables loaded from `.env` file at startup
- Keep secret-bearing fields environment-backed; `config-show` is not a
  universal redaction boundary, so do not paste its output
- `talonctl env-check` audits config and MCP references without printing values

### `requireApproval` configuration

The schema supports a `requireApproval` capability list:

```yaml
capabilities:
  allow:
    - channel.send:telegram
    - memory.access
  requireApproval:
    - db.query:own
```

It is not an approval control today. The host-tool filter exposes tools listed
in `requireApproval` in the same way as tools listed in `allow`; bridge-level
approval enforcement is future work. Use the `allow` list to grant only the
capabilities you are prepared to expose, and keep high-risk integrations out
of a persona until their policy is implemented and verified.

---

## Durable Queue

The message queue is the backbone of Talon's resilience. Every inbound message is persisted to SQLite before processing begins.

```mermaid
stateDiagram-v2
    [*] --> Pending: enqueue
    Pending --> Claimed: dequeue
    Claimed --> Processing: handler starts
    Processing --> Completed: success
    Processing --> Pending: transient error<br/>(retry with backoff)
    Processing --> DeadLetter: max attempts<br/>exceeded
    DeadLetter --> [*]: manual review
    Completed --> [*]
```

- **Crash recovery**: On restart, in-flight items (status `claimed` or `processing`) are reset to `pending`
- **FIFO per thread**: Messages within a thread are processed in order, no interleaving
- **Cross-thread parallelism**: Different threads process concurrently up to `max_concurrent_containers`
- **Exponential backoff**: Failed items retry with configurable base delay (1s), max delay (60s), and jitter
- **Dead-letter queue**: After max attempts (default 3), items move to dead-letter for manual review

---

## Memory System

Each conversation thread gets a persistent workspace:

```
data/threads/<thread_id>/
  memory/          # human-editable notes (CLAUDE.md, etc.)
  attachments/     # ingested inbound files
    images/        # normalized JPEGs (deleted at retention; records survive)
  artifacts/       # agent output files
  ipc/
    input/         # host -> container messages
    output/        # container -> host messages
    errors/        # failed IPC messages
```

### Memory Layers

| Layer             | Storage                | Purpose                                         |
| ----------------- | ---------------------- | ----------------------------------------------- |
| Transcript        | `messages` table       | Canonical message log, never rewritten          |
| Working memory    | In-prompt context      | Recent message window included in agent prompts |
| Thread notebook   | Filesystem (`memory/`) | Human-editable per-thread notes                 |
| Structured memory | `memory_items` table   | Extracted facts and summaries                   |

Memory writes are gated by persona capabilities. Thread notebooks persist across container restarts.

---

## Scheduling

Schedules are managed by agents at runtime via the `schedule_manage` MCP tool — agents can create, update, delete, and list their own scheduled tasks. Scheduled tasks flow through the same queue and routing system as regular messages.

```yaml
# Config only sets the tick interval — schedules are agent-managed
scheduler:
  tickIntervalMs: 5000
```

Agents create schedules like:

```
"Schedule a daily briefing at 8am: cron 0 8 * * *"
"Check system health every 30 minutes"
```

| Schedule Type | Example     | Behavior                     |
| ------------- | ----------- | ---------------------------- |
| Cron          | `0 9 * * *` | Fires at 09:00 daily         |
| Interval      | `30m`       | Recurring at fixed intervals |
| One-shot      | (future)    | Single execution at set time |

Scheduled tasks are enqueued through the standard queue pipeline, subject to the same retry and dead-letter policies as regular messages. Cron expressions evaluate in system local time.

### Dedicated Execution Threads

Schedules created by the agent via `schedule_manage` are stored against a dedicated execution thread keyed by `(persona, channel, origin chat)` — not the live chat thread. This keeps scheduled runs from polluting the live conversation's session state.

Scheduled executions are intentionally short-context, one-shot runs. They do not use thread provider affinity, do not restore or persist provider session IDs, do not inject prior schedule-thread transcript through the context assembler, do not run context rotation / observational-memory compression, and do not persist skipped final assistant wrap-up text as outbound messages. A scheduled task only reaches the user when the agent explicitly calls `channel_send`; successful `channel_send` deliveries are persisted as outbound messages on the live recipient thread so follow-up replies include the scheduled message in conversation context.

The dedicated thread records the origin chat's `external_id` in metadata (`kind: "schedule"`, `originExternalId: "<chat id>"`). Outbound delivery (`channel_send`, typing indicators) reads that field and routes messages back to the originating chat, so users still receive scheduled notifications on the channel they set the schedule up from.

**Memory of the origin chat.** A scheduled run keeps its own state on its schedule thread: `memory_access` and the memory sub-agents work there by default, so heartbeat bookkeeping, dedup lists and last-run markers stay with the schedule. To work on the chat the schedule was created in — grooming its notes, a weekly review — a call passes `scope: "conversation"` to `memory_access`, or to `subagent_invoke` for `memory-groomer` and `memory-retriever`. That reaches the chat only when it is routed to the same persona (a thread-scoped binding decides; otherwise the channel default); otherwise the call fails with an explanation. `db_query` always reads both the schedule thread and that chat. The chat is resolved by the daemon for each run and is never taken from the agent. A schedule created from the CLI has no chat unless it was created with `--origin` or given one with `talonctl set-schedule-origin`. Run provenance (vision Findings, runs) and the prompt's isolation described above are unchanged.

Scheduled tasks created from the CLI (`talonctl add-schedule`) have no `originExternalId` in their schedule-thread metadata, so `channel_send` cannot infer a recipient chat — the tool errors and points at the discovery/broadcast tools. Use `channel_list` to discover available chats, then `channel_send` with an explicit `externalChatId`, or use `channel_broadcast` to fan out to every chat the persona is bound to. Broadcasts skip channel-default bindings (those with `thread_id IS NULL`) with a warning in the `{ delivered, skipped, failed }` result summary.

**Startup schedule migration.** On every boot the daemon heals schedules that predate dedicated schedule threads: a schedule still stored on a live chat thread is moved onto the dedicated thread for that chat, and an old dedicated thread missing its metadata gets it back. A thread whose external ID starts with `schedule:` is never treated as a chat, so a CLI schedule without an origin stays on its shared `schedule:<persona>:<channel>` thread untouched. An earlier version did treat those as chats and left threads whose `originExternalId` is itself a `schedule:…` ID (external ID `schedule:<persona>:<channel>:schedule:<persona>:<channel>`); such a schedule delivers nowhere and has no origin chat. The daemon does not guess the chat: it leaves the schedule, its thread and their memory items as they are and logs one `schedule-migration` warning per boot listing the affected `scheduleIds`. Fix each with `talonctl set-schedule-origin <id> --origin <chatId>` (`/chatid` in the chat shows the ID); the warning stops once no schedule points at such a thread.

List / update / cancel / delete remain persona-scoped rather than thread-scoped, so schedules created from the live chat are still fully visible and editable from the live chat thread.

### Task Prompt Files

Schedules can reference reusable prompt files stored in a persona's `prompts/` directory instead of embedding prompt text inline. This keeps long or complex prompts version-controlled and editable without touching the schedule itself.

```
personas/
  assistant/
    system.md
    personality/
      01-tone.md
    prompts/               # task prompt files
      morning-briefing.md
      weekly-review.md
```

When creating a schedule, use `promptFile` (the filename without `.md`) instead of `prompt`:

```
"Create a schedule at 8am weekdays using the morning-briefing prompt file"
```

The tool call uses `promptFile` in place of `prompt` — they are mutually exclusive:

```json
{
  "action": "create",
  "cronExpr": "0 8 * * 1-5",
  "label": "Morning briefing",
  "promptFile": "morning-briefing"
}
```

Prompt files are read on demand when the schedule fires, so edits to the file take effect on the next execution without restarting the daemon. The `talonctl add-persona` command scaffolds an empty `prompts/` directory alongside the `personality/` folder.

---

## Scripts

A script is a small TypeScript program that a model writes one time. Talon then runs it on a schedule with no model in the loop. A script calls tools directly, so a run costs no model tokens between the calls. The feature is off by default and experimental. Read Host safety before you turn it on.

An agent writes the script with the `script_manage` tool and starts an approved script with the `script_run` tool. You approve each version in the chat before it can run.

### How a script becomes active

1. Talon stores the script as a version with a SHA-256 hash of its files. A version has at least four files (up to 20): `spec.md`, `script.ts`, `manifest.json` and `tests.json`.
2. Talon runs the unit cases of `tests.json`. No tool runs in this step. Each tool call gets a fixed answer from the test case, and Talon compares the result on the host.
3. Talon runs the script one time as a dry run on real data. Read tools run. Write tools do not run: Talon records each write and skips it.
4. Talon sends a message to the chat. The message starts with the specification of the script, and then lists the write tools of the manifest, the use of the model, the channels, the tools that the script read, each write that the script wanted to do, and a one-time code. If the scheduled input is not the same as the dry-run input, the message says so. The message shows the recipient of each channel send in full. In the other writes, the short values come first at each level. Talon changes each run of blank, control and format characters in a text value to one space, and then cuts the value at 120 characters. If Talon cannot show the message in full, Talon sends no message and the version stays `tested`. This happens in these cases: not every write fits, a recipient is longer than 80 characters, holds a space or a control character, or is not text, a write line is longer than 600 characters, a write tool or channel name is longer than 60 characters, or the manifest lists more than 50 write tools or channels.
5. You answer `/approve <code>` or `/reject <code>` in the same chat. The message pipeline handles this answer before a thread or an agent sees it, so a model cannot approve a script.
6. A schedule that names the script runs the approved version.

### The specification and `/code`

Every version has a `spec.md` file in plain language. It has five headings: What, Where, When, Not and Steps. Dutch headings (Wat, Waar, Wanneer, Wat niet and Stappen) also work. Talon refuses a version without it. It also refuses a `spec.md` that has text before the first heading.

Before it writes code, the agent asks you what the script should do, one question at a time. It shows the specification in the chat and waits for your yes.

The approval message starts with `Agent's description:` and the specification. For a version with a baseline, it shows only the lines that changed. The message names the baseline, for example `Changes since v2 (approved):` and `Unchanged since v2 (approved): What, Where`. The baseline is the last approved version, else the newest earlier version whose files load, else none. A version made in another chat is never the baseline. Without a baseline, the full specification shows. Talon's facts follow: the writes, the model use, the channels and the planned dry-run writes. Talon writes these facts, not the agent. A long message is split into numbered parts that fit the channel.

In the chat, `/code` shows the diff of the version against its baseline, without fixtures. Talon answers every message that starts with `/code` itself. It never reaches the agent. The first message names the script, the version, its state and the baseline, for example `Script mail-intake v3 (awaiting-approval), compared with v2 (approved).` or `Script mail-intake v3 (awaiting-approval), full files.` `/code <name>` picks a script that was made in this chat. If exactly one version of that script awaits approval in the chat, it shows that version. Otherwise it shows the newest version. `/code <name> full` sends every file in full, fixtures included, with no diff. Without a baseline, `/code` sends the full files without fixtures. A bare `/code` works only when the chat has exactly one open approval. Otherwise it asks for a name. `/code` works only in the chat where the script was made. It sends at most 12 messages.

On the host, `talonctl script diff <persona> <name> [--from <n>] [--to <n>]` prints the added and removed files and the diff of each file. It includes fixtures. `talonctl script show <persona> <name> --code` prints `spec.md` too.

Talon keeps a key in the file `script-approval.key` next to the database file. The database holds only a keyed hash of each code, so a reader of the database cannot find a code. If you move the database, move the key file too. If the key file is lost, open approval codes stop working and you ask for approval again.

The code is valid for `approvalTtlMinutes` and works one time, only in the chat that got the message. In a group chat, each member can approve. After five wrong codes in ten minutes, Talon refuses each code from that chat for ten minutes and does not answer.

The command is not case-sensitive, can carry a bot name (`/approve@my_bot <code>`) and can end with `.` or `!`. In a Telegram group with `requireMention`, these forms reach Talon: `/approve@my_bot <code>` (the bot name is the bot's own), `@my_bot /approve <code>`, and a native reply to a message of the bot with `/approve <code>`. A plain `/approve <code>` in such a group is dropped by the connector, as is a command for another bot. Talon claims these messages before an agent sees them:

- In the chat that got the approval message: each message that holds the code but is not a valid command. This includes a message with an attachment. Talon scans the first 16,000 and the last 16,000 characters of a message. Talon also finds the code when it is part of a longer word, split by `-`, `_`, `.` or one space, written in full-width or other compatibility letters, or hidden with zero-width characters. Talon cancels the code and the version goes back to `tested`. If Talon cannot save the cancel, it answers that the code cannot be used here. The code then stays blocked for a leak scan and a command in another chat.
- In another chat: a well-formed `/approve <code>` or `/reject <code>` with a valid code. Talon cancels the code. Free text in another chat is not checked.
- In the chat that got the approval message: a message that starts with `/approve` or `/reject` but is not a valid command. Talon answers with the correct form.

Each of these messages counts as a wrong attempt. In a chat that the attempt limit holds, Talon claims such a message and does not answer. If Talon cannot read the open approvals at start, Talon does not start.

Before each scheduled run, Talon makes sure that the files on disk still match the approved hash. If a file changed, the run does not start.

### Who can run a script

Two capability labels control scripts. Add them to `capabilities` of the persona.

| Label | Effect |
| ----- | ------ |
| `script.manage:own` | The agent can write, test and send a script for approval with `script_manage` |
| `script.run:*` | The persona can run each of its approved scripts |
| `script.run:<name>` | The persona can run the approved script with that name. Repeat the label for more scripts |

A live run needs a `script.run` label that matches the script. The label can be in `allow` or in `requireApproval`. This applies to a run that the agent starts and to a run that a schedule starts. With no matching label, the script does not run.

A `script.run` label in `requireApproval` adds a question for the agent. It wins over a matching label in `allow`.

- If the agent starts the script with `script_run`, Talon sends a message with the input of the run and a code to the chat. The run starts after you answer `/approve <code>`.
- If the agent attaches the script to a schedule, or changes such a schedule, Talon asks one time in the same way. The message shows the cron expression, the label and the input.
- A scheduled run never asks. The schedule is your decision.

The approval of a version is necessary in each case. No label removes it.

To stop a script, remove its `script.run` label from the persona and reload, or remove its schedule.

### How an agent uses scripts

The `script_manage` tool has these actions.

| Action | Result |
| ------ | ------ |
| `guide` | The authoring guide. The agent reads it before it writes a script |
| `tools` | The tools that a script of this persona can call, each with its class. With `query`, only the tools whose name or description holds every word. With `name`, or `names` (up to 10), the input schemas of those tools in one call |
| `save` | A new version from the given files |
| `test` | The unit cases and the dry run of a version |
| `request_approval` | The approval message in the chat. A second call for the same version sends nothing while the code is valid |
| `list` | The scripts of the persona with the state of the newest version and the last run |
| `show` | The files of one version |
| `search` | The approved scripts whose name or description holds the words of `query`, best first. With no `query`, every approved script |
| `pin` | Lists an approved script with its description in the system prompt |
| `unpin` | Removes a script from the system prompt |

A persona with `script_run` sees its pinned scripts in the system prompt, after the instructions of `script_run`: the name, the input property names and the description of the approved manifest, cut at 200 characters. At most 10 scripts are pinned per persona. The list changes only when a script is pinned, unpinned or approved, so the prompt prefix cache stays valid. The instructions tell the agent to pin a script that it runs often, to unpin it when it is unused, and to `search` when a request may match a routine. `search`, `pin` and `unpin` need `script.manage:own`.

The `script_run` tool starts the approved version of a script by name. The result contains the return value of the script as text, cut at 8,000 characters. If the script is under `requireApproval`, the result is `awaiting-approval` and you decide in the chat. Talon then sends `Script <name> finished.` or a failure message to that chat.

A failed unit case in the result of `test` gives its `reason`. It can also give `error`, the message of the error that the script threw, `failedCalls`, the tool calls that failed with their error code, and `expected` and `actual`, the compared values cut at 1,000 characters. Only a unit case gives these details, because a unit case sees only the stubs of `tests.json`. A dry run gives no error text, because it can hold real data.

In a script, `tools.<server>.<tool>(input)`, `tools["<server>.<tool>"](input)` and `call("<server>.<tool>", input)` do the same. In a unit case, each tool call needs a stub, also a write tool such as `talon.channel_send`.

If a dry run fails, each executed read call in the result of `test` has a `resultShape`: the types and keys of the result, never its values. Example: `{result: string}` for an MCP tool that returns structured content. The agent can fix the script to that shape.

A host tool argument that is `null` counts as not given, if the argument is optional and its schema does not allow `null`. Some providers send `null` for each optional field that they leave out. For `script_run` and `schedule_manage`, an `input` of `null` also counts as no input.

The agent never gets an approval code. A tool result contains no code and no output of a read call of the dry run.

If a user replies natively to an approval message, the agent sees the placeholder `[approval message]` in place of the quote when the quote holds an open code of that chat. The code stays valid.

### Run input

A script can accept an input, for example a boolean that selects a mode. The manifest declares the form of the input in `inputSchema`, a JSON Schema with a limited set of keywords. The schema is part of the approved content, and the approval message of the version has a line `Accepts input:` with the property names.

- The agent passes an input with `script_run`. A schedule keeps an input in its payload.
- Talon compares each input with the schema before the container starts. If the input does not match, the run does not start.
- A script with no `inputSchema` accepts no input from a caller.
- With no input, a run gets `liveInput` of the manifest.
- An input is at most 8,000 characters as JSON text.

### What an approval covers

An approval covers the exact files of the version (the hash) and the manifest (the tools and the channels). The dry run is evidence. It is not a guarantee. A script can act differently in a later run, because the time and the data change. In a dry run, a skipped write returns `{ dryRun: true }` to the script, so a script can see that its write did not run.

Know these limits:

- Each member of the chat that got the message can approve.
- With `externalChatId`, a script can send to each chat of a channel that the manifest allows.
- For a persona with `nativeTools: true`, the approval is not a security boundary: the agent can change the database and mark its own version approved. A changed script file is still refused by the hash check. Scripts work for such a persona and still save tokens, and Talon logs a warning at each start and reload.
- A script with `network: true` can send data that it read to any internet host in a live run. The approval message says `Internet access: yes`; approve such a script only if you trust where its data goes.
- `readOnlyHint` comes from the MCP server. If the hint is wrong, a write tool runs in a dry run. A tool without the hint counts as write and does not run in the dry run, so values that come from it are empty in the approval message. Set `scripts.toolClasses` only if you want such a tool to run in the dry run.
- All personas share one read-only scripts mount. A script can read the script files of another persona.
- The `inputSchema` limits the form of an input, not its meaning. If the schema has a free text field, the agent selects that text.
- A voice session has no approval step. If a persona has a `script.run` label in `requireApproval`, the voice session does not get the `script_run` tool. If the label is only in `allow`, the voice session can start a script.

### Host safety

Talon starts script containers through the Docker socket. Access to a rootful Docker socket is root on the host.

- Run Talon with scripts on a dedicated VM, or use rootless Docker and point `scripts.dockerSocket` at its socket. The socket is at `$XDG_RUNTIME_DIR/docker.sock`, and the config needs a path, so write it as `/run/user/<uid>/docker.sock`.
- Never mount the Docker socket into the talond container of the Docker deployment. Scripts are not supported in the Docker deployment until the broker runs as a separate service.
- A persona with `nativeTools: true` has a host shell and can use the socket. Talon logs a warning at each start and reload when scripts are enabled and such a persona exists. Under rootless Docker the warning says that the shell gets the rights of the user that runs Docker, not root.
- Talon logs a warning at start when the Docker daemon is not rootless.
- Under rootless Docker, the container limits for memory, pids and CPU need cgroup v2, with the `memory`, `pids` and `cpu` controllers delegated to the user that runs Docker. The setup tool `dockerd-rootless-setuptool.sh` also needs the `uidmap` package and the `nf_tables` kernel module. The project tested this setup on Debian 13.

A script container has these limits:

- no capabilities and `no-new-privileges`
- a read-only root filesystem
- no network, unless the manifest sets `network: true` and the run is a live run. A script with `network: true` uses the default Docker bridge. It can reach the host, other containers on that bridge and the LAN, not only internet hosts.
- limits for memory and pids
- a non-root user
- the scripts root mounted read-only
- an image pinned by digest

### What a script can reach

The manifest lists the tools of the script. A tool that is not in the approved manifest is refused.

| Tool name | Class | Notes |
| --------- | ----- | ----- |
| `talon.memory_read`, `talon.memory_list` | read | Memory of the thread that saved the script |
| `talon.memory_write`, `talon.memory_delete` | write | |
| `talon.channel_list` | read | |
| `talon.channel_send` | write | The channel must be in `channels` of the manifest |
| `model.judge` | model | One model request with no tools. Only for a persona on an `openai-compatible` provider |
| `model.decide` | model | Typed judgments from a decision model through [jevais](https://www.npmjs.com/package/jevais). Only when `TYPESAFE_API_KEY` and `TYPESAFE_BASE_URL` are set |
| `<server>.<tool>` | read or write | A tool of an MCP server of the persona |

The memory tools use the memory of the thread that saved the script, in the dry run and in each scheduled run.

#### Decision model

`model.decide` gives a script typed judgments: a yes/no probability, a split of items into yes, no and uncertain, or a ranking on 2 to 10 levels. Talon calls a System One decision model, such as TypeSafe Jev or an [Ollaya](https://ollaya.dev/) server, with the `jevais` library. The daemon makes the request, so the script needs no network and never sees the API key.

The tool exists only when both environment variables are set, for example in `.env`:

```bash
TYPESAFE_API_KEY=<key>
TYPESAFE_BASE_URL=https://api.typesafe.ai   # or the URL of an Ollaya server
TYPESAFE_MODEL=jev-latest                   # optional, default jev-latest
```

If one of the two is missing, `model.decide` is not offered: `script_manage tools` does not list it, and a script that calls it fails with `UNKNOWN_TOOL`. The script SDK exposes it as `decide.ifjev`, `decide.findMeaning`, `decide.partitionMeaning`, `decide.rankMeaning`, `decide.changedMeaning`, `decide.askNoul` and `decide.askScore`. A call takes at most 100 items and 50,000 characters of data. Each request has a 20 second timeout and one retry, and the whole call ends at `scripts.judgeTimeoutMs`. A failure of the decision model is a `TOOL_FAILED` error, never a `false` answer. `model.decide` runs for real in the dry run, and the approval message says `May send data to the decision model: yes`. With the hosted TypeSafe API, the data of the script goes to TypeSafe.

A persona capability check applies to each host tool call, the same as for an agent run. A tool that needs `requireApproval` is refused.

If the server marks an MCP tool with `readOnlyHint`, the tool is a read tool. If `scripts.toolClasses` names a class for the tool, that class applies. Each other MCP tool is a write tool. A write tool runs only in a scheduled run of an approved version. Talon connects only the MCP servers that the manifest names. A server with a dot in its name is not reachable from a script.

### Where a script runs

Script code never runs inside the Talon process. Each run gets a new Docker container with a non-root user, a read-only root file system and no capabilities. The scripts root is mounted read-only. The script talks to Talon over standard input and standard output, and Talon removes the container after the run. The tool calls of one run can carry at most 8 MiB of input. A run that sends more ends with `CALL_LIMIT`. A `model.judge` reply longer than 262,144 characters is refused.

Unit cases and the dry run have no network. A live run has the default Docker bridge network only when the approved manifest sets `network: true` and `scripts.network` is on (the default). Turn `scripts.network` off to keep every run offline. Logging of MCP servers that a run starts is discarded, so it does not reach the daemon log.

Each container has the label `talon.broker=1`. When Talon stops, it revokes the active runs and waits at most 10 seconds for them. When Talon starts, it removes the containers with this label that mount the scripts root, because an earlier process left them behind. If Docker does not answer in 5 seconds, Talon logs a warning and starts without this cleanup. Talon never removes a container without this label.

### Configuration

```yaml
scripts:
  enabled: true
  root: data/scripts
  image: node@sha256:<64 hex>   # a Node.js 22.18+ image that is present locally
  dockerSocket: /var/run/docker.sock   # root on the host if rootful, see Host safety
  runTimeoutMs: 120000
  maxCallsPerRun: 200
  judgeTimeoutMs: 60000
  approvalTtlMinutes: 1440
  toolClasses:
    mailbox.list_metadata: read
```

Talon does not pull the image. Pull it with `docker pull` and copy the digest from `docker image inspect`. The `scripts` section is fixed for the life of the process: a reload keeps the running values and logs a warning. A persona that you add with a reload can run scripts only after a restart.

### Schedules that run a script

A schedule payload with a `script` field runs the approved version of that script and enqueues nothing for an agent:

```json
{ "label": "Mail intake", "script": "mail-intake", "input": { "quiet": true } }
```

The `input` field is optional. The agent makes such a schedule with `schedule_manage` (`action: "create"`, `cronExpr`, `label`, `script` and optional `input`). You make one with `talonctl add-schedule --script <name>`. The persona needs a `script.run` label for the script, or the run does not start.

A payload cannot contain `script` together with `prompt` or `promptFile`. Do not schedule a prompt that tells the agent to call `script_run`: that run uses the model, and a script schedule does not. A cron expression repeats, so start one run now with `script_run` and not with a schedule. One run per script is active at a time: if a run is still active at the next tick, Talon skips that tick. If a run fails after a success, Talon sends one message to the chat of the schedule. Talon does not send a second message until the script succeeds again. After a restart of Talon, one more message can come for the same failure. A run that cannot start counts as a failure too, and the message gives the cause. The causes are: no approved version, files that changed after the approval, no `script.run` label for the script, and a schedule input that does not match the script.

Each run, each executed write and each approval decision gets a row in `audit_log`. The audit rows do not contain tool input.

---

## Execution Environments (Sprites)

Background agents can run their work inside isolated [Sprites.dev](https://sprites.dev) Firecracker VMs instead of on the host filesystem. A sandboxed agent gets a dedicated VM where it can install packages, build code, run tests, and start servers — without touching the host.

### Why sandboxed execution

Running agent work directly on the host has risks: a coding agent could accidentally delete files, install conflicting dependencies, or leave orphaned processes. Sprites VMs give each task a clean, isolated environment that is destroyed when the task completes.

Concrete use cases:

- **Code review with live testing** — the agent clones a PR branch into a Sprite, runs the test suite, and reports results without polluting the host with dependencies or build artifacts
- **Dependency upgrades** — the agent installs updated packages inside a Sprite, runs the full build and test pipeline, and only downloads the updated lockfile if everything passes
- **Multi-variant experiments** — checkpoint a Sprite after initial setup, then restore repeatedly to test different approaches from the same baseline
- **Host-isolated build/test runs** — run builds, tests, and setup in a VM that does not get direct host filesystem access; use additional egress controls if you need network isolation guarantees

### How it works

When a foreground agent spawns a background worker with `sandbox=true`:

1. Talon provisions a Sprite VM via the Sprites.dev API
2. If `workingDirectory` is provided, Talon uploads that directory into the VM
3. The background worker runs with a per-task control directory as its `cwd` (not the host repo)
4. The worker uses the `execution_env` tool to run commands, transfer files, and manage checkpoints inside the VM
5. When the task completes (or fails, times out, or is cancelled), Talon destroys the VM automatically

### Configuration

Enable Sprites in `talond.yaml`:

```yaml
sprites:
  enabled: true
  token: ${SPRITES_TOKEN}
  workingDirectory: /workspace
  createTimeoutMs: 60000
  execTimeoutMs: 1200000 # 20 minutes
  autoDestroyOnCompletion: true
  resourceLimits:
    cpus: 2
    memoryMb: 4096
    diskGb: 20
```

| Option                    | Default                   | Description                                                                       |
| ------------------------- | ------------------------- | --------------------------------------------------------------------------------- |
| `enabled`                 | `false`                   | Enable Sprites integration                                                        |
| `token`                   | —                         | Sprites.dev API token (required when enabled)                                     |
| `apiBaseUrl`              | `https://api.sprites.dev` | API endpoint                                                                      |
| `defaultBaseSnapshot`     | —                         | Reserved for future snapshot-based creation; currently unsupported by the runtime |
| `workingDirectory`        | `/workspace`              | Default working directory inside the VM. Created when the VM starts; if that is not allowed, Talon uses the VM user's home and logs a warning |
| `createTimeoutMs`         | `60000`                   | Timeout for VM creation                                                           |
| `execTimeoutMs`           | `1200000`                 | Default command execution timeout (20 min)                                        |
| `autoDestroyOnCompletion` | `true`                    | Destroy VMs when the owning task finishes                                         |
| `resourceLimits.cpus`     | `2`                       | CPU cores allocated to each VM                                                    |
| `resourceLimits.memoryMb` | `4096`                    | RAM in MB                                                                         |
| `resourceLimits.diskGb`   | `20`                      | Disk in GB                                                                        |

### Persona setup

The persona that spawns sandboxed background agents needs both `subagent.background` and `execution.env` capabilities. You can also set per-persona defaults for sandbox behavior:

```yaml
personas:
  - name: software-engineer
    model: claude-sonnet-5-5
    capabilities:
      allow:
        - subagent.background
        - execution.env
        - channel.send:telegram
    executionEnv:
      sandboxDefault: true # sandbox=true unless overridden
      workingDirectory: /workspace
      resourceLimits:
        cpus: 4
        memoryMb: 8192
```

| Persona option                  | Description                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------- |
| `executionEnv.sandboxDefault`   | When `true`, `background_agent spawn` defaults to sandboxed                       |
| `executionEnv.baseSnapshot`     | Reserved for future snapshot-based creation; currently unsupported by the runtime |
| `executionEnv.workingDirectory` | Override the VM working directory                                                 |
| `executionEnv.resourceLimits`   | Override CPU, memory, and disk limits                                             |

### The `execution_env` tool

Foreground agents and background workers spawned with `sandbox=true` interact with Sprite VMs through the `execution_env` host tool. Available actions:

| Action       | Purpose                                                     | Required args                            |
| ------------ | ----------------------------------------------------------- | ---------------------------------------- |
| `create`     | Provision a new VM (usually handled automatically on spawn) | —                                        |
| `exec`       | Run a command inside the VM                                 | `envId`, `command`                       |
| `upload`     | Copy files from the host into the VM                        | `envId`, `sourcePath`, `destinationPath` |
| `download`   | Copy files from the VM back to the host                     | `envId`, `sourcePath`, `destinationPath` |
| `checkpoint` | Snapshot the current VM state                               | `envId`                                  |
| `restore`    | Roll the VM back to a previous checkpoint                   | `envId`, `checkpointId`                  |
| `destroy`    | Tear down the VM                                            | `envId`                                  |

Host file transfers are restricted to Talon's allowed host roots. For foreground agents, that is the thread workspace. For background agents, that is the requested `workingDirectory`, plus the per-task control directory when sandboxed. Directory uploads require `recursive: true`; downloads are file-only.

### Checkpoint and restore

Checkpoints let agents save and restore VM state. This is useful for iterative workflows where the agent wants to try something, check the result, and roll back if it didn't work:

```
1. Agent sets up the environment (install deps, build)
2. Agent calls checkpoint → gets checkpoint ID
3. Agent runs tests with configuration A
4. Tests fail → agent calls restore with the checkpoint ID
5. Agent tries configuration B from the same clean baseline
```

Restore is in-place: it resets the existing VM to the checkpoint state rather than creating a new VM. The original `envId` stays valid.

### Lifecycle and cleanup

Talon destroys the primary Sprite VM on every terminal path:

- Normal task completion
- Task failure or timeout
- Explicit cancellation
- Daemon shutdown
- Orphan recovery on daemon restart

If `autoDestroyOnCompletion` is `false`, the VM persists after task completion and must be destroyed manually via the `execution_env destroy` action.

---

## MCP Integration

Talon supports the [Model Context Protocol](https://modelcontextprotocol.io)
for connecting external tool servers to personas through skills. Add a server
to a skill that is attached to the persona:

```bash
# Local stdio server
npx talonctl add-mcp --skill web-search --name filesystem \
  --transport stdio --command npx --args -y @modelcontextprotocol/server-filesystem /userdata

# Remote HTTP server with OAuth
npx talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2
npx talonctl auth-mcp work-search:glean
```

For static tokens, use `${ENV_VAR}` in HTTP headers or stdio `--env` values,
and put the real value in `.env`. Do not place credentials literally in the
skill's MCP JSON file. The Docker starter uses
`talonctl auth-mcp <skill>:<server> --docker`; see
[HTTP MCP Servers and OAuth](#http-mcp-servers-and-oauth) for client setup,
refresh, and callback details.

MCP servers are passed through to the provider runtime at execution time. Each
persona receives only the servers supplied by its configured skills.

### Per-server MCP request timeout and tool-output cap

Each MCP server can carry two optional numeric keys in its skill JSON
(`skills/<skill>/mcp/<server>.json`), and `talonctl add-mcp` accepts them as
flags. Both values are Talon runtime metadata: only the Mastra /
OpenAI-compatible provider path (both chat-completions and Responses API
modes) forwards them to the wrapper; native Claude, Gemini, and Codex CLI
runs omit this metadata, so these limits have no effect on those providers.

```bash
npx talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2 \
  --timeout-ms 180000 --tool-output-cap 12000
```

- `timeoutMs` — per-MCP-request timeout in milliseconds (integer ≥ 1000).
  When omitted, Mastra's 60 000 ms default applies. This is Talon runtime
  metadata only — it is never sent to the MCP server as a header or auth
  value. The outer query timeout (`queryTimeoutMinutes`) still wins; the
  per-server timeout only bounds individual `listTools` / `callTool`
  operations.
- `toolOutputCap` — per-server cap, in characters, on a stringified MCP
  tool result before it enters the agent's message history (integer ≥ 0).
  `0` disables excerpting **for that MCP server only**. When omitted, the
  provider-level `toolOutputCap` (see `config/talond.example.yaml`) or the
  4 000-char provider default applies. Precedence: explicit per-server
  value > provider-level fallback > 4 000. Setting the provider-level
  `toolOutputCap` to `0` disables only that fallback — an explicit positive
  per-server cap still applies.

These caps bound MCP model-history injection, not network response bytes or
a full-output memory limit. When any effective MCP cap is positive, MCP tool
results (including those from servers capped at `0`) are stored in a
shared, run-local in-memory store for the current run; the model can
retrieve up to 8 000 content characters at a time (additional framing
apart) via the built-in `fetch_tool_output` tool. If all effective MCP caps
are `0`, no wrapper or recovery is injected and `fetch_tool_output` is
unavailable for MCP results. The built-in workspace file/shell tools and
their behavior are unchanged. Note: if a discovered MCP tool already owns
the reserved `fetch_tool_output` name, Talon does not overwrite it; the
run-local recovery is skipped for that run (delegating to the MCP tool,
with a warning logged).

### Existing Glean installs

The repository's Glean skill definition (`skills/glean/mcp/glean.json`)
carries `timeoutMs: 180000` and `toolOutputCap: 12000` under `config`. That
file is git-ignored and local-only: the Docker image does not package
`skills/` (it bind-mounts `/skills`), and neither starter bundle ships a
Glean skill. Rebuilding the image therefore does **not** update a Glean
JSON a user has already copied into their mounted or local `skills/` tree.

For an existing install, edit the two numeric keys in your actual Glean
skill MCP JSON (wherever it is mounted or copied, e.g.
`skills/glean/mcp/glean.json`): add or replace `"timeoutMs": 180000` and
`"toolOutputCap": 12000` **under `config`**, preserving all existing
`name`, `transport`, `url`, headers, env, and auth fields. Do not replace
the whole file, and do not re-run `add-mcp` on an existing name (duplicate
names are rejected). Example shape (generic URL):

```json
{
  "name": "glean",
  "config": {
    "name": "glean",
    "transport": "http",
    "url": "https://search.example.com/mcp",
    "timeoutMs": 180000,
    "toolOutputCap": 12000
  }
}
```

Because no release artifact or Docker image currently bundles this Glean
definition, any release claiming bundled Glean limit defaults is a release
blocker until packaging delivers the file.

---

## Token Usage Tracking

When using Anthropic API keys, Talon records token usage from Claude runtime results in the `runs` table:

- Input tokens, output tokens, cache read/write tokens per run
- `total_cost_usd` from Claude runtime results

Per-persona budget limits and a `talonctl usage` report command are planned (TASK-047).

---

## Observability with Langfuse

[Langfuse](https://langfuse.com) is an open-source LLM observability platform. When enabled, Talon exports structured traces for every agent run so you can inspect latency, token usage, tool calls, and model inputs/outputs from a single dashboard.

### Why it matters

Running autonomous agents across multiple channels means you lose visibility fast. Langfuse gives you:

- **Trace-level debugging** — See the full chain of events for any message: which persona handled it, what tools were called, what the model saw and produced
- **Cost tracking** — Token counts and cost breakdowns per trace when the provider reports them
- **Latency profiling** — Spot slow tool calls or bloated prompts before they become user-facing problems
- **Environment tagging** — Separate production, staging, and development traces cleanly

### How it works

Talon uses the `@langfuse/otel` span processor to emit OpenTelemetry spans directly to Langfuse. Each agent run creates a trace with nested spans for generations, tool invocations, and retriever calls. When Langfuse is disabled (the default), a noop service replaces it — no Langfuse libraries are initialized and no network calls are made. If initialization fails when enabled, Talon logs a warning and falls back to the noop service rather than crashing, so `enabled: true` does not guarantee traces will be exported.

Voice backend failures keep the user-facing error generic. For troubleshooting,
inspect the failed run’s `error` field: when available it includes only allowlisted
category, code, HTTP status and stage metadata. Provider messages, response bodies,
headers and URLs are excluded. An `unknown` category or elapsed duration alone
does not establish a timeout or root cause.

Browser voice observations are content-free across the AgentRunner, provider tool
events, host-tools bridge, and nested sub-agent spans. Server-owned correlation
identifiers are bounded to 256 characters and allowlisted metadata to 4096
UTF-8 bytes; transcripts, prompts, tool arguments/results, and free-form errors are
not sent to Langfuse. Browser connection and playback observations use a separate
authenticated, CSRF-protected endpoint and remain proxies: browser-local
`performance.now()` values never combine with server clocks, and `audio.play()`
success never claims that a person heard a complete output. Native AI SDK telemetry
is disabled for voice descendants,
and observation setup/update/export failures preserve the real operation result
or error without retrying the work. The server lifecycle facade records bounded
call, provider setup, adapter receipt, publication, queue admission/claim,
backend start, durable result, output offer, provider acknowledgement, and
closure transitions with a monotonic process clock. Receipt and publication are
separate stages; missing or restarted context is unknown, while late and
unassociated timing is excluded from duration denominators without changing a
known observed outcome. The facade is
no-op by default and never waits for export or changes queue, provider, delivery,
or billing behavior. Its fixed bounds are 64 call handles, 256 milestones, 128
delegations, 256 outputs, and 60 seconds of completed-call correlation retention.

### Setup

**1. Get Langfuse credentials**

Sign up at [cloud.langfuse.com](https://cloud.langfuse.com) or deploy a [self-hosted instance](https://langfuse.com/docs/deployment/self-host). Create a project and grab the public and secret keys.

**2. Set environment variables**

```bash
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
```

**3. Add the config block to `talond.yaml`**

```yaml
langfuse:
  enabled: true
  publicKey: ${LANGFUSE_PUBLIC_KEY}
  secretKey: ${LANGFUSE_SECRET_KEY}
  baseUrl: https://cloud.langfuse.com # or your self-hosted URL
  environment: production # tags traces by environment
  # release: v1.2.3                      # optional version tag
  # exportMode: batched                  # batched (default) or immediate
  # flushAt: 20                          # spans buffered before flush
  # flushIntervalSeconds: 5              # max seconds between flushes
```

All fields except `enabled`, `publicKey`, and `secretKey` have sensible defaults. If `enabled` is `false` (or the section is omitted entirely), no Langfuse dependencies are loaded and no network calls are made.

### Configuration reference

| Field                  | Default                      | Description                                           |
| ---------------------- | ---------------------------- | ----------------------------------------------------- |
| `enabled`              | `false`                      | Master switch for Langfuse integration                |
| `publicKey`            | `''`                         | Langfuse project public key (required when enabled)   |
| `secretKey`            | `''`                         | Langfuse project secret key (required when enabled)   |
| `baseUrl`              | `https://cloud.langfuse.com` | Langfuse API endpoint                                 |
| `environment`          | `production`                 | Environment tag attached to all traces                |
| `release`              | —                            | Optional release/version tag                          |
| `exportMode`           | `batched`                    | `batched` buffers spans; `immediate` sends one by one |
| `flushAt`              | `20`                         | Number of spans buffered before a flush               |
| `flushIntervalSeconds` | `5`                          | Maximum seconds between flushes                       |

---

## Development

### Build

```bash
npm install
npm run build          # TypeScript -> dist/
```

### Test

```bash
npm test               # Run all tests
npm run test:watch     # Watch mode
npm run test:coverage  # Coverage report (80% target)
```

The test suite includes:

- **Unit tests** — Every module, repository, connector, and CLI command
- **Integration tests** — IPC round-trips, queue durability, channel registry lifecycle
- **End-to-end tests** — Full message flow from inbound to outbound with real SQLite

### Lint and Format

```bash
npm run lint           # ESLint with TypeScript strict rules
npm run format         # Prettier
```

### Pull Request Validation

Pull requests run the `Verify PR` GitHub Actions workflow on Node.js 24. The
workflow installs dependencies with `npm ci`, then runs `npm run build` and
path-targeted Vitest checks selected from changed files by
`scripts/select-pr-tests.mjs`. It also runs `npm run lint` as an advisory step
until the existing lint baseline is clean enough to make blocking.

The workflow also runs on pushes to `main` and can be started manually from the
Actions tab. Manual runs can choose `test_scope=full` when a broad regression
pass is needed; PRs use `targeted` by default so small documentation, workflow,
or setup changes do not run the full Talon suite.

For daemon, channel, provider, queue, or execution-environment changes, pair the
PR workflow with the local Talon smoke harness documented in `AGENTS.md` or a
Sprite-based full validation run.

### Dev Server

```bash
npm run dev            # tsx watch mode with auto-reload
```

### Troubleshooting: `better-sqlite3` bindings error

If you see an error like:

```
Error: Could not locate the bindings file. Tried:
 → .../node_modules/better-sqlite3/build/Release/better_sqlite3.node
 ...
```

…the native module needs to be rebuilt for your current Node version. This
commonly happens after a Node upgrade or a fresh `npm install` where
`prebuild-install` reports success but does not produce a usable binary.

Rebuild from source:

```bash
npm run rebuild:sqlite
```

This runs `node-gyp rebuild --release` inside `node_modules/better-sqlite3`,
which is more reliable than `npm rebuild better-sqlite3`.

---

## Project Structure

```
talon/
  config/
    talond.yaml.example          # Annotated example configuration
  deploy/
    Dockerfile                   # talond container image
    Dockerfile.sandbox           # Agent sandbox image
    docker-compose.yaml          # Example Compose setup
    docker-compose.native-runner.yaml # Native Codex runner loopback overlay
    talond.service               # systemd service unit
    talon-codex-runner.service   # systemd Codex runner dependency
    talond.timer                 # systemd timer (wake-only)
    talond-wake.service          # Oneshot service for timer wake
  src/
    channels/
      connectors/
        telegram/                # Telegram Bot API connector
        slack/                   # Slack Events API connector
        discord/                 # Discord Gateway + REST connector
        whatsapp-business/       # WhatsApp Cloud API connector
        whatsapp-baileys/        # WhatsApp Web (Baileys) connector
        email/                   # IMAP + SMTP connector
        terminal/                # WebSocket terminal connector
      channel-registry.ts        # Connector lifecycle management
      channel-router.ts          # Thread -> persona routing
      channel-types.ts           # ChannelConnector interface
    cli/
      commands/                  # talonctl subcommands
      index.ts                   # CLI entry point (commander)
    collaboration/
      supervisor.ts              # Multi-agent supervisor
      worker-manager.ts          # Worker sandbox orchestration
    core/
      config/                    # YAML loader + Zod schemas
      database/
        migrations/              # Versioned SQL migrations
        repositories/            # Repository pattern (12 repos)
        connection.ts            # SQLite connection factory
      errors/                    # TalonError hierarchy (16 error types)
      logging/                   # pino logger + audit logger
      types/                     # Result helpers, common types
    daemon/
      daemon.ts                  # TalondDaemon orchestrator
      lifecycle.ts               # PID file, crash recovery
      signal-handler.ts          # SIGTERM/SIGINT handling
      watchdog.ts                # systemd watchdog heartbeat
    ipc/
      ipc-writer.ts              # Atomic file write
      ipc-reader.ts              # Directory poll + validate
      ipc-channel.ts             # Bidirectional IPC channel
      daemon-ipc-server.ts       # talond <-> talonctl IPC
    mcp/
      mcp-proxy.ts               # MCP tool proxy
      mcp-registry.ts            # MCP server registry
    memory/
      memory-manager.ts          # Memory read/write/delete
      thread-workspace.ts        # Per-thread filesystem layout
      context-builder.ts         # Prompt context assembly
    personas/
      persona-loader.ts          # Load + validate personas
      capability-merger.ts       # Persona x skill capability resolution
    pipeline/
      message-normalizer.ts      # Inbound message normalization
      message-pipeline.ts        # Normalize -> dedup -> route -> enqueue
    queue/
      queue-manager.ts           # Queue lifecycle + processing loop
      queue-processor.ts         # Item processing with retry
      retry-strategy.ts          # Exponential backoff with jitter
      dead-letter.ts             # Dead-letter queue management
    sandbox/
      sandbox-manager.ts         # Agent lifecycle management
      agent-runner.ts            # Provider query dispatch
      session-tracker.ts         # Session resume tracking
    scheduler/
      scheduler.ts               # Tick-based schedule processor
      cron-evaluator.ts          # Cron expression evaluation
    skills/
      skill-loader.ts            # Load + validate skills
      skill-resolver.ts          # Skill -> persona resolution
    subagents/
      subagent-types.ts          # Core type definitions
      subagent-schema.ts         # Zod manifest validation
      subagent-loader.ts         # Load sub-agents from directories
      model-resolver.ts          # API-model factory + direct subscription CLI adapters
      subagent-model-chain.ts    # Shared resolution, timeout, and failover logic
      subscription-cli-language-model.ts # Isolated Claude Code AI SDK adapter
      subagent-runner.ts         # Execution engine with timeout
      index.ts                   # Barrel export
      default/                   # Built-in sub-agents
        session-summarizer/      # Transcript compression (legacy)
        session-observer/        # Observational memory — observation generation
        session-reflector/       # Observational memory — observation consolidation
        memory-groomer/          # Memory consolidation
        memory-retriever/        # Memory search + LLM reranking
        file-searcher/           # File search (rg/grep/node cascade)
    tools/
      host-tools/                # Host-side tool handlers
        channel-send.ts          # Send via channel connector
        channel-react.ts         # Emoji reactions on messages
        http-proxy.ts            # Fetch with domain allowlist
        memory-access.ts         # Thread memory CRUD
        schedule-manage.ts       # Schedule CRUD
        db-query.ts              # Read-only DB queries
        subagent-invoke.ts       # Invoke sub-agents
      tool-registry.ts           # Tool manifest registry
      policy-engine.ts           # Capability-based access control
      capability-resolver.ts     # Label resolution
    usage/
      token-tracker.ts           # Token usage recording + aggregation
  tests/
    unit/                        # Unit tests (mirrors src/ structure)
    integration/                 # Integration + e2e tests
```

---

## Data Model

Talon uses SQLite with WAL mode and foreign keys. All persistence goes through the repository pattern for future Postgres portability.

### Tables

| Table          | Purpose                                                         |
| -------------- | --------------------------------------------------------------- |
| `channels`     | Channel connector configurations                                |
| `personas`     | Agent profiles and capabilities                                 |
| `bindings`     | Channel+thread to persona routing                               |
| `threads`      | Conversation thread metadata                                    |
| `messages`     | Normalized inbound/outbound messages                            |
| `queue_items`  | Durable work queue with retry state                             |
| `runs`         | Agent execution records (supports parent/child for multi-agent) |
| `schedules`    | Cron/interval/one-shot job definitions                          |
| `memory_items` | Structured per-thread memory                                    |
| `artifacts`    | Agent output files                                              |
| `audit_log`    | Append-only audit trail                                         |
| `tool_results` | Idempotent tool result cache                                    |

---

## Multi-Agent Collaboration

Talon's data model supports supervisor/worker patterns via `parent_run_id` in the `runs` table. Full multi-agent collaboration (provider runtime subagent/Task tool support) is planned in TASK-054.

---

## Agent-to-Agent Communication (A2A)

Talon uses the task model of [Google's A2A protocol](https://google.github.io/A2A/) for internal persona-to-persona task routing. It is in-process only and not wire-compatible: there is no network endpoint, only `tasks/send` and `tasks/get` exist, and there is no streaming. Any persona can delegate a task to another persona without human involvement, enabling supervisor/worker workflows and specialised delegation chains.

### How it works

Each persona is automatically discoverable as an A2A agent with a card describing its capabilities, skills, and endpoint. When persona A needs to delegate work to persona B, it submits a task via the internal A2A server. The task is persisted to the `a2a_tasks` table, enqueued as a `collaboration` queue item, and processed by the daemon exactly like any other message — but against the target persona's full model configuration.

For agent-facing delegation, Talon exposes four host tools behind the same capability family:

- `persona_send` submits a delegated task
- `persona_task_status` fetches the current status or final result later
- `persona_task_cancel` cancels a task the calling persona delegated (a queued task is dropped, an in-flight run is aborted). It returns `{ task_id, state, canceled }`; `canceled: false` means the task had already finished and `state` is its real final state. A persona can only cancel tasks it submitted itself in its current thread
- `persona_list` lists the target personas the caller may delegate to

All four are granted by the same capability family: `persona.send:*` or a scoped `persona.send:<persona-name>`. No separate capability is needed for status lookups or cancellation.

#### Restricting delegation targets

`persona.send:*` lets a persona delegate to any persona. To limit it, list one `persona.send:<persona-name>` label per allowed target instead:

```yaml
personas:
  - name: coordinator
    capabilities:
      allow:
        - persona.send:researcher
        - persona.send:code-reviewer
```

`coordinator` can now delegate only to `researcher` and `code-reviewer`. `persona_send` rejects any other target before anything is queued, with an error that names the allowed targets, and `persona_list` and the "Available personas:" roster in the system prompt show only those two. The check runs in the daemon from the calling persona's own capabilities, so a delegated persona's `persona_send` is limited by its own labels, not its caller's. `persona_task_status` and `persona_task_cancel` stay available with any `persona.send` label. A wildcard wins over scoped labels, an unscoped `persona.send` behaves like `persona.send:*` (as an unscoped label does for every other tool), labels in `requireApproval` count the same as `allow`, and names are matched exactly (case-sensitive). A scoped name that matches no configured persona is logged as a warning at load and never matches.

```
Persona A (source)
    │
    │  tasks/send  (JSON-RPC)
    ▼
A2A Server  ──►  a2a_tasks (submitted)
    │
    ▼
Collaboration Queue
    │
    ▼
AgentRunner  ──►  Persona B (target)
    │
    ▼
a2a_tasks (completed / failed)
```

### Task lifecycle states

| State            | Meaning                                       |
| ---------------- | --------------------------------------------- |
| `submitted`      | Task accepted, waiting for a free slot on the target persona |
| `working`        | Admitted; AgentRunner is processing                           |
| `input-required` | Reserved; never set by the current implementation            |
| `completed`      | Target persona finished and returned a result                |
| `failed`         | Final failure, with an error code                            |
| `canceled`       | Canceled (await timeout with `cancel_on_timeout`, or TTL)    |

Lifecycle guarantees:

- **Terminal states are final.** `completed`, `failed` and `canceled` are never overwritten, and a queue item whose task is terminal is skipped instead of run.
- **Busy personas queue, they do not reject.** At most `maxConcurrentPerTarget` tasks run per target persona; further tasks stay `submitted` and are admitted in submission order. A submit is rejected only when the backlog for that persona reaches `maxQueuedPerTarget`, or when it would create a delegation cycle (the target is already running an ancestor of this task and would wait on itself).
- **`failed` means final.** With `maxAttempts > 1` a task stays `working` across queue retries and is only marked `failed` on the last attempt.
- **Delegated runs are isolated.** The target persona receives only the delegated `message` plus its own system prompt, skills and tools. It gets no summary, recent messages, images or Findings from the source thread, so put everything it needs in `message`.
- **Waiting does not hold a queue slot.** A run blocked in `persona_send` (`await_reply`) or `persona_task_status` (`wait_ms`) releases its `queue.concurrencyLimit` slot until it resumes, so delegated children can always be dispatched.
- **Stale tasks are reaped.** At startup and every 60 seconds, tasks whose queue item is gone, completed or dead-lettered are marked `failed` (`ORPHANED`), and tasks older than `taskTtlMinutes` are canceled.
- **Hot reload** rebuilds the agent cards, so a persona added by `talonctl reload` is routable immediately. Changes to the `a2a:` limits themselves need a restart.
- **Finished tasks wake the delegator.** See [Completion notification](#completion-notification).

### Persona discovery

Delegating personas find targets through the `description:` key in the target's `system.md` frontmatter. It appears in two places: an "Available personas:" roster appended to the persona-delegation instructions in the system prompt of every persona allowed `persona_send` (one line per other loaded persona, sorted by name, descriptions cut to 200 characters, at most 30 entries, rebuilt on hot reload), and the `persona_list` tool (name, description, skills). Without a `description:`, both fall back to the first line of the prompt body; a persona with neither shows a reminder to add one in the roster. Write it so a caller can tell when to delegate to this persona:

```markdown
---
description: "Code reviewer: security and performance review of diffs and PRs; returns findings ranked by severity"
---
```

### Agent-facing flow

The normal synchronous pattern is:

1. Call `persona_send` with `await_reply: true`
2. If the delegated task finishes quickly, the caller receives the final result directly
3. If the sync wait expires, the caller receives a structured timeout response with the `task_id`
4. The caller can then use `persona_task_status` to poll or wait for the final result without querying the raw database

`persona_send` waits up to 5 minutes by default when `await_reply: true`. You can override that with `timeout_ms` (max 30 minutes). After a `timeout` result the delegated task keeps running; set `cancel_on_timeout: true` to cancel it instead (a pending task is dropped, an in-flight run is aborted). `persona_task_status` supports an optional `wait_ms` parameter for polling until the task reaches a terminal state. To stop a delegation you no longer need, call `persona_task_cancel` with its `task_id`.

#### Completion notification

A task sent without `await_reply` does not need polling. When it reaches `completed`, `failed` or `canceled` (including tasks the reaper fails as orphaned or cancels at the TTL), Talon delivers one message into the conversation that delegated it and wakes the delegating persona once. Its reply reaches the human through the conversation's normal channel, so agents never handle chat IDs.

- `persona_send` takes `notify: "wake" | "none"`. The default is `wake` without `await_reply` and `none` with it (the caller is already blocked on the result). If an awaited call times out without `cancel_on_timeout`, the task switches to `wake` so the late result still arrives. `talonctl a2a send` tasks never notify.
- Finished tasks of one conversation are batched: the message goes out when the oldest finished task is `a2a.notifyBatchWindowSeconds` old (default 20, a fixed window, not sliding), so tasks finishing together cause one message and one run.
- The message lists, per task, the ID, target persona, state and a result or error excerpt (800 characters per task, 4,000 per message), then tells the persona to call `persona_task_status` for the full result. It is not human input.
- Delivery is durable and exactly-once: the message is enqueued and the tasks are marked notified in one database transaction, and owed notifications are derived from task state, so a restart loses none.
- A task the delegating persona cancels itself (`persona_task_cancel`, `cancel_on_timeout`) does not wake it; a cancel by an operator (`talonctl a2a cancel`) does.
- Only a foreground run can use `notify: "wake"`. A delegated persona or background agent that delegates onward cannot (its run is not a foreground run in the source thread): its tasks are `none`, the result says so in `notify_hint`, and it must `await_reply` or poll `persona_task_status`. The same applies to a conversation with no chat (a CLI-created schedule). `persona_send` always returns the effective `notify`. `notify: "wake"` together with `await_reply` is rejected.
- One message covers at most 20 tasks; the rest follow in the next one. Result text is shown on a single line (line breaks become ` ⏎ `), since it is untrusted model output. A restart during an awaited wait cannot be recovered: use `persona_task_status`.
- For a voice conversation the message carries only task IDs and states, no excerpt.
- A persona that delegates to itself or in a cycle can still create wake loops; `a2a.maxHops` bounds each delegation chain, not the wake loop.

Timeouts to keep aligned: the wait includes time the task spends queued behind other tasks for the same persona, and it counts toward the calling persona's own `queryTimeoutMinutes` (default 10). For delegations that can take longer than 5 minutes, raise `timeout_ms` and the orchestrating persona's `queryTimeoutMinutes` together, or send without `await_reply`: you are woken when it finishes and can fetch the result with `persona_task_status`.

Examples:

```json
{
  "target_persona": "work-context-manager",
  "message": "Fetch the latest Jira and Confluence updates",
  "await_reply": true,
  "timeout_ms": 300000
}
```

```json
{
  "task_id": "2b004602-b6ac-4dec-bd7b-f88e0565a16a",
  "wait_ms": 300000
}
```

### CLI commands

**List tasks:**

```bash
# List the 20 most recent A2A tasks
talonctl a2a list

# Filter by state and target persona
talonctl a2a list --status working --target software-engineer

# Show more results
talonctl a2a list --limit 50
```

**Send a task manually (for testing):**

```bash
# Submit a task to a persona and receive the task ID
talonctl a2a send software-engineer "Review the latest PR and summarise findings"

# Specify a source persona name (defaults to "cli")
talonctl a2a send software-engineer "Run the test suite" --source james
```

`a2a send` inserts a task directly into the database and enqueues it for processing. If the daemon is running, the task will be picked up immediately. If not, it will be processed on next daemon start.

**Cancel a task:**

```bash
# Cancel by full task ID (as printed by `a2a send` and shown in persona_send results)
talonctl a2a cancel 2b004602-b6ac-4dec-bd7b-f88e0565a16a

# Record why
talonctl a2a cancel 2b004602-b6ac-4dec-bd7b-f88e0565a16a --reason "superseded"
```

`a2a cancel` asks the running daemon (IPC command `a2a-cancel`) so an in-flight run is aborted; if the daemon does not answer within `--timeout`, it cancels directly in the database (a queued task is dropped; no run can be in flight without a daemon). It prints `canceled`, `already <state>` for a finished task (exit 0), or `task not found` (exit 1). The full task ID is required: `a2a list` shows only the first 8 characters, so read the full ID from the database or the `persona_send` result.

### Configuration

A2A runtime limits live under the top-level `a2a:` block in `talond.yaml`. All
keys are optional and fall back to the built-in defaults shown below:

```yaml
a2a:
  maxHops: 4 # max delegation chain depth (1..32)
  maxConcurrentPerTarget: 1 # tasks that may run at once per target persona (1..100)
  maxQueuedPerTarget: 10 # tasks that may wait per target persona (0..1000)
  maxAttempts: 1 # queue attempts before dead-letter (1..20)
  taskTtlMinutes: 60 # non-terminal tasks older than this are canceled (1..1440)
  notifyBatchWindowSeconds: 20 # batch window for completion notifications (0..600)
```

- **`maxHops`** — a task is rejected when its incoming `hopCount >= maxHops`.
  Raise this if your supervisor/worker chains genuinely need more depth.
- **`maxConcurrentPerTarget`** — how many tasks may run at once for one target
  persona. Tasks beyond the cap wait in submission order. Raise this to allow
  parallel fan-out to the same persona.
- **`maxQueuedPerTarget`** — how many tasks may wait for one target persona.
  Submissions beyond it are rejected with a "Max queued" error.
- **`maxAttempts`** — attempt budget for the `collaboration` queue items that
  carry A2A tasks. The default of 1 means a failed run is not re-run blindly:
  the calling agent sees `failed` and decides whether to resend. Raising it
  re-runs the whole delegated task, including its side effects.
- **`taskTtlMinutes`** — upper bound on how long a task may stay non-terminal
  before the reaper cancels it.
- **`notifyBatchWindowSeconds`** — how long finished tasks of one conversation
  are collected before the delegating persona is woken (see
  [Completion notification](#completion-notification)). Fixed window from the
  oldest finished task; `0` delivers on the next 5 s tick. Needs a restart.

### Milestone 1 scope

The current implementation covers:

- Internal-only task routing (no external HTTP exposure)
- Single-hop and multi-hop delegation (configurable via `a2a.maxHops`, default 4)
- Per-target concurrency with a bounded FIFO backlog (`a2a.maxConcurrentPerTarget`,
  default 1; `a2a.maxQueuedPerTarget`, default 10)
- Configurable queue attempt budget (`a2a.maxAttempts`, default 1)
- Cancellation, stale-task reaping and a task TTL (`a2a.taskTtlMinutes`, default 60)
- Batched completion notifications that wake the delegating persona (`a2a.notifyBatchWindowSeconds`, default 20)
- Full task lifecycle tracking in `a2a_tasks` table
- Agent card discovery per persona
- CLI commands for listing and submitting tasks

### Coming in Milestone 2

- External A2A endpoint exposure (authenticated HTTP, for cross-instance routing)
- Per-task capability grants (fine-grained source/target permissions)
- A2A task monitoring dashboard
- Streaming task updates via SSE

---

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Write tests first — the project maintains 80%+ coverage
4. Run the full test suite (`npm test`)
5. Run the type checker (`npx tsc --noEmit`)
6. Run the linter (`npm run lint`)
7. Submit a pull request

### Code Conventions

- **Files**: kebab-case (`sandbox-manager.ts`)
- **Functions**: camelCase (`loadConfig()`)
- **Types/Classes**: PascalCase (`TalondDaemon`)
- **Constants**: UPPER_SNAKE_CASE (`MAX_BACKOFF_MS`)
- **Error handling**: `neverthrow` Result types for expected errors, exceptions for truly unrecoverable failures
- **Logging**: `pino` structured JSON with correlation fields (`run_id`, `thread_id`, `persona`)
- **Imports**: ESM with `.js` extensions, `type` imports where possible
- **Testing**: Vitest, aim for 80%+ coverage, mock external services only

---

## License

[MIT](LICENSE)
