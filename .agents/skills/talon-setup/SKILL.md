---
name: talon.setup
description: |
  Use when setting up Talon for the first time, adding channels or personas to an
  existing config, or running validation. Also use when the user says "configure
  talon", "add a channel", "add a persona", "add provider", "set up the daemon",
  "add schedule", or "configure providers".
triggers:
  - "setup talon"
  - "configure talon"
  - "talon setup"
  - "add channel"
  - "add persona"
  - "add provider"
  - "set up the daemon"
  - "configure providers"
  - "add schedule"
---

# Talon setup skill

Guide the user through setting up and configuring Talon interactively. This is a
conversational wizard. Ask one question at a time, act on the answer, move on.

## Core principles

- **One question at a time.** Never dump a wall of questions.
- **Detect state first.** Skip steps that are already done.
- **Use talonctl commands.** Never edit talond.yaml directly except system prompts and task prompts.
- **No secrets.** Never ask for or write actual tokens. Use `${ENV_VAR}` references in config and MCP `headers` / `env` values only.
- **Inspect locally.** Keep secret-bearing fields environment-backed. Do not treat `config-show` as a universal redaction boundary and do not paste its output.
- **Show what you do.** When running commands, show the output.

## References

Read a reference file only when the step or the question needs it. The files are in `references/` next to this file.

| File | Read it for |
|---|---|
| `references/commands.md` | The full list of `talonctl` commands, the `config-show` warning, and the skill formats for `add-skill` |
| `references/providers.md` | Step 3, adding or changing a provider (including OpenAI-compatible endpoints), and subscription-backed sub-agents |
| `references/personas.md` | Step 5, and where prompt content belongs |
| `references/capabilities.md` | Step 5b, or changing what a persona can do, including `nativeTools` |
| `references/images.md` | A persona that must discuss uploaded images |
| `references/scripts.md` | Scripts, Docker host safety, rootless Docker, and the host-safety warnings in the log |
| `references/schedules.md` | Step 6, or adding a scheduled task |
| `references/mcp-auth.md` | An MCP server that needs a token, credentials or OAuth (`auth-mcp`) |
| `references/mcp-limits.md` | An MCP server with large results or slow calls |
| `references/shared-memory.md` | Several personas that must share knowledge |
| `references/context-budget.md` | `contextManagement`, or a context-budget warning at startup |
| `references/voice.md` | The opt-in browser voice UI (`voice` config block) |

## State detection

Before starting, check the current state:

```
Check these files/directories:
- talond.yaml              → config exists?
- node_modules/            → dependencies installed?
- dist/                    → project built?
- data/                    → data directory exists?
- data/talond.sqlite       → database initialized?
- .env                     → env file with secrets?
```

### Entry points

| State | Action |
|-------|--------|
| No `talond.yaml` | Full flow from step 1 |
| Config exists, no providers configured | Skip to provider setup |
| Config exists, no channels | Skip to channel configuration |
| Config exists, has channels and personas | Show menu |

### Returning user menu

If setup is already complete, present:

```
What would you like to do?
  a) Add or configure a provider (Claude Code, Gemini CLI, OpenAI-compatible)
  b) Add a channel
  c) Add a persona
  d) Add a skill to a persona
  e) Add or manage scheduled tasks
  f) Bind/unbind persona to channel
  g) Run validation (doctor)
  h) Show current config summary
  i) Test a provider
  j) Check environment variables
  k) Optimize personas (move prompt content to skills or other personas)
  l) Set up scripts, or check Docker host safety
  m) Add or authorize an MCP server
  n) Set up browser voice
```

For option k, invoke the `/optimize-personas` skill. For option l, follow `references/scripts.md`. For option m, follow `references/mcp-auth.md`, and `references/mcp-limits.md` for large or slow servers. For option n, follow `references/voice.md`.

## Full setup flow

### Step 1: Prerequisites

Check each prerequisite. Report status. Fix what can be fixed automatically.

```
1. Node.js >= 22          → check `node --version`
2. Dependencies installed → check node_modules/, run `npm install` if not
3. Project built          → check dist/, run `npm run build` if not
4. AI provider available  → an OpenAI-compatible endpoint needs only a base URL (and an API key if it wants one);
                            the CLI providers need an install: `claude --version`, `codex --version`, `gemini --version`
```

For provider binaries not on PATH, ask for the full path (e.g. `/home/user/.npm-global/bin/gemini`).

At least one provider must be available. The CLI providers need an install and a login. Check each one the user wants:

- **OpenAI-compatible endpoint** (hosted API, Ollama, vLLM, Groq, oMLX): no binary. Ask for the base URL. If the endpoint needs a key, ask for the name of the env var that holds it, never the key. See `references/providers.md`.
- **Claude Code**: `claude --version`. Auth: `claude auth login` or valid Anthropic API key.
- **Gemini CLI**: `gemini --version`. Auth: run `gemini` once interactively for OAuth, or set `GEMINI_API_KEY`.

If no provider is installed and no endpoint is available, stop and explain how to install at least one.

### Step 2: Bootstrap

