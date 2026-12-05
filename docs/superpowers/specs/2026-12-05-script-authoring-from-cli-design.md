# Script authoring from the CLI

Status: proposed design, 2026-12-05. Not approved. Nothing in this document is built.

## Intent

Today only a chat agent can write a Talon script, with the `script_manage` host tool. A coding agent on the operator's machine, such as Claude Code, Codex or Pi, can read the scripts with `talonctl script list|show|runs`. It cannot save, test or submit one.

This design lets such a coding agent write a script and register it with `talonctl`. A strong model then writes the hard scripts once, with a real type check and local files. A small model or no model runs them afterwards.

The security model does not change. A script that comes from the CLI goes through the same validation, unit run and dry run as a script from a chat agent. A human approves it in the chat with a one-time code. The CLI cannot approve.

## Evidence

On 2026-12-05, `titan-test` (qwen4 35B-A3B on llama.cpp) wrote the `agenda-vandaag` script in a chat. It took twelve versions. Most retries came from feedback that the model did not get: a blind unit failure, the hidden shape of an MCP result in a dry run, and `null` in optional arguments. Commits `6bdeeb28` and `58ff499c` fixed these. A coding agent with local files, the SDK types and a compiler finds this class of error before it saves.

## What exists

- `ScriptService` (`src/scripts/service.ts`) has `listTools`, `save`, `test`, `requestApproval`, `list` and `show`. `script_manage` is a thin adapter over it.
- `save` needs a `personaId` and a `threadId`. The thread decides the memory that the script reads and writes, and the chat that gets the approval message.
- `talonctl` talks to the running daemon through a file-based command queue (`src/ipc/daemon-ipc-server.ts`): the CLI writes a `DaemonCommand` JSON file to an input directory, and the daemon writes a `DaemonResponse` file. The command types are `status`, `reload`, `shutdown`, `queue-purge`, `a2a-cancel`, `run-list` and `run-cancel`.
- The SDK types are in `src/scripts/sdk-assets/index.d.ts`. The authoring guide is `templates/script-authoring.md`.

## Design

### Commands

Four new subcommands of `talonctl script`. Each sends one new daemon command, so the daemon keeps the only write path to the store and the database.

| Command | Daemon command | Service call |
| --- | --- | --- |
| `talonctl script tools --persona <p> [--tool <name>]` | `script-tools` | `listTools` |
| `talonctl script save --persona <p> --chat <channel>:<chat-id> <dir>` | `script-save` | `save` |
| `talonctl script test --persona <p> <version-id>` | `script-test` | `test` |
| `talonctl script submit --persona <p> <version-id>` | `script-submit` | `requestApproval` |

`save` reads the files of `<dir>` with the same limits as `script_manage save` (3 to 20 text files, 262,144 bytes). It prints the version ID. `test` prints the unit outcomes and the dry-run calls in the same form as `script_manage test`, including `failedCalls`, `expected`, `actual` and `resultShape`. Each command has `--json` for agents.

There is no `approve` command. A version becomes approved only by `/approve <code>` in the chat.

### Thread

`--chat <channel>:<chat-id>` names the conversation that owns the script. The daemon resolves it to the persona's thread on that channel, the same way `add-schedule --origin` does. The thread must exist and must be bound to the persona. If not, `save` fails and saves nothing.

The approval message goes to that chat, so the operator decides where to approve. Normally this is the operator's own chat with the persona.

### Provenance

A version saved from the CLI gets `source: 'cli'` in the store and in its `audit_log` row. A chat save gets `source: 'agent'`. The approval message says `Submitted from talonctl` for a CLI version, so the approver knows that no chat agent wrote it.

### Local workflow for a coding agent

1. `talonctl script tools --persona assistant --json`: the tools, their classes and input schemas.
2. Write `script.ts`, `manifest.json` and `tests.json` in a local directory. Copy `index.d.ts` next to them for the type check.
3. `npx tsc --noEmit` on the directory.
4. `talonctl script save …`, then `talonctl script test …`. Fix and save again until the unit cases pass and the dry run shows the planned writes.
5. `talonctl script submit …`. The operator approves in the chat.
6. `talonctl add-schedule --script <name> …`.

A new skill, `.claude/skills/write-script/SKILL.md`, carries the authoring guide and these steps. It replaces nothing: the chat path stays.

## Security

- The CLI has the rights of the user who runs it. To write to the daemon's command directory, that user already controls the daemon. The design gives that user no new power: the same user can already edit `data/scripts` and the database.
- The command directory must stay writable only by the daemon user. The design adds a startup check: if the input directory is writable by group or others, Talon logs a warning, and the script commands are refused.
- The approval stays out of band. A coding agent that runs `talonctl` never gets the code. The code is in the chat only, and the database holds only its keyed hash.
- The capability check is the same as for a chat save: the persona needs `script.manage:own`, or `save` fails.

## Out of scope

- Approval from the CLI.
- Editing an approved version. A change is a new version, as today.
- Remote CLI access. The command queue is local to the host.

## Open questions

1. Must `script.manage:own` be required for a CLI save, or is the operator's host access enough?
2. Must `talonctl script save` also accept files from standard input, so an agent needs no temporary directory?
3. Does the starter-bundle (Docker) install need this before it can run scripts at all? See the note in `.claude/skills/talon-setup-docker/SKILL.md`.
