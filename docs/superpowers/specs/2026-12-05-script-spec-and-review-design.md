# Script specification and phone review

Status: design, 2026-12-05, approved by the user. Approved approach: option 1 (a required `spec.md` file). Built on branch `feat/talon-scripts`.

## Intent

A Talon script must do what the user wants, and the user must be able to check that on a phone in Telegram. Today neither holds.

On 2026-12-05 two models wrote an "important mail" script from one sentence. Both made design choices that the user never saw:

- qwen4 used `model.decide` op `findMeaning`, which returns at most one mail, and wrote "Return every email that requires action" in the question. It kept this through five versions.
- GLM used `model.judge`, not the decision model that the user asked for. It also added the spam folder and a second mailbox (kpnmail) that the user did not ask for.

The approval message showed tools and writes, but not what the script was meant to do. The user cannot read code in the chat, and there is no way to see what changed between versions.

This design adds three parts. Every script gets a short specification in plain language. The guide gets an authoring flow that starts with an interview. The chat gets an optional view of the code and the diff.

## Goals

- Every script version carries a specification: what it does, where, when, what it does not do, and the workflow in steps. It fits on one phone screen.
- The agent arrives at the specification by an interview with a non-technical user. It asks questions, is critical, has an opinion, and reasons from the tools that exist. It aims for a deterministic script (fast and cheap).
- A technical user can paste a full specification. The agent takes it over and asks only about gaps or conflicts with the available tools.
- The approval message shows the specification first, with the lines that changed since the previous version.
- On request, Talon (not the agent) sends the diff and the code of the version to the chat, readable on a phone.

## Non-goals

- No formal approval step for the specification. "Ja, zo" in the conversation is enough. The security boundary stays the code approval with the one-time code.
- No web diff view.
- No change to how a script runs.

## Anti-goals

- The specification must never weaken the approval. A user who trusts a wrong specification approves wrong code. So the approval message keeps the facts that Talon derives itself (tools, writes, channels, planned dry-run writes) and labels the specification as the agent's description. When the two disagree, Talon's facts count.
- No long interview for a simple script. The agent asks only what changes the script.
- The code view must never come from the agent. An agent that relays code can show a different version, by mistake or because a mail misled it.

## Constraints (from the code)

