# Built-in background agents: researcher and script-writer

Status: design, 2026-12-07. Approach 1 approved by the user. Built on branch `feat/talon-scripts`.

## Intent

The main agent of a persona must stay an orchestrator with a small context window. It talks with the user, decides what to do, and hands heavy work to background agents that return only their result.

On 2026-12-07 three script-authoring runs on talon-vm used a window of 131,072 tokens. Two runs used `inkling-2-mini-sq-20` and one used `qwen4-35b-a3b-131k`. They ended at 126,359, 126,582 and 126,385 input tokens. The two inkling runs stopped with an empty reply. The qwen4 run finished with less than 5k tokens left. Langfuse traces of these runs show where the tokens went:

- A fresh first step was 97,945 tokens. The system prompt held 72,279 characters. The prompt held 23,835 characters, and 18,522 of them were the observation log. Host tool schemas held 18,105 characters. MCP tool schemas from seven servers held 106,535 characters. Most of this has nothing to do with writing a script.
- The authoring work itself added about 28k tokens: the guide, tool schemas, `show` output, mail samples, test output and every `save`, which sends all files again (11,000 to 13,000 characters each).

Two built-in background agent types fix both parts. A researcher answers one question about one or more tools in its own small context. A script-writer writes and tests a script from an approved specification in its own small context. The main agent only sees their answers.

The flow for the mail-triage example:

1. The main agent talks with the user until the idea is clear.
2. The main agent knows the tool names and descriptions, but not what the tools return. For each tool that matters, it starts a researcher with one question, for example: "If I call `google-workspace.search_gmail_messages`, do I get JSON back, and what is its shape?"
3. The answers come back. The main agent writes the specification and shows it to the user.
4. After the user's yes, the main agent starts a script-writer with the specification and the research answers. The writer saves and tests the script and returns its name, version and test result.

## Goals

- Talon ships two background agent types, `researcher` and `script-writer`, available to every persona that has `subagent.background`. The operator does not define them in `talond.yaml`.
- A built-in agent gets no persona text. It gets a short prompt of its own, the task, and only the tools it needs.
- A researcher inherits from the caller only the MCP servers of the tools named in the spawn, narrowed to those tools.
- The caller can wait for the result inside the same run. The result that enters the caller's context is bounded.
- A built-in agent never has more rights than the persona that starts it.

## Non-goals

- Routing every MCP tool call of the main agent through a background agent. The user and Claude agreed to measure first. See "Later".
- Changing the existing persona profiles of `background_agent`. They keep working as they do.
- New providers or a new agent loop. Built-in agents run through the existing background agent process and provider strategies.

## Anti-goals

- A researcher must never change anything. It can call only tools that are classified `read`. A researcher that sends a mail "to test the tool" is a failure. The correctness of its answer does not change that.
- A built-in agent must not widen rights. If the caller cannot use a tool or capability, the built-in agent cannot use it either.
- The raw output of a researcher's tool calls must not reach the caller's context. Only the researcher's answer does.
- The script-writer must not request approval or run a script live. The main agent decides that with the user.

## Constraints (from the code)

