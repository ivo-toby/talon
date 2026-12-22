# Config reference

This page tracks the actual schema in `src/core/config/config-schema.ts`.
Every top-level section is optional. When omitted, Talon applies schema defaults.

## Root fields

```yaml
logLevel: info
dataDir: data
```

| Field | Type | Default | Description |
|---|---|---|---|
| `logLevel` | `trace \| debug \| info \| warn \| error \| fatal` | `info` | Pino log level |
| `dataDir` | string | `data` | Root runtime data directory |

---

## `storage`

```yaml
storage:
  type: sqlite
  path: data/talond.sqlite
```

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | `sqlite` | `sqlite` | Database backend |
| `path` | string | `data/talond.sqlite` | SQLite file path |

---

## `sandbox`

```yaml
sandbox:
  runtime: docker
  image: talon-sandbox:latest
  maxConcurrent: 3
  networkDefault: off
  idleTimeoutMs: 1800000
  hardTimeoutMs: 3600000
  resourceLimits:
    memoryMb: 1024
    cpus: 1
    pidsLimit: 256
```

| Field | Type | Default | Description |
|---|---|---|---|
| `runtime` | `docker \| apple-container` | `docker` | Sandbox runtime |
| `image` | string | `talon-sandbox:latest` | Sandbox image |
| `maxConcurrent` | integer ≥ 1 | `3` | Max concurrent sandboxed runs |
| `networkDefault` | `off \| on` | `off` | Default network access |
| `idleTimeoutMs` | integer ≥ 0 | `1800000` | Idle timeout in ms |
| `hardTimeoutMs` | integer ≥ 0 | `3600000` | Hard timeout in ms |
| `resourceLimits.memoryMb` | integer | `1024` | Memory limit per sandbox |
| `resourceLimits.cpus` | number | `1` | CPU limit per sandbox |
| `resourceLimits.pidsLimit` | integer | `256` | PID limit per sandbox |

---

## `personas[]`