- `src/scripts/store.ts` makes sure that the files are valid: `PATH_PATTERN` allows `script.ts`, `manifest.json`, `tests.json`, `prompts/*.md`, `fixtures/*.json`. `REQUIRED_FILES` lists the three required files. The minimum is 3 files.
- The approval message is built in `src/scripts/summary.ts` and is bounded at `MAX_TOTAL = 3500` characters. Over the limit it is an error and the version cannot be put up for approval.
- `/approve` and `/reject` are early commands. The interface is `EarlyCommandHandler` in `src/pipeline/pipeline-types.ts`. `ScriptService.matchesInbound` and `handleInbound` (`handleInboundImpl` in `src/scripts/service.ts`) implement it, wired in `src/daemon/daemon-bootstrap.ts`. `approval.ts` holds only the code service (`classify`, `parseCommand`, leak detection, `COMMAND_RE` with an 8-character code). `matchesInbound` claims a message only when `approval.classify(event) !== 'none'`, so a chat without an open approval is not claimed today. An early command never reaches a thread, the message store or an agent. `handle` returns one `reply` string, and the handler gets only `channelName` and `externalThreadId`, before routing.
- The approval code is secret from the agent. The database holds only its keyed hash. `approval.ts` detects a leaked code in other messages.
- The Telegram connector sends one MarkdownV2 message per `send` and does not split. Telegram refuses a text over 4,096 characters, counted after entity parsing. `markdownToTelegram` copies fenced code as it is, but MarkdownV2 needs `` ` `` and `\` escaped inside a code block, and a line that starts with three backticks ends the fence. Discord refuses content over 2,000 characters and does not split either.
- The authoring guide `templates/script-authoring.md` is bounded at 8,000 characters by a test (about 7,870 now). It loads only on `script_manage` action `guide`.
- `ScriptService.show` returns the files of a version. `talonctl script show` exists.
- The CLI authoring design (`2026-12-05-script-authoring-from-cli-design.md`) saves files through the same store.

## Approaches

1. Required `spec.md` file (chosen). `save` refuses a version without `spec.md`. The approval message shows the specification and its changed lines on top, Talon's facts below, and offers `/code`. The interview and the take-over of a pasted spec are guidance in the guide. Limited building, the outcome is enforced, the path is free, and it fits the CLI design.
2. A separate specification phase in Talon (`script_manage spec`, a stored spec state, `save` only after it). Stricter, but adds a state to every script. Without a formal spec approval, which the user did not want, it adds little over option 1.
3. Guidance and `/code` only. Least work, but a small model skips a guide step, as qwen did on 2026-12-05.

The user picked option 1.

## Design

### The specification file

`spec.md` becomes a fourth required file. The minimum file count becomes 4. Limits: 1 to 2,000 characters, text. Talon checks only that the file exists, has the size, and holds the five headings, in Dutch or English:

```
Wat / What
Waar / Where
Wanneer / When
Wat niet / Not
Stappen / Steps
```

A missing heading fails `save` with a message that names it, in the style of commit 7e971515 ("spec.md is not valid: the heading Wat niet is missing").

Example, as the guide shows it:

```
Wat: meldt mails die actie van mij vragen (antwoorden, betalen, beslissen, bevestigen).
Waar: Gmail en ivo@toby.nu (inbox). Melding in deze chat.
Wanneer: elke ochtend om 8:00, en als ik erom vraag.
Wat niet: geen spam, geen kpnmail, markeert niets als gelezen, beantwoordt niets.
Stappen:
1. Haal de mails van de laatste 24 uur op.
2. Laat het beslismodel per mail oordelen: vraagt dit actie?
3. Toon twijfelgevallen apart.
4. Niets gevonden? Dan stuur ik niets.
```

The spec is stored with the version like the other files and is part of the content hash, so an approval covers it.

### The authoring flow (guide)

The guide gets a new first step before `tools`:

1. Settle the specification with the user. If the user gave a full specification, take it over and ask only about what is missing, unclear or not possible with the tools. Otherwise interview: ask one question at a time, only questions whose answer changes the script. Check every source and action against `tools` before you promise it. If a request needs judgment on every run, say that chat is better. If a part cannot be deterministic, say so. Give your opinion.
2. Show the specification in the chat in the five headings and wait for the user's yes. Do not write code before it.
3. Write the code to the specification. Every step must be in the code. The code must not reach outside "Waar" and must not contradict "Wat niet".

If the guide grows over its 8,000-character test limit, trim other text. The `script.manage` tool instruction (400-character limit) gets one sentence: settle a specification with the user before code.

### The approval message

New order:

1. The header line (script name, version).
2. `Agent's description:` followed by the spec text. Each spec line is prefixed with `│ ` and control characters are removed, so spec text cannot look like a line of the facts block. For a version after the baseline (see below), only the changed spec lines show, marked `+` and `-`, with the line `Unchanged: …` and the unchanged heading names. The full spec is under `/code`.
3. The existing facts block (writes, model use, decision model, channels, input, dry-run calls). Its `About:` line with the manifest description stays.
4. A last line: `See the code: /code` next to the existing approve and reject lines.

Labels stay in English, like the rest of the approval message today. The spec text is in the language that the agent and the user used.

Only approvals with purpose `version` get the spec and the `/code` line. Run and schedule approvals do not change.

The baseline of a diff, in the approval message and in `/code`, is the last approved version of the script. If no version was approved yet, it is the newest earlier version whose files exist. If neither exists, there is no diff and the full spec shows.

