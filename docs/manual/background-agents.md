# Background agents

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

For sandboxed execution environments, see [Execution Environments (Sprites)](execution-environments.md#execution-environments-sprites).

## Spawning

When a foreground agent calls `background_agent` with `action: "spawn"`, Talon:

1. Checks the concurrency limit.
2. Resolves the provider (see the resolution order below). Native tools follow the spawning persona: unless it sets `nativeTools: true`, and for a delegated task every persona that delegated it does too, the background agent gets no shell or file tools on the host, even with a `profile` that allows them. The `codex-cli` provider cannot drop those tools, so config load refuses a persona with `subagent.background` whose background runs would land on `codex-cli` without `nativeTools: true`. Give it a non-codex `backgroundProvider` instead.
3. Builds a task system prompt from the persona prompt, optional prior thread context and the task prompt.
4. Starts the provider process and records the task in SQLite.
5. Returns a `taskId` at once.

When the process finishes, Talon enqueues a completion notification into the originating thread. Other actions are `status`, `result`, `cancel` and `profiles`. Completed output is truncated for storage when needed.

The spawn fields are `prompt`, `provider`, `profile`, `workingDirectory`, `timeoutMinutes`, `sandbox` and `wait`.

- `timeoutMinutes` is clamped to at least 15 minutes.
- Without `provider`, Talon uses the resolution order below.
- Without `profile`, Talon uses the current thread's persona as the profile.

A `profile` is another loaded persona. Talon uses that persona's system prompt, personality fragments, skills, provider override and model. Call `background_agent` with `action: "profiles"` first to discover the available profiles. Each entry has the persona name and the description from its `system.md` frontmatter.

Foreground agents see the lazy skill index and call `skill_load` on demand. Background agents get the full skill prompts merged at spawn time. The legacy `claudePath` option is a shortcut that Talon turns into a `claude-code` provider when no explicit `providers` block exists.

## Configuration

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
| `defaultProvider`       | Provider used for tasks that do not name one. Not set: an enabled OpenAI-compatible provider (by name or `type`), else an enabled `claude-code`, else the first enabled provider. An explicit value is kept |
| `providers`             | Per-provider config; mirrors `agentRunner.providers`             |

### Per-persona override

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

### Using `openai-compatible` for background agents

`openai-compatible` works as a background provider alongside the foreground `agentRunner` entry. Add it under `backgroundAgent.providers` the same way you would for the main agent:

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

## Built-in background profiles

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

> **Default provider:** when `backgroundAgent.defaultProvider` is not set, it is an enabled OpenAI-compatible provider (by name or `type`), else an enabled `claude-code`, else the first enabled provider under `backgroundAgent.providers` in config order. A config that sets nothing and keeps `claude-code` enabled, with no enabled OpenAI-compatible provider, keeps running its background agents on `claude-code`. An explicit value is kept as it is. The daemon logs a warning at startup only for an explicit default that is not enabled there. Spawns then use the first enabled provider, and the warning names it. Built-in profiles fail unless that provider enforces `allowedTools`.

A persona with the name `researcher` or `script-writer` wins over the built-in profile of that name: `profile: "researcher"` then spawns the persona. Talon logs a warning at start and on reload, and the built-in profile is not available until you rename the persona. To run built-in profiles, enable `openai-compatible` under `backgroundAgent.providers`, with `options.baseUrl` and `options.defaultModel` set. It then becomes the default when you do not set `defaultProvider`. A persona whose own `provider` is enabled under `backgroundAgent.providers` runs its background agents on that provider instead. For such a persona, set `backgroundProvider: openai-compatible` to run built-in profiles.

Parallel tool calls: When the main agent runs on `openai-compatible`, Mastra runs up to 10 tool calls from one step at the same time. This is the Mastra default tool call concurrency of 10. Talon does not set a lower limit. At most `backgroundAgent.maxConcurrent` (default 3) background tasks run at once. A spawn with `wait: true` waits for a free slot within the same wait bound, then fails. A run that stops or ends during that slot wait starts nothing. If any tool in the active set needs approval or can suspend, all tool calls run one at a time. This comes from reading the code and is not verified in a live run.
