# Scripts

A script is a small TypeScript program that a model writes one time. Talon then runs it on a schedule with no model in the loop. A script calls tools directly, so a run costs no model tokens between the calls. The feature is off by default and experimental. Read Host safety before you turn it on.

An agent writes the script with the `script_manage` tool and starts an approved script with the `script_run` tool. You approve each version in the chat before it can run.

## How a script becomes active

1. Talon stores the script as a version with a SHA-256 hash of its files. A version has at least four files (up to 20): `spec.md`, `script.ts`, `manifest.json` and `tests.json`.
2. Talon runs the unit cases of `tests.json`. No tool runs in this step. Each tool call gets a fixed answer from the test case, and Talon compares the result on the host.
3. Talon runs the script one time as a dry run on real data. Read tools run. Write tools do not run: Talon records each write and skips it.
4. Talon sends a message to the chat. The message starts with the specification of the script, and then lists the write tools of the manifest, the use of the model, the channels, the tools that the script read, each write that the script wanted to do, and a one-time code. If the scheduled input is not the same as the dry-run input, the message says so. The message shows the recipient of each channel send in full. In the other writes, the short values come first at each level. Talon changes each run of blank, control and format characters in a text value to one space, and then cuts the value at 120 characters. If Talon cannot show the message in full, Talon sends no message and the version stays `tested`. This happens in these cases: not every write fits, a recipient is longer than 80 characters, holds a space or a control character, or is not text, a write line is longer than 600 characters, a write tool or channel name is longer than 60 characters, or the manifest lists more than 50 write tools or channels.
5. You answer `/approve <code>` or `/reject <code>` in the same chat. The message pipeline handles this answer before a thread or an agent sees it, so a model cannot approve a script.
6. A schedule that names the script runs the approved version.

## The specification and `/code`

Every version has a `spec.md` file in plain language. It has five headings: What, Where, When, Not and Steps. Dutch headings (Wat, Waar, Wanneer, Wat niet and Stappen) also work. Talon refuses a version without it. It also refuses a `spec.md` that has text before the first heading.

Before it writes code, the agent asks you what the script should do, one question at a time. It shows the specification in the chat and waits for your yes.

The approval message starts with `Agent's description:` and the specification. For a version with a baseline, it shows only the lines that changed. The message names the baseline, for example `Changes since v2 (approved):` and `Unchanged since v2 (approved): What, Where`. The baseline is the last approved version, else the newest earlier version whose files load, else none. A version made in another chat is never the baseline. Without a baseline, the full specification shows. Talon's facts follow: the writes, the model use, the channels and the planned dry-run writes. Talon writes these facts, not the agent. A long message is split into numbered parts that fit the channel.

In the chat, `/code` shows the diff of the version against its baseline, without fixtures. Talon answers every message that starts with `/code` itself. It never reaches the agent. The first message names the script, the version, its state and the baseline, for example `Script mail-intake v3 (awaiting-approval), compared with v2 (approved).` or `Script mail-intake v3 (awaiting-approval), full files.` `/code <name>` picks a script that was made in this chat. If exactly one version of that script awaits approval in the chat, it shows that version. Otherwise it shows the newest version. `/code <name> full` sends every file in full, fixtures included, with no diff. Without a baseline, `/code` sends the full files without fixtures. A bare `/code` works only when the chat has exactly one open approval. Otherwise it asks for a name. `/code` works only in the chat where the script was made. It sends at most 12 messages.

On the host, `talonctl script diff <persona> <name> [--from <n>] [--to <n>]` prints the added and removed files and the diff of each file. It includes fixtures. `talonctl script show <persona> <name> --code` prints `spec.md` too.

Talon keeps a key in the file `script-approval.key` next to the database file. The database holds only a keyed hash of each code, so a reader of the database cannot find a code. If you move the database, move the key file too. If the key file is lost, open approval codes stop working and you ask for approval again.

The code is valid for `approvalTtlMinutes` and works one time, only in the chat that got the message. In a group chat, each member can approve. After five wrong codes in ten minutes, Talon refuses each code from that chat for ten minutes and does not answer.

