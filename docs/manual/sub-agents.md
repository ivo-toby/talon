# Sub-Agents

## Why Sub-Agents?

The main agent (Claude Sonnet) is powerful but expensive. Many tasks it performs are mechanical — searching files, retrieving memories, grooming stale data, summarizing transcripts. These don't need Sonnet-level reasoning; a cheaper model like Haiku can handle them in a fraction of the cost and time.

Sub-agents solve this by offloading specific, well-scoped tasks to cheap models. The main agent stays focused on conversation and decision-making, while sub-agents handle the grunt work and return structured results. This keeps per-message costs low without sacrificing capability.

## How Sub-Agents Work

1. The main agent calls `subagent_invoke` via MCP, specifying a sub-agent name and input
2. The daemon validates that the persona is assigned this sub-agent and has the required capabilities
3. The **ModelResolver** creates an AI SDK model instance for the configured API provider or an isolated direct CLI adapter for an enabled subscription provider
4. The sub-agent's `run()` function executes with a system prompt, model, and injected services
5. Results flow back to the main agent as structured data

## Model Overrides and Failover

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
| `contextWindowTokens` | Context window of this model. On `session-observer` and `session-reflector` models it sets the observer transcript cap and the reflector input check (see [Context budget](../context-management.md#context-budget)) |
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

### Subscription-backed sub-agents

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

#### Codex runner deployment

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

### Long-running limits for slow local models

Local models can spend many minutes on prompt evaluation or silent reasoning, and delegated tasks can run 30-60 minutes. Three limits matter:

- **Host-tools MCP client timeout** — the internal `__talond_host_tools` server is given a client timeout derived from `PERSONA_TASK_WAIT_MAX_MS` (30 min) plus the transport grace and a 60 s margin (`HOST_TOOLS_MCP_CLIENT_TIMEOUT_MS` in `src/tools/tool-timeouts.ts`), so `persona_send` with `await_reply` and `persona_task_status` with `wait_ms` are no longer cut at Mastra's 60 s default. Applies to foreground runs and background-agent workers. Not configurable. Only the Mastra / OpenAI-compatible path has this client timeout to raise; Claude, Gemini CLI and Codex CLI runs keep the MCP tool-call limit of their own CLI.
- `options.requestIdleTimeoutSeconds` (openai-compatible providers, default `1800`, `0` = no limit, max `86400`) — how long the wrapper waits for response headers or between streamed body chunks before the request fails. Replaces Node's 300 s undici defaults (`UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT`).
- `options.commandTimeoutSeconds` (openai-compatible providers, default `30`, `1..86400`) — default timeout of the native `execute_command` tool. Agents can still pass `timeout` per call.
- `options.splitHistoryMessages` (openai-compatible providers, default `false`) — send the replayed history of a fresh session as separate user messages (see the prefix-cache layout above). Off, the same text goes out as one user message. Chat templates that need strict user/assistant alternation (Gemma, older Mistral) reject consecutive user messages, so leave it off for them. Either way the system message is the same for every thread.

The persona's `queryTimeoutMinutes` remains the outer bound for the whole run (the background-agent timeout for background workers). Provider `options` are read once at startup: after changing them, restart the daemon — `talonctl reload` keeps the running values and logs a warning.

### `providerOptions` — vendor knob passthrough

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
| `vision`             | `claude-haiku-5-5`          | One-shot multimodal Inspection of thread Images (see [Images](images.md#images)) |

Sub-agents are loaded from three locations at startup (later overrides earlier):

1. **Built-in** (`dist/subagents/default/`) — ships with the daemon
2. **Project-level** (`cwd()/subagents/`) — custom agents in the project directory
3. **Data directory** (`dataDir/subagents/`) — deployment-specific agents

## Sub-Agent Structure

```
src/subagents/default/<agent_name>/    # built-in agents (compiled with daemon)
  subagent.yaml          # manifest: model, capabilities, timeout
  index.ts               # entry point: run(ctx, input) -> Result<SubAgentResult>
  prompts/*.md           # system prompt fragments (concatenated in order)
  lib/                   # optional helper modules
```

## Authoring Custom Sub-Agents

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

## Built-in Sub-Agents

### `file-searcher`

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

### `memory-retriever`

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

### `memory-groomer`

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

### `session-summarizer`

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

### `spark-coder`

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

### `vision`

**Problem:** Personas often use text-only models, and providers retain prior inputs in a session. Sending every uploaded picture into the main agent's history is expensive, and it does not work at all for text-only personas.

**Solution:** Pixels go only to this dedicated sub-agent, in a single multimodal request. The main agent receives Image metadata and textual Findings instead. Every persona gets the same Inspection interface regardless of its own vision support, and image-token history never enters the main agent's session ([ADR-0001](../adr/0001-vision-subagent.md)).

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

Failover keeps every image part: each retry is an independent request carrying the question and all images, rechecking availability and honouring timeouts. If the chain is exhausted, no Finding is created — Talon never drops pixels to manufacture an answer. See [Images](images.md#images).

### Input forms

`subagent_invoke` expects the task fields in an `input` object. Some models send another form, so Talon normalizes two of them before the sub-agent runs:

- **`input` is a JSON string.** Talon parses the string. If the result is not a JSON object, the call fails with an error and no sub-agent runs.
- **`input` is missing or empty, and `question` or `imageIds` is next to `name`.** Talon uses these two fields as the input. It ignores all other extra fields. If `input` contains a field, Talon ignores the top-level fields.

Each call writes one log line with `inputShape` (`object`, `string`, `toplevel`, `empty` or `invalid`) and `normalized` (true or false). The line does not contain the question, the Image IDs or image data. For voice calls, Talon replaces the line with a generic one.

## Rolling Context Window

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
- **Daemon-side, not agent-side** — the agent never knows its session was rotated. The system prompt stays stable so prompt-prefix caches stay valid. The history block goes at the start of the live prompt, before the user's message, and the current time at its end. Voice runs keep the time in the system prompt.
- **Prefix-cache layout for `openai-compatible`** — on a server that caches by prefix (llama.cpp), with `options.splitHistoryMessages: true` the provider sends the live prompt as separate user messages (off by default, one joined message), most stable first: the Observation Log (with the preamble), Recent Messages, the image projection, then `## New user message`. A server that checkpoints at every user message resumes at the first changed one. The system message is the same for every request of a persona, scheduled runs and other threads included: the channel context (under "Runtime context (from Talon, not from the user):") and the workspace instructions that name the thread directory go to the end of the last user message. There is no checkpoint inside a message, so any change to the Observation Log message (a rotation, `observeRecentWindowOverflow`, a moved continuation hint, observations leaving the replay budget) reprocesses all of it; between those events it does not change. The text of each section is unchanged. With `apiMode: responses` the sections are sent as one string. Other providers get the single string and the channel context in the system prompt, as before.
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

### Observational memory (long-term context)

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

## Provider Support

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

## Persona Configuration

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

## Testing Sub-Agents

Use `talonctl run-subagent` to test sub-agents without a running daemon:

```bash
# File search (no DB needed)
npx talonctl run-subagent --name file-searcher --input '{"query": "deployment"}'

# Session summarizer (no DB needed)
npx talonctl run-subagent --name session-summarizer --input '{"transcript": "User: hello\nAssistant: hi"}'

# memory-retriever and memory-groomer require a running daemon (they need DB access)
```

## Creating a Custom Sub-Agent

1. Create a directory under `subagents/` (in cwd or dataDir) with a `subagent.yaml` manifest
2. Write an `index.ts` (dev) or `index.js` (production) with an exported `run(ctx, input)` function returning `Result<SubAgentResult, SubAgentError>`
3. Add prompt fragments in `prompts/` (numbered for ordering: `01-system.md`, `02-examples.md`)
4. Declare required capabilities in the manifest — the daemon validates these against the persona at invocation time
5. Optionally add `requiresEnv` to the manifest — the loader skips the sub-agent if any listed env vars are missing (useful for provider-specific API keys)
6. Test with `talonctl run-subagent --name your-agent --input '{}'`

Custom sub-agents override built-in ones if they share the same name (dataDir takes precedence over cwd, which takes precedence over built-in).