- `background_agent` (`src/tools/host-tools/background-agent.ts`) has five actions: `spawn`, `status`, `cancel`, `result` and `profiles`. The spawn arguments are `prompt`, `provider`, `profile`, `workingDirectory`, `timeoutMinutes` and `sandbox`. A `profile` is a persona name from `talond.yaml`. The spawned run takes the profile's persona text, skills, MCP servers and capabilities (lines 149-156 and 228-380). The code notes that any persona with `subagent.background` can use any profile.
- `BackgroundAgentManager.spawn` (`src/subagents/background/background-agent-manager.ts:186`) returns a task id and does not wait. `handleCompletion` stores the output, cut at `MAX_STORED_OUTPUT` (100 KiB). `enqueueNotification` puts a notification and a message in the queue of the caller's thread (lines 784-840). The message holds a summary of at most 500 characters. The message starts a new run of the main agent.
- `buildSystemPrompt` (line 1102) puts the persona prompt first, then tool instructions, channel context, time context, task context and the fixed background instructions.
- `buildWorkerMcpServers` (line ~900) passes the host-tool allowlist to the host tools server through `TALOND_ALLOWED_TOOLS`. MCP server definitions support `allowedTools` per server.
- Host tool calls have per-tool timeouts in `src/tools/tool-timeouts.ts`. `persona_send` already waits up to 30 minutes (`PERSONA_TASK_WAIT_MAX_MS`). `script.manage` and `script.run` have 11 minutes.
- The read/write class of an MCP tool comes from `classify` in `src/scripts/providers/mcp.ts:115-119`: the operator's `scripts.toolClasses` entry first, then the MCP annotation `readOnlyHint: true` means read, and everything else is write.
- Script ownership is per persona (`script.manage:own`). Approval messages and `/code` resolve through the thread of a script version.
- The ponytail skill (https://github.com/DietrichGebert/ponytail, `skills/ponytail/SKILL.md`, MIT, 3,496 characters) is coding guidance only. It also asks for a closing line on what was skipped and what risks remain, which suits a writer's final report.

## Approaches

1. Extend `background_agent` with built-in profiles (chosen). Talon ships `researcher` and `script-writer` as profiles with their own prompt and tool rules. `spawn` gets a `wait` option and a `tools` list. Everything else (process per agent, providers, task records, cancel, Langfuse, thread binding) stays. Cost: each agent starts its own process and its own MCP servers, which takes seconds for `uvx` servers.
2. Extend the in-process sub-agents (`generateText`) with a tool loop and MCP clients. This gives a faster start and a typed result. But it adds a second agent loop next to the Mastra loop and runs MCP tools inside the daemon process. The capability checks must also be built again.
3. Configuration only: two personas in `talond.yaml` plus instructions in the main persona. No code, but not built in, no inheritance from the caller, no per-spawn tool narrowing, and no waiting.

The user picked approach 1 as the durable option.

## Design

### Built-in profiles

Talon ships the profiles in `templates/background-profiles/<name>/`, one directory per profile with:

- `profile.yaml`: the name and description of the profile, and its result limit. It also lists the host tools and the built-in skills that the profile gets. The field `inherit` (`named-tools` or `none`) sets which MCP servers of the caller it gets.
- `prompt.md`: the system prompt of the agent.

The two profiles:

| Profile | Host tools | MCP servers | Skills | Result limit |
| --- | --- | --- | --- | --- |
| `researcher` | none | the caller's servers of the tools in `tools`, narrowed to those tools, read tools only | none | 4,000 characters |
| `script-writer` | `script_manage` (actions other than `request_approval`), `fetch_tool_output` | none | `ponytail` (bundled) | 4,000 characters |

The names of built-in profiles are reserved. A persona in `talond.yaml` with the same name fails the configuration load with a message that names the conflict. `background_agent` action `profiles` lists the built-in profiles with their description next to the persona profiles.

### Provider

Built-in agents run only on a background provider of type `openai-compatible`. Only that provider enforces `allowedTools` per MCP server, and only its agent loop has `fetch_tool_output`. Claude Code, Gemini CLI and Codex CLI show every tool of a server (`src/providers/mcp-allowed-tools-support.ts`), so a researcher there can call write tools. If the background provider of the caller is of another type, the spawn fails. The error names the provider and says that built-in agents need an openai-compatible background provider. Support for the other providers is a later step (issue #363, a filtering MCP proxy).

The schema default of `backgroundAgent.defaultProvider` changes from `claude-code` to `openai-compatible`. The user decided that openai-compatible is the focus and that the other providers are optional. The setup skills and `config/talond.example.yaml` follow.

### Identity and rights

A built-in agent runs as the caller's persona: the same persona id, provider rules (`backgroundProvider`, `backgroundModel` or the defaults), thread and channel. Only its system prompt and tool set differ. So a script that the writer saves belongs to the caller's persona, and approval and `/code` work in the caller's chat as they do today.

Its rights are the intersection of what the profile needs and what the caller has:

- `researcher` needs the caller to allow every tool in `tools`. A tool that is not `read` per `classify` is refused before the spawn, with the tool name in the error.
- `script-writer` needs the caller to have `script.manage`. Without it the spawn fails.
- Native tools are always off for built-in agents.

### Spawn arguments

`background_agent` `spawn` gets two new arguments:

- `wait` (boolean, default false). When true, the call returns when the task ends, with the result. The wait is bounded by `timeoutMinutes` and by a hard maximum of 30 minutes, the same as `persona_send`. On timeout the call returns the task id and status `running`, and the result arrives later as today.
- `tools` (list of up to 10 MCP tool names). Required for `researcher`, not allowed for `script-writer` and persona profiles. The contract is the script form `<server>.<tool>`. `classify` and `scripts.toolClasses` use the same key. The main provider and the background provider show MCP tools under different names, so a native name is not a stable contract. Talon also accepts a native name of the caller's provider, for example `mcp__server__tool`. If it maps to exactly one server and tool, Talon turns it into the script form. A name that maps to no tool or to more than one tool fails the spawn, and the error names the tool.

The waiting result has this shape:

```json
{ "taskId": "…", "status": "completed", "result": "…", "cut": false }
```

`result` is the agent's final text, cut at the profile's result limit. `cut` says whether it was cut. The full output stays available through action `result`. If the caller waited for the result, Talon does not enqueue the completion message. So the main agent does not get the same result twice.

### What a built-in agent gets in its prompt

A built-in agent gets its profile prompt, the time context and the task. It does not get the thread context: no recent messages, no memory and no observation log. It also does not get the channel context, the persona roster or the tool instructions of the persona. The prompt of the main agent carries everything that the task needs. The tool instruction of `background_agent` says so. `buildSystemPrompt` gets a second path for built-in profiles.

### Concurrency

Built-in agents count against `backgroundAgent.maxConcurrent`, like other background tasks. If the limit is reached, a spawn with `wait: true` does not fail. It waits for a free slot inside the same wait bound, and the waiting time counts against that bound. A spawn without `wait` keeps today's behavior and fails at once.

### Researcher

The prompt tells the agent to:

- answer only the question it got,
- call the named tools with harmless, small requests (few items, short time range),
- report the shape of the output (field names, types, nesting, which fields can be empty), with one shortened example value per field,
- never copy whole tool output or message bodies into the answer,
- if a tool failed or returned something unexpected, say so plainly.

### Script-writer

The prompt tells the agent to:

- read the guide (`script_manage` `guide`) and the tool schemas it needs (`tools` with `names`),
- write `spec.md` as given in the task without changing it,
- write the script, tests and manifest to the specification and the research answers,
- save and test until the tests pass or it is stuck,
- return the script name, the version, the test result and the parts of the task that it did not finish, in that order.

The bundled `ponytail` skill is loaded eagerly. The license and source are recorded in the skill directory.

### Guidance for the main agent

The tool instruction of `background_agent` gets one paragraph on the pattern: use `researcher` with `wait: true` to learn what a tool returns before you promise it, and `script-writer` with `wait: true` after the user approved the specification. The authoring guide (`templates/script-authoring.md`, limit 8,000 characters) changes its steps: research the tools with `researcher`, settle the specification with the user, hand it to `script-writer`, then `request_approval`.

### Messages while waiting

While the main agent waits, the run is inside one tool call. Messages from the user go to the steering inbox of the run as today and join the conversation after the tool call returns. If the user sends a stop command, the caller's run is cancelled, and Talon cancels the background tasks it waits for.

The run can also end without a stop: it finishes, it hits its query timeout, or it fails. Then the wait ends, but the task keeps running. Its completion message goes to the thread as for a task nobody waited for. The bridge fires a separate detach signal for this case when the runner unregisters the run.

Two more limits keep a waited result deliverable:

- The wait ends 30 seconds before the caller run's query timeout. The runner registers the run's deadline with the bridge. With less than 30 seconds left, the spawn does not wait.
- Only a main agent on `openai-compatible` waits. Its MCP client applies the long host tool timeout. For other main agents `wait: true` acts as `wait: false`, and the result has a `note` that says so.

A stop or end of the run during the slot wait starts nothing.

### Observability

Each built-in agent run is a child trace of the caller's run in Langfuse, through the existing `traceparent`. The task record stores the profile name.

## Later

After the two profiles run, measure again with Langfuse: the base of the main agent, the tokens per researcher, and how often the main agent still calls MCP tools directly. If MCP schemas are still the largest part of the main agent's base, consider a catalog for the main agent. The catalog holds tool names and one-line descriptions, and the agent fetches the full schema on demand.

## What is left to the builder

- Whether the Mastra loop runs several tool calls of one step at the same time. If it does not, several researchers started in one step run one after the other. Measure it and record the result in the README.
- How `buildSystemPrompt` takes a profile prompt instead of a persona prompt.
- The exact tool instruction text, within the 400-character limit for tool instructions.
- Tests, README, CLAUDE.md and the setup skills, as the project rules require.

## Calls Claude made (to check)

- Built-in agents run as the caller's persona, so script ownership and approval need no change.
- A researcher calls only tools classified `read`, with the same rule as scripts.
- Result limit of 4,000 characters for both profiles.
- Reserved profile names: a persona with the same name fails the configuration load.
- When the caller waited, no completion message is enqueued.
- A built-in agent gets no thread context, channel context or persona roster. The main agent writes a complete task.
- `tools` uses the script form `<server>.<tool>`. If a native name of the caller's provider maps to one tool, Talon accepts it.
- A waited spawn waits for a free slot under `maxConcurrent`. It does not fail at once.
- On a background provider of another type than `openai-compatible`, a built-in spawn fails.
- The script-writer cannot request approval. The main agent does that.
- `tools` holds at most 10 tool names.