The spec counts against the length limit of the message. The limit depends on the channel type (see Channels below). If the message still does not fit, the spec part is cut first with `… (volledig via /code)`, never the facts block. The rule "nothing that the user approves is hidden or cut so that it changes meaning" applies to the facts block. The spec is a description, and `/code` always shows it in full.

### The `/code` command

A new early command in `ScriptService`, next to `/approve`. `matchesInbound` gets a second path: a message that starts with `/code` is claimed in any chat, also without an open approval. `approval.ts` gets the parser.

- `/code` in a chat with exactly one open approval: the version of that approval.
- `/code <script-name>` in a chat with more open approvals, or to see the newest version of a script. The script is found through its versions: a version whose `thread_id` resolves (`deps.resolveChat`) to this chat. So no persona lookup from the chat is needed, and a chat sees only scripts that were made in it.
- It never takes the approval code, so the secret code is not typed a second time.
- Like `/approve`, it is claimed before the thread lookup and never reaches the agent or the message store.

Output, all sent by Talon itself:

1. If a previous version exists: a unified diff of all files against the previous version of the same script, per file, with 2 lines of context.
2. A line `Volledige code: /code <name> full`.
3. `/code <name> full` sends every file of the version: `spec.md`, `manifest.json`, `script.ts`, `tests.json`, then prompt and fixture files.

Each file or diff is a monospace code block, built by a separate code-block renderer, not by `markdownToTelegram`. It escapes `` ` `` and `\` and breaks a line that starts with three backticks. Talon splits the output into messages that fit the channel (see Channels below), never inside a line, and numbers them `(1/3)`. A file block that is split repeats its file name. A command sends at most 12 messages. If the output is longer, the last message says `Te groot voor de chat: gebruik talonctl script show`.

To send more than one message, `EarlyCommandHandler.handle` returns `{ replies?: string[] }` next to `reply`. The pipeline sends them in order.

### Who may run `/code`

Decided by the user: `/code` works only in the chat where the script was made, the chat that its versions' threads resolve to. In any other chat it answers that it knows no such script. `fixtures/*.json` can hold data from real tools, so the diff and the default view leave fixtures out. Only `/code <name> full` includes them.

### Channels

Decided by the user: every channel type, email included. One table maps a channel type to its text limit and its code-block form:

| Channel | Text limit per message | Code block |
| --- | --- | --- |
| telegram | 4,096 (after parsing) | MarkdownV2 pre block, escaped |
| discord | 2,000 | Markdown fence |
| slack | 3,000 per text block | mrkdwn fence |
| whatsapp-business, whatsapp-baileys | 4,096 | triple-backtick monospace |
| email | no practical limit: one message | plain text, indented, in the mail body |
| terminal | no limit | plain text |

The builder checks the numbers against each connector and platform. Both the approval message limit (`MAX_TOTAL`, 3,500 today) and the `/code` chunk size come from this table, with room for the header. On a channel with a small limit, such as Discord, the spec part of the approval message is cut first, and the facts block is split over more messages rather than cut. An early command reply becomes `{ replies?: string[] }`, and the pipeline sends the replies in order.

### CLI

`talonctl script diff --persona <p> <name> [--from <v>] [--to <v>]` prints the same unified diff. `talonctl script show` also prints `spec.md`.

## What is left to the builder

- The diff algorithm (a small line diff in `src/scripts/`, or an existing dependency if one is already in the tree).
- Whether `/code` gets a short rate limit per chat.
- Test and README, CLAUDE.md and skill updates, as the project rules require.

## Calls I made (to check)

- Talon checks the five headings, not their content.
- The minimum file count becomes 4. Existing approved scripts without `spec.md` keep running. Only a new `save` needs it.
- The text limits per channel come from one table.
- The baseline of a diff is the last approved version.
- Only version approvals change. Labels stay English.
- Spec lines are prefixed with `│ ` so they cannot imitate the facts block.
- `/code <name>` finds scripts through the chat of their versions' threads.
- `/code` never uses the approval code.
- The spec diff in the approval message is line based per heading.
