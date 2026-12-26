# CLI Reference

`talonctl` is the management CLI for the daemon. All commands are available via `npx talonctl <command>`. Most commands accept `--config <path>` to point at a non-default `talond.yaml`.

## Daemon Management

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
npx talonctl chat --token mytoken --persona assistant --client-id eval-1
```

`chat --persona <name>` requires `--client-id` (a generated client-id would leave a permanent dead binding) and binds that `--client-id` to the persona before the first message is accepted, so the thread, history, memory and capabilities are the persona's, not the channel default's. The CLI prints the persona the server confirms. An unknown persona, a client-id already bound to another persona, or a config binding for another persona is refused at connect time — there is no silent fallback to the default. The binding persists, so reconnecting with the same `--client-id` keeps the persona even without `--persona`; use a different `--client-id` for another persona. Anyone holding the terminal token can select any persona, including one with `nativeTools: true`; see [Security](security.md).

## Setup and Configuration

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

## Channel and Persona Management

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

**`bind`** / **`unbind`** `--thread <id>`:

`bind --thread <id>` binds one conversation instead of the whole channel, for example a single Telegram forum topic. A thread-scoped binding wins over the channel's default binding and is never a default itself. A conversation can have one persona, so binding a second one is refused until you unbind the first. Send `/chatid` in a Telegram chat or topic to get its thread ID. Restart talond to apply. `unbind --thread <id>` removes only that conversation's binding; after a restart the channel default answers again. If you remove the default binding of a channel, Talon promotes the next remaining binding on that channel to default.

```bash
npx talonctl bind --persona groceries --channel my-telegram --thread '-1004452318413:42'
npx talonctl unbind --persona groceries --channel my-telegram --thread '-1004452318413:42'
```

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

## Thread and Provider Affinity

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

## Provider Management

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

For `openai-compatible`, use the canonical provider name `openai-compatible` or add an alias with `type: openai-compatible` when you need multiple endpoints at once. Credentials are looked up under `auth.providers.<options.providerId>.{apiKey,baseURL}` (e.g. `auth.providers.ollama`, `auth.providers.ollama-mac`, `auth.providers.groq`), so the same slot can be reused by the matching sub-agent provider. If no entry matches `providerId`, the provider falls back to `auth.providers.openai-compatible.{apiKey,baseURL}`. The provider streams text deltas, tool calls, and tool results via a Mastra-backed wrapper CLI, so users see incremental responses and tool activity in the connected channel (no "Thinking..." placeholder).

OpenAI-compatible entries may set a flat `options.providerOptions` record for vendor-specific request body knobs. Talon wraps it under `options.providerId` before calling Mastra, so disabling Qwen thinking on an `ollama-mac` alias is `providerOptions.chat_template_kwargs.enable_thinking: false`, not a nested `providerOptions.openai` block.

For endpoints that expose OpenAI-compatible `/v1/responses`, set `agentRunner.providers.<name>.options.apiMode: responses` to use the Responses API instead of the default Mastra chat-completions path. If the endpoint also supports stateful `previous_response_id` chaining, set `options.sessionMode: previous_response_id` (or pass `talonctl add-provider --api-mode responses --session-mode previous_response_id`). In this mode Talon stores the returned response id as the provider session id and resumes later turns with `previous_response_id`, so stateful oMLX-style endpoints can reuse their response-state chain and prefix/KV cache across tool-call steps. Stored response ids are scoped by provider, model, and configured reasoning effort; if you test a different model or effort on the same provider, Talon starts a fresh session and injects the assembled prior-conversation state instead of resuming the old chain. Use `sessionMode: previous_response_id` only for foreground agent-runner endpoints that implement stateful `/v1/responses`; leave it off for background providers, Ollama, vLLM, Groq, Together, and ordinary OpenAI-compatible chat-completions servers. The old `options.omlxResponses: true` and `talonctl add-provider --omlx-responses` forms are still accepted as deprecated aliases for `apiMode: responses` plus `sessionMode: previous_response_id`.

For OpenAI-compatible Responses requests, persona `reasoningEffort` is merged as `reasoning.effort` after provider options, so it wins over `options.providerOptions.reasoning.effort` while preserving other provider-level `reasoning` fields such as `summary`. In chat-completions mode, configuring `reasoningEffort` is rejected with a clear provider error because there is no deterministic cross-server chat-completions request shape for this field.

> **Known limits of the wrapper.** `openai-compatible` uses a Mastra-backed wrapper with several workarounds for Mastra/AI-SDK gaps: fetch-level `stream_options` injection for usage reporting, a fetch-level repair of free-form object parameters in tool schemas (Mastra closes them, so the model can only send `{}`), a high `maxSteps` safety net to avoid Mastra's low default tool-call limit, and workspace tool output caps to prevent stalls from large directory listings. These workarounds may break with future Mastra versions. If you encounter issues, pin your `@mastra/core` version and report the problem.

#### Prompt caching with `openai-compatible`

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

## MCP Authentication

| Command                     | Description                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `auth-mcp <skill>:<server>` | One-time interactive OAuth flow for an HTTP MCP server. See [HTTP MCP Servers and OAuth](skills-and-mcp.md#http-mcp-servers-and-oauth). |

**`auth-mcp`** options:

| Option                | Description                                                                                                  | Default       |
| --------------------- | ------------------------------------------------------------------------------------------------------------ | ------------- |
| `--headless`          | Don't try to open a browser. Print the auth URL + suggested SSH forward command. Use this on remote daemons. | off           |
| `--docker`            | Use the callback published on host loopback by the Docker starter; open the printed URL on the host.         | off           |
| `--port <port>`       | Localhost callback port; custom ports must match the SSH forward or Compose mapping.                        | `8788`        |
| `--config <path>`     | Path to talond.yaml                                                                                          | `talond.yaml` |
| `--skills-dir <path>` | Path to the skills directory                                                                                 | `skills`      |

## Scheduling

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

## Sub-Agent Testing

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

## Database and Operations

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

## Runs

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

## WhatsApp Authentication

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

## A2A (Agent-to-Agent)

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

## Doctor Checks

`talonctl doctor` runs 7 structured checks:

1. **OS compatibility** — Verifies Linux or macOS
2. **Node.js version** — Checks for Node 24+
3. **Docker availability** — Verifies Docker is installed and running
4. **Directory structure** — Ensures data directories exist
5. **Config file** — Validates `talond.yaml` syntax and schema
6. **Database migrations** — Checks for pending migrations
7. **Config validation** — Deep validation of personas, channels, and references
