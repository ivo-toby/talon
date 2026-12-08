# Configuration

Talon uses a single YAML configuration file. A fully annotated example ships at [`config/talond.example.yaml`](../../config/talond.example.yaml).

## Minimal Configuration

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
      botToken: ${TELEGRAM_BOT_TOKEN}
      allowedChatIds:
        - "123456789"  # your Telegram user ID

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
    openai-compatible:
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

## Configuration Sections

| Section                | Purpose                                                                       |
| ---------------------- | ----------------------------------------------------------------------------- |
| `storage`              | Database backend and SQLite path                                              |
| `queue`                | Retry/backoff/concurrency controls for durable queue processing               |
| `agentRunner`          | Foreground provider config, including provider-scoped context management      |
| `backgroundAgent`      | Enable and tune long-running background provider workers                      |
| `personas`             | Persona profiles: model, system prompt, skills, capabilities                  |
| `channels`             | Channel connector entries with `type`, `name`, and connector `config` payload |
| `bindings`             | Channel-to-persona routing with default persona per channel                   |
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
| `scripts`              | Model-written scripts in a Docker container: image, limits, approval lifetime. See [Scripts](scripts.md#scripts) |
| `sandbox` / `ipc`      | Sandbox runtime limits and IPC socket/polling settings                        |
| `logLevel` / `dataDir` | Runtime logging level and data root                                           |

`agentRunner.defaultProvider` and `backgroundAgent.defaultProvider` follow one rule when they are not set: an enabled OpenAI-compatible provider (by name or `type`), else an enabled `claude-code`, else the first enabled provider. An explicit value is kept as it is.

Every field, type and default is listed in the [config reference](config-reference.md). Connector fields are in [Channels](channels.md), and group topics are in [Telegram topic workspaces](telegram-topics.md).

For the context-management strategies and migration details, see [docs/context-management.md](../context-management.md).

## Environment Variable Substitution

Credential fields support `${ENV_VAR}` syntax so you never hardcode secrets. The CLI loads `.env` before it parses the config, and `talonctl env-check` lists placeholders whose variables are still missing:

```yaml
channels:
  - name: my-telegram
    type: telegram
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
```
