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

## Capability Labels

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