Skip if `talond.yaml` already exists.

Run: `npx talonctl setup`

This creates directories, generates default config, runs migrations, validates.

### Step 3: Provider configuration

Ask which AI providers the user wants, add and test each one. Follow `references/providers.md`.

### Step 4: Channel configuration

Ask: **"Which channel do you want to connect first?"**

```
a) Telegram
b) Slack
c) Discord
d) WhatsApp
e) Email
f) Terminal (for CLI chat)
g) Skip for now
```

Invoke the matching per-channel skill for the full setup walkthrough:

| Channel | Skill to invoke |
|---------|----------------|
| Telegram | `/add-telegram` |
| Slack | `/add-slack` |
| Discord | `/add-discord` |
| WhatsApp | `/add-whatsapp` |
| Email | `/add-email` |
| Terminal | `/add-terminal` |

Each skill handles: bot/app creation, credentials, config, env vars, verification, and troubleshooting.

**Telegram topic workspace.** If the user wants one Telegram group with a separate conversation per topic (and optionally a different persona per topic), run the **Topic Workspace (forum group)** flow in `/add-telegram` after the basic Telegram setup works. It finds the group ID with the `/chatid` command, writes `allowGroupChats`, `allowedChatIds` and the per-chat `chats` block, and binds personas to topics with `npx talonctl bind --thread`. Its last step moves or copies the memory and history of an existing conversation into a topic with `npx talonctl move-context`.

**Moving a conversation.** To carry memory and history from one conversation to another outside that flow (any channel, not only Telegram), use `npx talonctl move-context --channel <channel> --from <source ID> --to <target ID>`. Always run it with `--dry-run` first and show the user the preview. `--copy` keeps the source; without it the source is emptied. `npx talonctl list-threads --channel <channel>` lists the IDs.

Ask: **"Add another channel?"** Loop until done.

### Step 5: Persona configuration

Create each persona, write its system prompt with the user, and bind it to channels. Follow `references/personas.md`.

### Step 5b: Capability configuration

Show and adjust the capabilities of each persona. Follow `references/capabilities.md`. If a persona must discuss images, also follow `references/images.md`.

### Step 5c: Scripts

Ask: **"Do you want agents to write scripts for fixed routines?"** If yes, follow `references/scripts.md`. It starts with where Talon runs, because access to a rootful Docker socket is root on the host. Never enable scripts without that conversation.

### Step 5d: Browser voice (optional)

Ask: **"Do you want to enable the opt-in browser voice UI?"** Leave it disabled unless the user explicitly opts in. If yes, follow `references/voice.md`.

### Step 6: Scheduled tasks

Ask: **"Do you want to set up scheduled tasks?"** If yes, follow `references/schedules.md`. Always recommend memory grooming.

### Step 7: Database setup

Run: `npx talonctl migrate --config talond.yaml`

### Step 8: Validation

Run: `npx talonctl doctor --config talond.yaml`

For failures, provide specific remediation steps.

### Step 9: Environment check

Run: `npx talonctl env-check`

Show which env vars are missing. Tell the user to add them to `.env`.

### Step 10: Provider verification

Test every configured provider one more time:

```bash
npx talonctl test-provider --name claude-code
npx talonctl test-provider --name gemini-cli
npx talonctl test-provider --name <openai-compatible-alias>
```

Only declare setup complete if at least one provider passes.

### Step 11: Systemd service (Linux only)

Ask: **"Want to install talond as a systemd service?"**

If yes, tell the user to run:
```bash
sudo ./deploy/install-service.sh --user $(whoami) --dir $(pwd)
```

### Step 12: Summary

Run these to build the summary:
```bash
npx talonctl list-providers
npx talonctl list-channels
npx talonctl list-personas
npx talonctl list-schedules
npx talonctl env-check
```

Print results and instructions to start the daemon:

```bash
node dist/index.js          # foreground with logs
# or if systemd service is installed:
sudo systemctl start talond
```

## Rules

1. **Never write actual secrets.** Only `${ENV_VAR}` placeholders in config files and in MCP `headers` / `env` fields.
2. **Use talonctl commands for all config mutations.** Exceptions: system prompt files, task prompt files, `.env`, and these parts of `talond.yaml`, which no `talonctl` command writes: the `scripts` section (`references/scripts.md`), the `voice` and `auth` blocks (`references/voice.md`), a persona's `subagents` list (`references/images.md`), and `subagentCli` / `subagentSandbox` (`references/providers.md`). Ask the user before each manual edit. Narrow exception: the two numeric keys `timeoutMs` / `toolOutputCap` under `config` in an existing MCP server JSON (`skills/<skill>/mcp/<server>.json`) may be edited manually — no other manual MCP JSON or config edits.
3. **One question per message.** Do not batch questions.
4. **Show command output.** Let the user see what happened.
5. **Don't start the daemon.** Setup only. The user starts it themselves.
6. **Validate at the end.** Always run doctor, env-check, and test-provider before declaring setup complete.
7. **Test providers.** After any provider change, run `test-provider` to verify.
