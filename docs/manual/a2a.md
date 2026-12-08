# Multi-Agent Collaboration

Talon's data model supports supervisor/worker patterns via `parent_run_id` in the `runs` table. Full multi-agent collaboration (provider runtime subagent/Task tool support) is planned in TASK-054.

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
