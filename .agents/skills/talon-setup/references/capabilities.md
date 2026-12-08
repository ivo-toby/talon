# Capability configuration

Read this file for step 5b of the setup flow, or when the user changes what a persona can do. Image handling is in `images.md`. Scripts and host safety are in `scripts.md`.

After creating a persona, show what capabilities it has and what's available.

1. Run: `npx talonctl set-capabilities --persona <name> --show`
2. Run: `npx talonctl list-capabilities`
3. Explain: "Your persona was created with sensible defaults: memory access, HTTP requests,
   and schedule management. Here are all available capabilities."
4. Ask: **"Want to adjust capabilities for {name}?"**

If yes, help the user decide which to add or remove:

- For agents that should message other channels: `npx talonctl set-capabilities --persona <name> --add "channel.send:*"`
- For agents that should react with emoji on Telegram or WhatsApp (👍 instead of a written "understood"): `npx talonctl set-capabilities --persona <name> --add "channel.react:*"`
- For agents that need database access: `npx talonctl set-capabilities --persona <name> --add "db.query:own"`
- For agents that must run commands or edit files on this machine (coding, home automation): set `nativeTools: true` on the persona in `talond.yaml` (or create it with `npx talonctl add-persona --native-tools`). It is off by default because those tools have the daemon's full host access; only enable it for personas that only trusted people talk to. `codex-cli` personas always need it. If scripts are on, also read **Personas with nativeTools** in `scripts.md`
- For agents that delegate to other personas: `npx talonctl set-capabilities --persona <name> --add "persona.send:<target-persona>"` (one label per allowed target, so the persona can only delegate to those; `persona.send:*` allows any persona). The same label also grants `persona_list`, `persona_task_status` and `persona_task_cancel`. An unknown target name only logs a warning at startup
- For agents that write scripts for routines (needs the `scripts` section, see `scripts.md`): `npx talonctl set-capabilities --persona <name> --add "script.manage:own"`. To run approved scripts, also add `script.run:*` or `script.run:<script-name>`. If the user must approve each run that the agent starts, put the `script.run` label in `requireApproval` in `talond.yaml` and not in `allow`. Do not give these labels to a persona with `nativeTools: true`: that agent can change the database and the script files, so the approval is not a security boundary for it. Talon logs a warning at startup for this combination
- For agents that run background tasks: `npx talonctl set-capabilities --persona <name> --add "subagent.background"`
- For agents that invoke sub-agents: `npx talonctl set-capabilities --persona <name> --add "subagent.invoke"`
- For agents that should discuss uploaded images: `npx talonctl set-capabilities --persona <name> --add "subagent.invoke:*"` — plus `vision` in that persona's `subagents` list; see `images.md`

Repeat for each persona.