```yaml
personas:
  - name: assistant
    model: claude-sonnet-5-5
    provider: claude-code
    systemPromptFile: personas/assistant/system.md
    skills:
      - web-search
    subagents:
      - session-summarizer
    capabilities:
      allow:
        - memory.access:thread
        - net.http:egress
        - schedule.manage:own
      requireApproval:
        - db.query:own
    mounts:
      - source: /srv/notes
        target: /workspace/notes
        mode: ro
    maxConcurrent: 2
```

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | required | Persona name |
| `model` | string | `claude-sonnet-5-5` | Model identifier |
| `provider` | non-empty string | `agentRunner.defaultProvider` | Foreground provider override |
| `reasoningEffort` | `none \| minimal \| low \| medium \| high \| xhigh \| max \| ultra` | — | Reasoning effort. Only `codex-cli` (`minimal`..`ultra`) and `openai-compatible` (all values, and only with `options.apiMode: responses`) accept it, matched on the provider's `type` (or name). Validated against the foreground provider and, when set, `backgroundProvider`; any other provider is a config error. Use the base model name, not an effort suffix |
| `backgroundProvider` | non-empty string | — | Provider for background agents this persona spawns. Must be enabled under `backgroundAgent.providers`. When unset, the foreground `provider` is used if it is enabled there, otherwise `backgroundAgent.defaultProvider` |
| `backgroundModel` | non-empty string | — | Model for those background runs. Requires `backgroundProvider` |
| `systemPromptFile` | string | — | Path to `system.md` |
| `queryTimeoutMinutes` | integer `1..480` | `10` | Maximum wait for a single agent query; raise for long Codex or research tasks |
| `skills` | string[] | `[]` | Attached skill names |
| `subagents` | string[] | `[]` | Allowed sub-agent names |
| `capabilities.allow` | string[] | `[]` | Allowed capability labels |
| `capabilities.requireApproval` | string[] | `[]` | Approval-gated capability labels |
| `mounts` | array | `[]` | Sandbox mounts |
| `maxConcurrent` | integer ≥ 1 | — | Optional per-persona concurrency cap |
| `executionEnv` | object | — | Per-persona defaults for [Sprites](#sprites) execution environments; see below |
| `nativeTools` | boolean | unset (off) | Provider-native shell/filesystem tools (Claude Bash/Read/Write, Mastra workspace tools, Gemini core tools) on the host. Only an explicit `true` enables them; unset and `false` are both off, for the persona's own runs, its background agents and personas it delegates to. Required for codex-cli, which cannot switch them off: config load refuses a persona without it when codex-cli is its `provider`, its `backgroundProvider`, or (with `subagent.background`) its implicit background fallback. See [Provider-native tools](security.md#provider-native-tools) |

### `personas[].mounts[]`

```yaml
mounts:
  - source: /srv/notes
    target: /workspace/notes
    mode: ro
```

| Field | Type | Default | Description |
|---|---|---|---|
| `source` | string | required | Host path |
| `target` | string | required | Mount target in the sandbox |
| `mode` | `ro \| rw` | `ro` | Mount mode |

### `personas[].executionEnv`

```yaml
executionEnv:
  sandboxDefault: true
  workingDirectory: /workspace
  resourceLimits:
    cpus: 4
    memoryMb: 8192
```

| Field | Type | Default | Description |
|---|---|---|---|
| `sandboxDefault` | boolean | `false` | When `true`, `background_agent spawn` defaults to `sandbox=true` |
| `baseSnapshot` | string | — | Reserved for snapshot-based creation; currently unsupported by the runtime |
| `workingDirectory` | string | `/workspace` | VM working directory for this persona |
| `resourceLimits.cpus` | number ≥ 0.25 | `sprites.resourceLimits.cpus` | CPU override |
| `resourceLimits.memoryMb` | integer ≥ 256 | `sprites.resourceLimits.memoryMb` | Memory override in MB |
| `resourceLimits.diskGb` | integer ≥ 1 | `sprites.resourceLimits.diskGb` | Disk override in GB |

Every `resourceLimits` field is optional here; unset fields fall back to the
`sprites.resourceLimits` values. Sandboxed spawns also need the
`execution.env` capability.

---

## `channels[]`

```yaml
channels:
  - name: my-telegram
    type: telegram
    enabled: true
    showToolCalls: true
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
      pollingTimeoutSec: 30
      allowedChatIds:
        - "123456789"
```

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | `telegram \| whatsapp \| whatsappBusiness \| whatsappBaileys \| slack \| email \| discord \| terminal` | required | Channel connector type |
| `name` | string | required | Channel name |
| `config` | object | `{}` | Connector-specific config |
| `tokenRef` | string | — | Optional token reference |
| `enabled` | boolean | `true` | Enable channel at startup |
| `showToolCalls` | boolean | — | Optional per-channel tool-call messages |

Notes:

- `whatsapp` is a legacy alias for `whatsappBusiness` (same Cloud API connector); prefer `whatsappBusiness` in new configs. Baileys is always `whatsappBaileys`.
- With `voice.enabled: true`, the channel name `browser-voice` is reserved and rejected at config load.
- `showToolCalls` is optional in config; when omitted the runtime behaves as `false`.

---

## `bindings[]`

```yaml
bindings:
  - persona: assistant
    channel: my-telegram
    isDefault: true
```

| Field | Type | Default | Description |
|---|---|---|---|
| `persona` | string | required | Persona name |
| `channel` | string | required | Channel name |
| `isDefault` | boolean | `false` | Marks the default binding for the channel |
| `thread` | string | — | Binds the persona to one conversation on the channel instead of the whole channel: the channel-specific thread ID, e.g. a Telegram chat (`'-1001234567890'`) or forum topic (`'-1001234567890:42'`). Always quote it. Wins over the default binding |

```yaml
bindings:
  - persona: assistant
    channel: my-telegram
    isDefault: true
  - persona: groceries
    channel: my-telegram
    thread: '-1001234567890:42'
```

Thread-scoped bindings are applied at startup. The thread is created if the conversation has not sent a message yet. Removing an entry removes the binding at the next start, and the conversation falls back to the channel default. See the [Telegram topic workspaces guide](telegram-topics.md).

---

## `ipc`

```yaml
ipc:
  pollIntervalMs: 500
  daemonSocketDir: data/ipc/daemon
```

| Field | Type | Default | Description |
|---|---|---|---|
| `pollIntervalMs` | integer ≥ 100 | `500` | IPC polling interval |
| `daemonSocketDir` | string | `data/ipc/daemon` | IPC socket directory |

---

## `queue`

```yaml
queue:
  maxAttempts: 3
  backoffBaseMs: 1000
  backoffMaxMs: 60000
  concurrencyLimit: 5
```

| Field | Type | Default | Description |
|---|---|---|---|
| `maxAttempts` | integer ≥ 1 | `3` | Retry attempts before dead-letter |
| `backoffBaseMs` | integer | `1000` | Initial retry delay |
| `backoffMaxMs` | integer | `60000` | Maximum retry delay |
| `concurrencyLimit` | integer ≥ 1 | `5` | Max concurrent queue processing |

---

## `scheduler`

```yaml
scheduler:
  tickIntervalMs: 5000
```

| Field | Type | Default | Description |
|---|---|---|---|
| `tickIntervalMs` | integer ≥ 1000 | `5000` | Scheduler tick interval |

---

## `auth`

```yaml
auth:
  mode: subscription
  apiKey: ${TALON_API_KEY}
  providers:
    anthropic:
      apiKey: ${ANTHROPIC_API_KEY}
    ollama:
      baseURL: http://localhost:11434/v1
```

| Field | Type | Default | Description |
|---|---|---|---|
| `mode` | `subscription \| api_key` | `subscription` | Auth mode |
| `apiKey` | string | — | Global API key for `api_key` mode |
| `providers.<name>.apiKey` | string | — | Provider-specific API key |
| `providers.<name>.baseURL` | string | — | Provider-specific base URL |

---

## `voice`

Browser voice is opt-in and disabled by default. It starts an HTTP listener
for the authenticated WebRTC UI on `voice.host` (loopback by default) and uses
the ordinary durable queue and `AgentRunner` path for backend work.

```yaml
voice:
  enabled: false
  host: 127.0.0.1
  port: 0
  # publicHost: voice.example.com
  accessTokenRef: voice
  liveApiKeyRef: openai
  # provider: openai-compatible  # deprecated compatibility field; persona provider is authoritative
  # model: gpt-live-1
  # persona: assistant
  voice: marin
  allowedTransportTypes:
    - webrtc
  allowedOrigins: []
  # Deprecated compatibility fields. Voice inherits the persona policy; these
  # empty lists are ignored.
  allowedToolNames: []
  allowedMcpServerNames: []
```

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `false` | Start the browser voice runtime |
| `host` | string | `127.0.0.1` | Node listener host or address; defaults to loopback and accepts configured wildcard or IPv6 addresses |
| `port` | integer `0..65535` | `0` | Listener port; `0` selects an available port |
| `publicHost` | non-empty string | — | Public HTTPS host; adds `https://<publicHost>` to allowed origins |
| `accessToken` | string | — | Direct access token; prefer `accessTokenRef` and an environment-backed auth provider |
| `accessTokenRef` | non-empty string | `voice` | `auth.providers.<name>.apiKey` slot used for browser login |
| `liveApiKeyRef` | non-empty string | `openai` | `auth.providers.<name>` slot used by the live voice provider |
| `provider` | non-empty string | selected persona provider | Deprecated compatibility field; the selected persona's provider (or agent-runner default) is authoritative and must be enabled |
| `model` | non-empty string | `gpt-live-1` at bootstrap | Live voice model; the persona's `model` remains the backend model |
| `persona` | non-empty string | first configured persona | Persona used for backend policy and execution |
| `voice` | non-empty string | `marin` | Server-selected live output voice |
| `usdPerMinute` | finite number ≥ 0 | — | Optional operator-supplied voice rate used for a duration estimate; there is no default |
| `instructions` | string | `You are Talon, a helpful voice assistant.` | Live provider instructions |
| `allowedTransportTypes` | non-empty string[] | `['webrtc']` | Transport allowlist; current runtime accepts only `webrtc` |
| `allowedOrigins` | URL[] | `[]` | Explicit browser origins; `publicHost` contributes an HTTPS origin |
| `allowedToolNames` | string[] | `[]` | Deprecated compatibility field; ignored. Voice inherits the selected persona's normal capabilities |
| `allowedMcpServerNames` | string[] | `[]` | Deprecated compatibility field; ignored. Voice inherits the selected persona's configured skills and MCP servers |
| `maxSessionLifetimeMs` | integer ≥ 1000 | `900000` | Maximum voice session lifetime |
| `maxContextChars` | integer `256..256000` | `32000` | Bound for voice context passed to the live provider |
| `maxConcurrentSessions` | integer ≥ 1 | `1` | Active browser session limit |
| `maxSessionCreations` | integer ≥ 1 | `5` | Session creations allowed per window |
| `sessionCreationWindowMs` | integer ≥ 1000 | `60000` | Session creation rate-limit window |
| `heartbeatIntervalMs` | integer ≥ 1000 | `15000` | SSE heartbeat interval |

When `voice.enabled` is true, Talon requires a configured persona and its
selected provider (or the agent-runner default) to be enabled. The provider's
normal implementation, OAuth, and native-tool restrictions remain in force.
The configured access token is resolved from `voice.accessToken`, then the
`accessTokenRef` provider, then the global `auth.apiKey`. Use HTTPS through a
reverse proxy for non-local browsers, preserve `Host` and `Origin`, and send
`X-Forwarded-Proto: https` so secure cookies and origin checks reflect the
public connection. If that proxy runs outside the daemon's network namespace,
set `voice.host` to a reachable interface or wildcard address and restrict
network exposure at the proxy or firewall. `voice.model` controls the live
voice provider only; it does not change the persona backend model.

`voice.persona` selects an existing normal persona, including its backend
model, ordinary tools, skills, and configured MCP servers. Capabilities in
`requireApproval` remain unavailable because voice has no interactive approval
channel. The owner/persona pair uses one durable voice thread across calls;
prompt history is bounded by `DEFAULT_VOICE_HISTORY_ROWS` and
`DEFAULT_VOICE_HISTORY_CHARACTERS`. Durable voice rows have no automatic TTL
cleanup, and old calls or messages from other channels are not imported.
Voice stores bounded prompt fragments, outputs, usage, and lifecycle state in
SQLite. Raw audio is not represented in the voice schema, and provider-side
cloud retention remains governed by the provider account and API settings.

When `voice.enabled` is true, `browser-voice` is reserved for Talon's internal
voice channel. Startup rejects a conflicting ordinary channel configuration and
does not overwrite an existing non-voice `browser-voice` database row.

When `usdPerMinute` is configured, voice cost is estimated from cumulative
provider-reported seconds. Final provider usage does not confirm billing, so
the status remains `estimated`; when that rate has known seconds but an
incomplete close, the status is `incomplete`, while an omitted rate is
`unavailable`. Backend cost comes only from AgentRunner run accounting and
remains separate.

---

## `agentRunner`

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
```

| Field | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | not set | Default foreground provider. Not set: an enabled OpenAI-compatible provider (by name or `type`), else an enabled `claude-code`, else the first enabled provider (with none enabled, `claude-code`). An explicit value is kept as it is. Before this rule, an unset value was `claude-code`; to keep that, set `defaultProvider: claude-code` (see [Providers](providers.md)) |
| `steering` | boolean | `true` | Hand a chat message that arrives while the agent is working to the running run, so it is taken into account mid-run. claude-code and openai-compatible only; other providers queue it. See [Channels: steering a run](channels.md#steering-a-run) |
| `providers` | record | built-in `claude-code` entry | Provider configs |

### `agentRunner.providers.<name>`

```yaml
providers:
  codex-cli:
    enabled: false
    command: codex
    contextWindowTokens: 400000
    options:
      defaultModel: gpt-5.4
    contextManagement:
      enabled: true
      triggerMetric: cache_read_input_tokens
      thresholdRatio: 0.8
      recentMessageCount: 10
      summarizer: session-summarizer
```

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `false` | Enable the provider |
| `type` | non-empty string | provider name | Implementation to use (`claude-code`, `codex-cli`, `gemini-cli`, `openai-compatible`); lets one implementation run under another name, e.g. `ollama-mac` |
| `command` | string | required | CLI command |
| `contextWindowTokens` | integer ≥ 1000 | `200000` | Context window size |
| `options` | object | — | Provider-specific options. `openai-compatible` also reads `splitHistoryMessages` (boolean, default `false`): send the replayed history as separate user messages for prefix-caching servers such as llama.cpp. Chat templates that need strict user/assistant alternation (Gemma, older Mistral) fail with it on. See [providers](providers.md) |
| `contextManagement.enabled` | boolean | `false` | Enable rotation |
| `contextManagement.triggerMetric` | `input_tokens \| cache_read_input_tokens \| cache_creation_input_tokens \| cache_total_input_tokens` | — | Required when enabled |
| `contextManagement.thresholdRatio` | number `0..1` | — | Required when enabled |
| `contextManagement.recentMessageCount` | integer ≥ 0 | `10` | Messages retained after rotation |
| `contextManagement.summarizer` | non-empty string | — | Required when enabled (`session-summarizer`, or `session-observer` for observational memory) |
| `contextManagement.reflectionThresholdChars` | integer ≥ 1000 | `40000` | Observation-log size that triggers the reflector; only used with `summarizer: session-observer` |

Built-in schema default:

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
```

---

## `backgroundAgent`

```yaml
backgroundAgent:
  enabled: true
  maxConcurrent: 3
  defaultTimeoutMinutes: 30
  defaultProvider: claude-code
  providers:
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
```

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `true` | Enable background agents globally |
| `maxConcurrent` | integer 1-10 | `3` | Max concurrent background tasks |
| `defaultTimeoutMinutes` | integer 15-480 | `30` | Default timeout |
| `defaultProvider` | string | not set | Default background provider. Not set: an enabled OpenAI-compatible provider (by name or `type`), else an enabled `claude-code`, else the first enabled provider (with none enabled, `claude-code`). An explicit value is kept as it is |
| `providers` | record | built-in `claude-code` entry | Provider configs |
| `claudePath` | string | — | Legacy shortcut for creating a `claude-code` provider when no explicit providers are set |

`backgroundAgent.providers.<name>` uses the same provider shape as `ProviderConfigSchema`: `enabled` (default `false`), optional `type`, `command`, `contextWindowTokens` (default `200000`), and optional `options`. There is no `contextManagement` here. An omitted `providers` record defaults to an enabled `claude-code` entry (`command: claude`).

---

## `sprites`

Optional [Sprites.dev](https://sprites.dev) execution environments for
sandboxed background agents. See also [`personas[].executionEnv`](#personasexecutionenv).

```yaml
sprites:
  enabled: true
  token: ${SPRITES_TOKEN}
  apiBaseUrl: https://api.sprites.dev
  workingDirectory: /workspace
  createTimeoutMs: 60000
  execTimeoutMs: 1200000
  autoDestroyOnCompletion: true
  resourceLimits:
    cpus: 2
    memoryMb: 4096
    diskGb: 20
```

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `false` | Enable the Sprites integration |
| `token` | string | `""` | Sprites.dev API token; required (non-blank) when enabled |
| `apiBaseUrl` | URL string | `https://api.sprites.dev` | API endpoint |
| `defaultBaseSnapshot` | string | — | Reserved for snapshot-based creation; currently unsupported by the runtime |
| `workingDirectory` | string | `/workspace` | Default working directory inside the VM. Created when the VM starts; if that is not allowed, Talon uses the VM user's home and logs a warning |
| `createTimeoutMs` | integer ≥ 1000 | `60000` | VM creation timeout |
| `execTimeoutMs` | integer ≥ 1000 | `1200000` | Default command execution timeout (20 min) |
| `autoDestroyOnCompletion` | boolean | `true` | Destroy VMs when the owning task finishes |
| `resourceLimits.cpus` | number ≥ 0.25 | `2` | CPU cores per VM |
| `resourceLimits.memoryMb` | integer ≥ 256 | `4096` | RAM in MB |
| `resourceLimits.diskGb` | integer ≥ 1 | `20` | Disk in GB |

---

## `langfuse`

```yaml
langfuse:
  enabled: true
  publicKey: ${LANGFUSE_PUBLIC_KEY}
  secretKey: ${LANGFUSE_SECRET_KEY}
  baseUrl: https://cloud.langfuse.com
  environment: production
  release: 1.2.3
  owner: talon
  exportMode: batched
  flushAt: 20
  flushIntervalSeconds: 5
```

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `false` | Enable Langfuse tracing |
| `publicKey` | string | `""` | Required when enabled |
| `secretKey` | string | `""` | Required when enabled |
| `baseUrl` | URL string | `https://cloud.langfuse.com` | Langfuse base URL |
| `environment` | string | `production` | Environment tag |
| `release` | string | — | Optional release tag |
| `owner` | string | — | Optional owner tag |
| `exportMode` | `batched \| immediate` | `batched` | Export strategy |
| `flushAt` | integer ≥ 1 | `20` | Batch size |
| `flushIntervalSeconds` | integer ≥ 1 | `5` | Flush interval |

---

## `subagentCli`

Opt-in direct CLI adapters for bounded sub-agent generations, authenticated
with the daemon user's existing Claude Code subscription login (not
`auth.providers`). Each attempt is a single isolated generation: no Talon host
tools, MCP servers, provider sessions or persona tool access.

```yaml
subagentCli:
  claudeCode:
    enabled: true
    command: claude
```

| Field | Type | Default | Description |
|---|---|---|---|
| `claudeCode.enabled` | boolean | `false` | Enable the `claude-code` provider slot in `subagents.*.model[]` |
| `claudeCode.command` | non-empty string | `claude` | Claude Code CLI path or command name |

Separate from `agentRunner`/`backgroundAgent` providers. Changes need a daemon
restart; hot reload does not rebuild the sub-agent resolver.

---

## `subagentSandbox`

Optional separately contained Codex subscription runner, backing the
`codex-sandbox` provider slot in `subagents.*.model[]`. The Codex process runs
in its own container (`deploy/Dockerfile.codex-runner`), never inside `talond`.

```yaml
subagentSandbox:
  codex:
    enabled: true
    endpoint: http://codex-runner:9700 # native daemon: http://127.0.0.1:9700
    token: ${TALON_CODEX_RUNNER_TOKEN}
    startupTimeoutMs: 30000
```

| Field | Type | Default | Description |
|---|---|---|---|
| `codex.enabled` | boolean | `false` | Enable the contained Codex runner |
| `codex.endpoint` | URL string | `http://codex-runner:9700` | Runner endpoint |
| `codex.startupTimeoutMs` | integer `1000..120000` | `30000` | How long the daemon waits for the runner's `/readyz` at boot before it starts channels, scheduling or queue work |
| `codex.token` | string, ≥ 32 chars | — | Shared bearer token for Talon → runner traffic; required when enabled. The documented placeholder value is rejected |

Selecting `codex-sandbox` in any `subagents.*.model[]` chain while
`subagentSandbox.codex.enabled` is false is a config error. Changes need a
daemon restart.

---

## `subagents`

```yaml
subagents:
  memory-groomer:
    model:
      - provider: ollama
        name: qwen3-30b
      - provider: anthropic
        name: claude-haiku-5-5
```

| Field | Type | Default | Description |
|---|---|---|---|
| `subagents.<name>.model` | array, ≥ 1 entry | — | Ordered model failover chain for a sub-agent; the manifest model is the final fallback |
| `model[].provider` | `anthropic \| openai \| google \| ollama \| claude-code \| codex-sandbox` | required | Sub-agent model provider slot |
| `model[].name` | non-empty string | required | Model name for that provider |
| `model[].maxTokens` | integer > 0 | manifest value | Optional max output tokens; advisory for subscription-backed slots |
| `model[].timeoutMs` | integer ≥ 1000 | manifest value | Optional per-model timeout; on expiry the call is aborted and the next model is tried |
| `model[].providerOptions` | object | — | Vendor-specific options, effective only for `ollama` passthrough |

`anthropic`, `openai`, `google` and `ollama` are AI SDK provider slots.
`claude-code` requires [`subagentCli.claudeCode`](#subagentcli) and
`codex-sandbox` requires an enabled [`subagentSandbox.codex`](#subagentsandbox).
`subagents.*.model[].provider` is not an agent runtime provider: `codex-cli`,
`gemini-cli` and `openai-compatible` are invalid here; use `ollama` for
OpenAI-compatible sub-agent endpoints.

The `vision` sub-agent may only use vision-capable inference slots
(`anthropic`, `openai`, `google`, `ollama`). Config load rejects a text-only
entry such as `claude-code` or `codex-sandbox` instead of skipping it, and
startup revalidates the full effective chain including the manifest fallback.

---

## `a2a`

Limits for in-process persona delegation (`persona_send`,
`persona_task_status`, `persona_task_cancel`). Omit the block to accept the
defaults.

```yaml
a2a:
  maxHops: 4
  maxConcurrentPerTarget: 1
  maxQueuedPerTarget: 10
  maxAttempts: 1
  taskTtlMinutes: 60
  notifyBatchWindowSeconds: 20
```

| Field | Type | Default | Description |
|---|---|---|---|
| `maxHops` | integer `1..32` | `4` | Maximum delegation chain depth; a task is rejected when `hopCount >= maxHops` |
| `maxConcurrentPerTarget` | integer `1..100` | `1` | A2A tasks that may run at once for one target persona; further tasks wait FIFO |
| `maxQueuedPerTarget` | integer `0..1000` | `10` | A2A tasks that may wait for one target persona; submissions beyond it are rejected |
| `maxAttempts` | integer `1..20` | `1` | Queue attempts for a `collaboration` item before dead-letter; a task is marked `failed` only on the final attempt |
| `taskTtlMinutes` | integer `1..1440` | `60` | Non-terminal tasks older than this are canceled by the reaper |
| `notifyBatchWindowSeconds` | integer `0..600` | `20` | Fixed batching window for completion notifications: a source thread is woken once its oldest finished, unnotified task is this old. `0` delivers on the next notifier tick (~5 s) |

The `a2a` limits are fixed until restart: `talonctl reload` logs a warning
when the block changed and keeps using the running values. Which
personas a persona may delegate to is set by its `persona.send:<persona-name>`
capability labels, not here. See
[ADR 0003](https://github.com/ivo-toby/talon/blob/main/docs/adr/0003-a2a-completion-notification.md).

---

## `scripts`

Scripts that an agent writes and Talon runs in a Docker container. The feature is off by default. This section is fixed for the life of the process. See [Scripts](scripts.md#configuration).

| Field | Type | Default | Notes |
|---|---|---|---|
| `enabled` | boolean | `false` | Turns the feature on |
| `root` | string | `data/scripts` | Directory of script files; a relative path resolves against the working directory |
| `image` | string | `""` | Node.js image pinned by digest, `name@sha256:<64 hex>`; required when `enabled` is true |
| `dockerSocket` | string | `/var/run/docker.sock` | Docker socket path |
| `runTimeoutMs` | integer | `120000` | Time limit of one run; 1000 to 600000 |
| `maxCallsPerRun` | integer | `200` | Tool calls in one run; 1 to 2000 |
| `judgeTimeoutMs` | integer | `60000` | Time limit of one model request; 1000 to 300000 |
| `approvalTtlMinutes` | integer | `1440` | How long an approval code stays valid; 5 to 10080 |
| `network` | boolean | `true` | An approved live run of a script whose manifest sets `network: true` gets the default Docker bridge network. Unit cases and dry runs never have network |
| `toolClasses` | map | `{}` | Sets the class (`read` or `write`) of an MCP tool by its script name `<server>.<tool>` |

## `images`

Inbound image ingestion and normalization (Telegram, WhatsApp Business and
Baileys, email). Pixels only ever go to the `vision` sub-agent; the main agent
gets text descriptors and saved Findings. Omit the block to accept the
defaults.

```yaml
images:
  maxInputBytes: 10485760
  maxPerMessage: 5
  maxPerInspection: 5
  maxEdge: 4096
  jpegQuality: 85
  maxInputPixels: 100000000
  maxNormalizedBytes: 3750000
  retentionHours: 24
```

| Field | Type | Default | Description |
|---|---|---|---|
| `maxInputBytes` | integer ≥ 1 | `10485760` (10 MiB) | Maximum input bytes per Image; actual bytes are checked, not just declared sizes |
| `maxPerMessage` | integer ≥ 1 | `5` | Upload slots per message; eligible attachments beyond it are Rejected/`count_limit` |
| `maxPerInspection` | integer ≥ 1 | `5` | Maximum distinct current-thread Image IDs per Inspection; independent of `maxPerMessage` |
| `maxEdge` | integer ≥ 1 | `4096` | Longest edge of the normalized file in pixels; aspect ratio preserved, no upscaling |
| `jpegQuality` | integer `1..100` | `85` | JPEG quality of normalized files |
| `maxInputPixels` | integer `1..268402689` | `100000000` | Maximum decoded source pixels (width × height); larger sources are Rejected/`size_limit` before decoding (decompression-bomb guard). Capped at sharp's own limit |
| `maxNormalizedBytes` | integer ≥ 1 | `3750000` | Maximum normalized JPEG bytes; quality, then edge, is stepped down until it fits, otherwise Rejected/`size_limit`. The default keeps base64 under Anthropic's 5 MB per-image limit |
| `retentionHours` | number > 0 | `24` | How long normalized files are kept; fractional values (e.g. `0.5`) are valid. Image rows, GPS/EXIF, Findings and conversation text are not deleted by this setting |

The `images` block is fixed for the process lifetime. Connectors select and
fetch attachments under these limits, so `talonctl reload` keeps the running
values (connectors included) and logs a warning; restart the daemon to apply a
change. Email's 10 MiB whole-message cap leaves roughly 7.5 MiB or less for one
decoded image. The fetch (60 s per message) and normalization (60 s per
message, at most 3 attempts per Image) deadlines are fixed constants, not
configuration. See
[ADR 0001](https://github.com/ivo-toby/talon/blob/main/docs/adr/0001-vision-subagent.md).

---

## `attachments`

Files an agent may attach to outbound messages with `channel_send` `attachments`. Personas also need the `channel.attach:*` capability. Supported on every channel except terminal and browser voice. Fixed for the process lifetime (a reload keeps the running values). Design: [ADR 0003](../adr/0003-outbound-attachments.md).

```yaml
attachments:
  outbound:
    threadArtifacts: true
    allowedRoots: [/srv/talon/reports]
    deniedPaths: []
    maxBytes: 20971520
    maxPerMessage: 5
    allowedMimeTypes: [image/png, image/jpeg, image/gif, image/webp, application/pdf, text/plain, text/csv, text/markdown, application/json]
```

| Field | Type | Default | Description |
|---|---|---|---|
| `outbound.threadArtifacts` | boolean | `true` | The run's own `<dataDir>/threads/<id>/artifacts/` is an allowed root |
| `outbound.allowedRoots` | absolute paths | `[]` | Extra directories files may be sent from |
| `outbound.deniedPaths` | absolute paths | `[]` | Extra path prefixes that are never sent, on top of the built-in denylist and Talon's data dir, database and config file |
| `outbound.maxBytes` | integer ≥ 1 | `20971520` | Per-file cap in bytes; each connector may cap lower |
| `outbound.maxPerMessage` | integer 1-20 | `5` | Attachments per message; each connector may cap lower |
| `outbound.allowedMimeTypes` | string[] | common images, PDF, plain text, CSV, Markdown, JSON | MIME types sniffed from the file contents; the extension is never trusted |

With `threadArtifacts: false` and no `allowedRoots`, attachments are off. The path checks limit which paths an agent can name. A persona with `nativeTools: true` can copy any file it can read into an allowed root first, so Talon warns at startup for personas that combine `channel.attach` with native tools.
