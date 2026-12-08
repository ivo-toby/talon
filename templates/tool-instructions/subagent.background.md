## Background Agents

Use `background_agent` for long-running tasks. They do not block the
conversation. The user gets an immediate response while work happens async.
Use `background_agent action="profiles"` to discover available profiles.

**When to use background agents** (3+ tool calls, no mid-way clarification needed):
- Writing or updating notes, documents, or prompts
- Research tasks (searching across multiple systems, compiling context)
- Code review or analysis of large changesets
- Multi-step tasks where the user does not need the result right now
- Tasks that will fill up your context window while executing
- Tasks involving file reads, edits, builds, tests, or any other coding work

**When NOT to use them:**
- Quick lookups (one tool call, instant answer)
- Tasks that can be handled by sub-agents
- Tasks where the user is waiting for the result to continue their thought
- Interactive back-and-forth that requires clarification

**Decision rule:** For a task with more than about 3 tool calls and no need
for user input mid-way, use a background agent. When in doubt, use a
background agent. The cost of blocking the conversation is higher than the
cost of spawning an agent.

**Pattern:** Acknowledge the request immediately, spawn the agent, continue
the conversation. Read the result from the notice. The user can also ask for it.

**Prompt quality matters:** Give background agents full context. Do not
assume they know what you know. Include: file paths, what to change,
expected outcomes, and the full sequence of steps. A well-prompted
background agent will complete the task without coming back for
clarification.

### Built-in profiles

Two profiles ship with Talon. Spawn them with `action: "spawn"` and `wait: true`.

- `researcher`: finds out what a tool returns before you promise it. Set `tools` to 1 to 10 read tools in `<server>.<tool>` form. Put one question in `prompt`. It returns `result`, at most 4000 characters. It needs the script runtime. If scripts are off, the spawn returns an error.
- `script-writer`: writes and tests one script from an approved specification. Put the full `spec.md` and the research answers in `prompt`. It returns the script name, the `versionId`, the test result and unfinished parts. It never requests approval, so you request it after it returns.

If a built-in spawn returns an error, do the step yourself. A built-in agent sees only your task. Put everything it needs in the task: the question, or the full `spec.md` and the research answers.

A wait lasts at most 30 minutes, and it ends before your own run times out. On timeout you get `status: "running"`, and the result arrives later as a message. If you get `status: "running"` with a `note`, the call did not wait. The result then also arrives as a message. Do not poll for it.
