# Personas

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

## Persona templates

Default system prompt templates live in `templates/<name>/system.md` and are safe to commit. The `personas/` directory is gitignored — personal prompts stay local.

When creating a persona, `add-persona` checks `templates/<name>/system.md` first. If a named template exists it is copied to `personas/<name>/system.md`; otherwise a generic starter prompt is generated. Existing files are never overwritten — your customisations are safe.

## What `add-persona` creates

`npx talonctl add-persona --name assistant` scaffolds:

```text
personas/assistant/
  system.md
  personality/01-tone.md
  prompts/memory-grooming.md
```

It also adds the persona to `talond.yaml` with the default allow-list labels `memory.access:thread`, `net.http:egress` and `schedule.manage:own`. It always writes `nativeTools` explicitly: `false`, or `true` when you pass `--native-tools`. If you pass `--description`, Talon writes that description into the `system.md` frontmatter. Background-agent profile discovery later returns it.

## Native tools

`nativeTools: false` is the default: the persona gets no shell or file access on the host. Set `nativeTools: true` only for a persona that must run commands or edit files on this machine and that only trusted people talk to. With native tools off, the persona keeps its Talon host tools (per `capabilities`), configured MCP servers and provider web search, so you can still give it one folder through a filesystem MCP server. See [Security](security.md#provider-native-tools) for the full rules.

Every provider runtime brings its own shell and file tools. They run on the host with the daemon's full authority, and the thread folder is only where they start, not a boundary. They can reach other conversations, the database, channel tokens, `talond.yaml` and the persona's own prompts. Running Talon in Docker protects the host, not Talon: a shell inside the Talon container can still read its database, `.env`, tokens and config.

## System prompt, personality files and prompt files

`systemPromptFile` points to the main prompt file. The loader also reads:

- `personality/*.md` next to the system prompt, appended in alphabetical order.
- `prompts/*.md` next to the system prompt, indexed by file name for the `promptFile` of a schedule.

A schedule with `promptFile: memory-grooming` resolves `personas/<name>/prompts/memory-grooming.md`.

### Where prompt content belongs

`system.md` and each file in `personality/` go into the system prompt on each run. A skill adds only its name and description until the agent calls `skill_load`. Use this table from top to bottom and stop at the first row that fits.

| Content | Place |
|---|---|
| Identity, tone, user preferences, privacy and safety rules | `system.md` or a personality file |
| Knowledge or a procedure that only some tasks need | Skill of the same persona |
| Work that needs a different model, different capabilities or mounts, or that runs in parallel or in the background | Separate persona |
| One step with fixed input and fixed output | Sub-agent |

A separate persona costs a handoff and a model call, and it sees only the `message` of the `persona_send` call. A background agent without a `profile` gets the full prompt of the persona that owns the thread, so a lean persona as profile keeps background agents small.

The `optimize-personas` skill in `.claude/skills/` and `.agents/skills/` audits a setup that has real usage. It measures the always-loaded files, reads run counts from the database, and proposes moves that you approve one at a time.

## Capability Labels

Each label maps to a host tool. The [host tools reference](host-tools.md) describes the tools.

Tools are gated by scoped capability labels. Anything not listed in a persona's
capability configuration is denied by default. Today, tools listed in either
`allow` or `requireApproval` are exposed to the provider runtime. The latter
field is reserved for bridge-level approval enforcement; it does not currently
prompt a user or block execution. The one exception is `script.run`: in
`requireApproval`, it asks the user in the chat before each run that the agent
starts. See [Scripts](scripts.md#scripts).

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

## Capability Resolution

When an agent requests a tool:

```mermaid
flowchart LR
    A[Tool request] --> B{In persona's<br/>capability configuration?}
    B -->|not listed| C[Reject]
    B -->|allow or requireApproval| D[Expose tool to provider runtime]
```

## Skills, sub-agents and background profiles

- `skills` lists skill names. Talon loads skill directories from `./skills/<name>` and `<dataDir>/skills/<name>`. The persona sees only the skill index until the agent calls `skill_load`. A skill is usable only if every `requiredCapabilities` label is in the persona's combined `allow` and `requireApproval` set. See [Skills and MCP](skills-and-mcp.md).
- `subagents` is an allow-list of sub-agent names that the persona can invoke through `subagent_invoke`. The built-in sub-agents are `session-summarizer`, `memory-retriever`, `memory-groomer` and `file-searcher`. See [Sub-agents](sub-agents.md).
- Any loaded persona can act as a background-agent profile. When a foreground agent calls `background_agent` with `action: "profiles"`, Talon returns the persona names plus the description from each persona's `system.md` frontmatter. See [Background agents](background-agents.md).

## Bindings

Bindings route a channel to a persona. Manage them in `talond.yaml` or with the CLI:

```bash
npx talonctl bind --persona assistant --channel my-telegram
npx talonctl unbind --persona assistant --channel my-telegram
```

The first binding on a channel becomes the default binding automatically.

### Binding one conversation

A binding with `thread` routes a single conversation to a persona instead of the whole channel. It wins over the channel's default binding. The typical use is one persona per topic of a Telegram forum group:

```yaml
bindings:
  - persona: assistant
    channel: my-telegram
    isDefault: true
  - persona: groceries
    channel: my-telegram
    thread: '-1004452318413:42'
```

```bash
npx talonctl bind --persona groceries --channel my-telegram --thread '-1004452318413:42'
npx talonctl unbind --persona groceries --channel my-telegram --thread '-1004452318413:42'
```

- `thread` is the channel's own thread ID. For Telegram, send `/chatid` in the chat or topic and use the `Talon thread` value. Always quote it in YAML.
- Thread bindings are applied when talond starts. The thread is created if the conversation has not sent a message yet.
- Removing the entry returns the conversation to the default persona at the next start.
- A thread binding is never a channel default, and a conversation can have one persona.

See [Telegram topic workspaces](telegram-topics.md) for the full setup.

## Mounts

If a persona needs sandbox file access, use `mounts`:

```yaml
personas:
  - name: coder
    mounts:
      - source: /srv/repos/project-a
        target: /workspace/project-a
        mode: rw
```

`source` and `target` are required. `mode` defaults to `ro`. Fields are in the [config reference](config-reference.md#personasmounts).

## Tips

- **One persona per use case, not per channel.** A binding is a routing rule. Bind `assistant` to both Telegram and the terminal, and `researcher` to Slack only. The same idea works inside one Telegram group: turn on topics and bind a persona to a topic with `thread`.
- **Grant the fewest capabilities.** Use `channel.send:my-telegram` instead of `channel.send:*` unless the persona must send to several channels. Grant `db.query:own` only to personas that need it. A small allow-list keeps the audit log meaningful. Note that `requireApproval` does not yet prompt a user (see Capability Labels above).
- **Let the agent react instead of reply.** With `channel.react:*`, a persona can put a thumbs-up on "remember I have the dentist tomorrow" and end its turn with `NO_REPLY`. A reaction you put on one of its messages reaches it as a message, so reacting to "Shall I book it?" counts as a yes. Turn that off per connector with `inboundReactions: false`.
- **Keep the system prompt focused.** It goes into every turn. About 200 to 400 words is enough for the role and tone, the tools and when to use them, hard limits, and formatting. Put long examples and edge cases in skills, which load on demand.
- **Use `showToolCalls` to debug.** Set `showToolCalls: true` on a channel to see each tool call as a short message. Turn it off afterwards, because it is noisy.
- **Test persona changes on the terminal channel.** Bind the persona to a `terminal` channel and run `talonctl chat` before you connect a production bot.
