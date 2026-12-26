# Security Model

Talon applies capability-based access control to its [host tools](host-tools.md) and records
side effects in its audit log. That limits what Talon exposes through its MCP
bridge; it does not sandbox a provider runtime or make an external model or
MCP server safe by itself. Docker container isolation for agent sandboxing is
planned as an additional layer.

## Provider-native tools

Besides Talon's host tools, each provider runtime brings its own shell and
filesystem tools: Claude Code's Bash/Read/Write/Glob/Grep, Gemini CLI's core
tools, Codex CLI's shell, and the openai-compatible wrapper's Mastra workspace
tools (`list_files`, `read_file`, `grep`, `execute_command`). They run on the
host as the daemon's Unix user. The thread workspace is their *starting*
directory, not a boundary, so they can reach other threads' workspaces, the
SQLite database, channel auth state and `.env`.

**Terminal token = persona choice.** `talonctl chat --persona <name>` lets anyone holding the terminal token pick any persona, including one with `nativeTools: true`, for a `--client-id`. Treat the terminal token like a credential for every persona it can name, not just the channel default. The selection is audit-logged (`terminal.persona`); the token never is.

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

## Host-Tools MCP Bridge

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

## Capability System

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

## Database Query Isolation

Agents can query the database via the `db.query` tool, but are constrained by five independent security layers:

| Layer                     | Mechanism                                                                   | What it prevents                                              |
| ------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1. Regex pre-check        | Rejects non-SELECT statements and forbidden keywords (INSERT, DROP, etc.)   | Write operations via SQL                                      |
| 2. Table whitelist        | Only 4 approved tables (`memory_items`, `schedules`, `messages`, `threads`) | Access to sensitive tables (personas, audit_log, queue_items) |
| 3. Thread/persona scoping | Auto-injects `WHERE thread_id = ? AND persona_id = ?` clauses (a schedule run: its own thread and its same-persona origin chat) | Cross-tenant data leakage between personas or threads         |
| 4. Row limit              | Hard cap at 1,000 rows per query                                            | Resource exhaustion via large result sets                     |
| 5. Read-only connection   | Separate SQLite connection opened with `{ readonly: true }`                 | Any write operation, even if all other layers are bypassed    |

Complex SQL patterns (UNION, subqueries, CTEs, INTERSECT, EXCEPT) are rejected to prevent whitelist bypass via query composition. User-supplied WHERE conditions are wrapped in parentheses to prevent OR-based scoping escapes.

## Secrets Management

- Credentials use `${ENV_VAR}` references in `talond.yaml` and MCP `headers` / `env` fields — never hardcoded
- Environment variables loaded from `.env` file at startup
- Keep secret-bearing fields environment-backed; `config-show` is not a
  universal redaction boundary, so do not paste its output
- `talonctl env-check` audits config and MCP references without printing values

## `requireApproval` configuration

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
of a persona until their policy is implemented and verified. The one exception
is `script.run`, which asks you in the chat before a run that the agent starts.