The command is not case-sensitive, can carry a bot name (`/approve@my_bot <code>`) and can end with `.` or `!`. In a Telegram group with `requireMention`, these forms reach Talon: `/approve@my_bot <code>` (the bot name is the bot's own), `@my_bot /approve <code>`, and a native reply to a message of the bot with `/approve <code>`. A plain `/approve <code>` in such a group is dropped by the connector, as is a command for another bot. Talon claims these messages before an agent sees them:

- In the chat that got the approval message: each message that holds the code but is not a valid command. This includes a message with an attachment. Talon scans the first 16,000 and the last 16,000 characters of a message. Talon also finds the code when it is part of a longer word, split by `-`, `_`, `.` or one space, written in full-width or other compatibility letters, or hidden with zero-width characters. Talon cancels the code and the version goes back to `tested`. If Talon cannot save the cancel, it answers that the code cannot be used here. The code then stays blocked for a leak scan and a command in another chat.
- In another chat: a well-formed `/approve <code>` or `/reject <code>` with a valid code. Talon cancels the code. Free text in another chat is not checked.
- In the chat that got the approval message: a message that starts with `/approve` or `/reject` but is not a valid command. Talon answers with the correct form.

Each of these messages counts as a wrong attempt. In a chat that the attempt limit holds, Talon claims such a message and does not answer. If Talon cannot read the open approvals at start, Talon does not start.

Before each scheduled run, Talon makes sure that the files on disk still match the approved hash. If a file changed, the run does not start.

## Who can run a script

Two capability labels control scripts. Add them to `capabilities` of the persona.

| Label | Effect |
| ----- | ------ |
| `script.manage:own` | The agent can write, test and send a script for approval with `script_manage` |
| `script.run:*` | The persona can run each of its approved scripts |
| `script.run:<name>` | The persona can run the approved script with that name. Repeat the label for more scripts |

A live run needs a `script.run` label that matches the script. The label can be in `allow` or in `requireApproval`. This applies to a run that the agent starts and to a run that a schedule starts. With no matching label, the script does not run.

A `script.run` label in `requireApproval` adds a question for the agent. It wins over a matching label in `allow`.

- If the agent starts the script with `script_run`, Talon sends a message with the input of the run and a code to the chat. The run starts after you answer `/approve <code>`.
- If the agent attaches the script to a schedule, or changes such a schedule, Talon asks one time in the same way. The message shows the cron expression, the label and the input.
- A scheduled run never asks. The schedule is your decision.

The approval of a version is necessary in each case. No label removes it.

To stop a script, remove its `script.run` label from the persona and reload, or remove its schedule.

## How an agent uses scripts

The `script_manage` tool has these actions.

| Action | Result |
| ------ | ------ |
| `guide` | The authoring guide. The agent reads it before it writes a script |
| `tools` | The tools that a script of this persona can call, each with its class. With `query`, only the tools whose name or description holds every word. With `name`, or `names` (up to 10), the input schemas of those tools in one call |
| `save` | A new version from the given files |
| `test` | The unit cases and the dry run of a version |
| `request_approval` | The approval message in the chat. A second call for the same version sends nothing while the code is valid |
| `list` | The scripts of the persona with the state of the newest version and the last run |
| `show` | The files of one version |
| `search` | The approved scripts whose name or description holds the words of `query`, best first. With no `query`, every approved script |
| `pin` | Lists an approved script with its description in the system prompt |
| `unpin` | Removes a script from the system prompt |

A persona with `script_run` sees its pinned scripts in the system prompt, after the instructions of `script_run`: the name, the input property names and the description of the approved manifest, cut at 200 characters. At most 10 scripts are pinned per persona. The list changes only when a script is pinned, unpinned or approved, so the prompt prefix cache stays valid. The instructions tell the agent to pin a script that it runs often, to unpin it when it is unused, and to `search` when a request may match a routine. `search`, `pin` and `unpin` need `script.manage:own`.

The `script_run` tool starts the approved version of a script by name. The result contains the return value of the script as text, cut at 8,000 characters. If the script is under `requireApproval`, the result is `awaiting-approval` and you decide in the chat. Talon then sends `Script <name> finished.` or a failure message to that chat.

A failed unit case in the result of `test` gives its `reason`. It can also give `error`, the message of the error that the script threw, `failedCalls`, the tool calls that failed with their error code, and `expected` and `actual`, the compared values cut at 1,000 characters. Only a unit case gives these details, because a unit case sees only the stubs of `tests.json`. A dry run gives no error text, because it can hold real data.

In a script, `tools.<server>.<tool>(input)`, `tools["<server>.<tool>"](input)` and `call("<server>.<tool>", input)` do the same. In a unit case, each tool call needs a stub, also a write tool such as `talon.channel_send`.

If a dry run fails, each executed read call in the result of `test` has a `resultShape`: the types and keys of the result, never its values. Example: `{result: string}` for an MCP tool that returns structured content. The agent can fix the script to that shape.

A host tool argument that is `null` counts as not given, if the argument is optional and its schema does not allow `null`. Some providers send `null` for each optional field that they leave out. For `script_run` and `schedule_manage`, an `input` of `null` also counts as no input.

The agent never gets an approval code. A tool result contains no code and no output of a read call of the dry run.

If a user replies natively to an approval message, the agent sees the placeholder `[approval message]` in place of the quote when the quote holds an open code of that chat. The code stays valid.

## Run input

A script can accept an input, for example a boolean that selects a mode. The manifest declares the form of the input in `inputSchema`, a JSON Schema with a limited set of keywords. The schema is part of the approved content, and the approval message of the version has a line `Accepts input:` with the property names.

- The agent passes an input with `script_run`. A schedule keeps an input in its payload.
- Talon compares each input with the schema before the container starts. If the input does not match, the run does not start.
- A script with no `inputSchema` accepts no input from a caller.
- With no input, a run gets `liveInput` of the manifest.
- An input is at most 8,000 characters as JSON text.

## What an approval covers

An approval covers the exact files of the version (the hash) and the manifest (the tools and the channels). The dry run is evidence. It is not a guarantee. A script can act differently in a later run, because the time and the data change. In a dry run, a skipped write returns `{ dryRun: true }` to the script, so a script can see that its write did not run.

Know these limits:

- Each member of the chat that got the message can approve.
- With `externalChatId`, a script can send to each chat of a channel that the manifest allows.
- For a persona with `nativeTools: true`, the approval is not a security boundary: the agent can change the database and mark its own version approved. A changed script file is still refused by the hash check. Scripts work for such a persona and still save tokens, and Talon logs a warning at each start and reload.
- A script with `network: true` can send data that it read to any internet host in a live run. The approval message says `Internet access: yes`; approve such a script only if you trust where its data goes.
- `readOnlyHint` comes from the MCP server. If the hint is wrong, a write tool runs in a dry run. A tool without the hint counts as write and does not run in the dry run, so values that come from it are empty in the approval message. Set `scripts.toolClasses` only if you want such a tool to run in the dry run.
- All personas share one read-only scripts mount. A script can read the script files of another persona.
- The `inputSchema` limits the form of an input, not its meaning. If the schema has a free text field, the agent selects that text.
- A voice session has no approval step. If a persona has a `script.run` label in `requireApproval`, the voice session does not get the `script_run` tool. If the label is only in `allow`, the voice session can start a script.

## Host safety

Talon starts script containers through the Docker socket. Access to a rootful Docker socket is root on the host.

- Run Talon with scripts on a dedicated VM, or use rootless Docker and point `scripts.dockerSocket` at its socket. The socket is at `$XDG_RUNTIME_DIR/docker.sock`, and the config needs a path, so write it as `/run/user/<uid>/docker.sock`.
- Never mount the Docker socket into the talond container of the Docker deployment. Scripts are not supported in the Docker deployment until the broker runs as a separate service.
- A persona with `nativeTools: true` has a host shell and can use the socket. Talon logs a warning at each start and reload when scripts are enabled and such a persona exists. Under rootless Docker the warning says that the shell gets the rights of the user that runs Docker, not root.
- Talon logs a warning at start when the Docker daemon is not rootless.
- Under rootless Docker, the container limits for memory, pids and CPU need cgroup v2, with the `memory`, `pids` and `cpu` controllers delegated to the user that runs Docker. The setup tool `dockerd-rootless-setuptool.sh` also needs the `uidmap` package and the `nf_tables` kernel module. The project tested this setup on Debian 13.

A script container has these limits:

- no capabilities and `no-new-privileges`
- a read-only root filesystem
- no network, unless the manifest sets `network: true` and the run is a live run. A script with `network: true` uses the default Docker bridge. It can reach the host, other containers on that bridge and the LAN, not only internet hosts.
- limits for memory and pids
- a non-root user
- the scripts root mounted read-only
- an image pinned by digest

## What a script can reach

The manifest lists the tools of the script. A tool that is not in the approved manifest is refused.

| Tool name | Class | Notes |
| --------- | ----- | ----- |
| `talon.memory_read`, `talon.memory_list` | read | Memory of the thread that saved the script |
| `talon.memory_write`, `talon.memory_delete` | write | |
| `talon.channel_list` | read | |
| `talon.channel_send` | write | The channel must be in `channels` of the manifest |
| `model.judge` | model | One model request with no tools. Only for a persona on an `openai-compatible` provider |
| `model.decide` | model | Typed judgments from a decision model through [jevais](https://www.npmjs.com/package/jevais). Only when `TYPESAFE_API_KEY` and `TYPESAFE_BASE_URL` are set |
| `<server>.<tool>` | read or write | A tool of an MCP server of the persona |

The memory tools use the memory of the thread that saved the script, in the dry run and in each scheduled run.

### Decision model

`model.decide` gives a script typed judgments: a yes/no probability, a split of items into yes, no and uncertain, or a ranking on 2 to 10 levels. Talon calls a System One decision model, such as TypeSafe Jev or an [Ollaya](https://ollaya.dev/) server, with the `jevais` library. The daemon makes the request, so the script needs no network and never sees the API key.

The tool exists only when both environment variables are set, for example in `.env`:

```bash
TYPESAFE_API_KEY=<key>
TYPESAFE_BASE_URL=https://api.typesafe.ai   # or the URL of an Ollaya server
TYPESAFE_MODEL=jev-latest                   # optional, default jev-latest
```

If one of the two is missing, `model.decide` is not offered: `script_manage tools` does not list it, and a script that calls it fails with `UNKNOWN_TOOL`. The script SDK exposes it as `decide.ifjev`, `decide.findMeaning`, `decide.partitionMeaning`, `decide.rankMeaning`, `decide.changedMeaning`, `decide.askNoul` and `decide.askScore`. A call takes at most 100 items and 50,000 characters of data. Each request has a 20 second timeout and one retry, and the whole call ends at `scripts.judgeTimeoutMs`. A failure of the decision model is a `TOOL_FAILED` error, never a `false` answer. `model.decide` runs for real in the dry run, and the approval message says `May send data to the decision model: yes`. With the hosted TypeSafe API, the data of the script goes to TypeSafe.

A persona capability check applies to each host tool call, the same as for an agent run. A tool that needs `requireApproval` is refused.

If the server marks an MCP tool with `readOnlyHint`, the tool is a read tool. If `scripts.toolClasses` names a class for the tool, that class applies. Each other MCP tool is a write tool. A write tool runs only in a scheduled run of an approved version. Talon connects only the MCP servers that the manifest names. A server with a dot in its name is not reachable from a script.

## Where a script runs

Script code never runs inside the Talon process. Each run gets a new Docker container with a non-root user, a read-only root file system and no capabilities. The scripts root is mounted read-only. The script talks to Talon over standard input and standard output, and Talon removes the container after the run. The tool calls of one run can carry at most 8 MiB of input. A run that sends more ends with `CALL_LIMIT`. A `model.judge` reply longer than 262,144 characters is refused.

Unit cases and the dry run have no network. A live run has the default Docker bridge network only when the approved manifest sets `network: true` and `scripts.network` is on (the default). Turn `scripts.network` off to keep every run offline. Logging of MCP servers that a run starts is discarded, so it does not reach the daemon log.

Each container has the label `talon.broker=1`. When Talon stops, it revokes the active runs and waits at most 10 seconds for them. When Talon starts, it removes the containers with this label that mount the scripts root, because an earlier process left them behind. If Docker does not answer in 5 seconds, Talon logs a warning and starts without this cleanup. Talon never removes a container without this label.

## Configuration

```yaml
scripts:
  enabled: true
  root: data/scripts
  image: node@sha256:<64 hex>   # a Node.js 22.18+ image that is present locally
  dockerSocket: /var/run/docker.sock   # root on the host if rootful, see Host safety
  runTimeoutMs: 120000
  maxCallsPerRun: 200
  judgeTimeoutMs: 60000
  approvalTtlMinutes: 1440
  toolClasses:
    mailbox.list_metadata: read
```

Talon does not pull the image. Pull it with `docker pull` and copy the digest from `docker image inspect`. The `scripts` section is fixed for the life of the process: a reload keeps the running values and logs a warning. A persona that you add with a reload can run scripts only after a restart.

## Schedules that run a script

A schedule payload with a `script` field runs the approved version of that script and enqueues nothing for an agent:

```json
{ "label": "Mail intake", "script": "mail-intake", "input": { "quiet": true } }
```

The `input` field is optional. The agent makes such a schedule with `schedule_manage` (`action: "create"`, `cronExpr`, `label`, `script` and optional `input`). You make one with `talonctl add-schedule --script <name>`. The persona needs a `script.run` label for the script, or the run does not start.

A payload cannot contain `script` together with `prompt` or `promptFile`. Do not schedule a prompt that tells the agent to call `script_run`: that run uses the model, and a script schedule does not. A cron expression repeats, so start one run now with `script_run` and not with a schedule. One run per script is active at a time: if a run is still active at the next tick, Talon skips that tick. If a run fails after a success, Talon sends one message to the chat of the schedule. Talon does not send a second message until the script succeeds again. After a restart of Talon, one more message can come for the same failure. A run that cannot start counts as a failure too, and the message gives the cause. The causes are: no approved version, files that changed after the approval, no `script.run` label for the script, and a schedule input that does not match the script.

Each run, each executed write and each approval decision gets a row in `audit_log`. The audit rows do not contain tool input.
