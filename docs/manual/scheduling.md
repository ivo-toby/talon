# Scheduling

Schedules are managed by agents at runtime via the `schedule_manage` MCP tool — agents can create, update, delete, and list their own scheduled tasks. Scheduled tasks flow through the same queue and routing system as regular messages.

```yaml
# Config only sets the tick interval — schedules are agent-managed
scheduler:
  tickIntervalMs: 5000
```

Agents create schedules like:

```
"Schedule a daily briefing at 8am: cron 0 8 * * *"
"Check system health every 30 minutes: cron */30 * * * *"
```

## The `schedule_manage` tool

Grant the capability to the persona:

```yaml
personas:
  - name: assistant
    capabilities:
      allow:
        - schedule.manage:own
```

The MCP tool is `schedule_manage`. Inside the daemon its internal name is `schedule.manage`. It supports the actions `create`, `update`, `cancel`, `delete` and `list`, and the fields `action`, `scheduleId`, `cronExpr`, `label`, `prompt`, `promptFile`, `script` and `input`. A schedule with `script` runs an approved script, see [Scripts](scripts.md#schedules-that-run-a-script). `prompt` and `promptFile` are mutually exclusive. `promptFile` is a prompt alias from the persona's `prompts/` directory, not an arbitrary path. The scheduler ticks every `scheduler.tickIntervalMs` (5 seconds by default).

`schedule_manage` and `talonctl add-schedule` create cron schedules only, for example `0 9 * * *` for 09:00 daily. Interval and one-shot schedules cannot be created today.

Scheduled tasks are enqueued through the standard queue pipeline, subject to the same retry and dead-letter policies as regular messages. Cron expressions evaluate in system local time.

## Dedicated Execution Threads

Schedules created by the agent via `schedule_manage` are stored against a dedicated execution thread keyed by `(persona, channel, origin chat)` — not the live chat thread. This keeps scheduled runs from polluting the live conversation's session state.

Scheduled executions are intentionally short-context, one-shot runs. They do not use thread provider affinity, do not restore or persist provider session IDs, do not inject prior schedule-thread transcript through the context assembler, do not run context rotation / observational-memory compression, and do not persist skipped final assistant wrap-up text as outbound messages. A scheduled task only reaches the user when the agent explicitly calls `channel_send`; successful `channel_send` deliveries are persisted as outbound messages on the live recipient thread so follow-up replies include the scheduled message in conversation context.

The dedicated thread records the origin chat's `external_id` in metadata (`kind: "schedule"`, `originExternalId: "<chat id>"`). Outbound delivery (`channel_send`, typing indicators) reads that field and routes messages back to the originating chat, so users still receive scheduled notifications on the channel they set the schedule up from.

**Memory of the origin chat.** A scheduled run keeps its own state on its schedule thread: `memory_access` and the memory sub-agents work there by default, so heartbeat bookkeeping, dedup lists and last-run markers stay with the schedule. To work on the chat the schedule was created in — grooming its notes, a weekly review — a call passes `scope: "conversation"` to `memory_access`, or to `subagent_invoke` for `memory-groomer` and `memory-retriever`. That reaches the chat only when it is routed to the same persona (a thread-scoped binding decides; otherwise the channel default); otherwise the call fails with an explanation. `db_query` always reads both the schedule thread and that chat. The chat is resolved by the daemon for each run and is never taken from the agent. A schedule created from the CLI has no chat unless it was created with `--origin` or given one with `talonctl set-schedule-origin`. Run provenance (vision Findings, runs) and the prompt's isolation described above are unchanged.

Scheduled tasks created from the CLI (`talonctl add-schedule`) have no `originExternalId` in their schedule-thread metadata, so `channel_send` cannot infer a recipient chat — the tool errors and points at the discovery/broadcast tools. Use `channel_list` to discover available chats, then `channel_send` with an explicit `externalChatId`, or use `channel_broadcast` to fan out to every chat the persona is bound to. Broadcasts skip channel-default bindings (those with `thread_id IS NULL`) with a warning in the `{ delivered, skipped, failed }` result summary.

**Startup schedule migration.** On every boot the daemon heals schedules that predate dedicated schedule threads: a schedule still stored on a live chat thread is moved onto the dedicated thread for that chat, and an old dedicated thread missing its metadata gets it back. A thread whose external ID starts with `schedule:` is never treated as a chat, so a CLI schedule without an origin stays on its shared `schedule:<persona>:<channel>` thread untouched. An earlier version did treat those as chats and left threads whose `originExternalId` is itself a `schedule:…` ID (external ID `schedule:<persona>:<channel>:schedule:<persona>:<channel>`); such a schedule delivers nowhere and has no origin chat. The daemon does not guess the chat: it leaves the schedule, its thread and their memory items as they are and logs one `schedule-migration` warning per boot listing the affected `scheduleIds`. Fix each with `talonctl set-schedule-origin <id> --origin <chatId>` (`/chatid` in the chat shows the ID); the warning stops once no schedule points at such a thread.

List / update / cancel / delete remain persona-scoped rather than thread-scoped, so schedules created from the live chat are still fully visible and editable from the live chat thread.

### Where a scheduled message is delivered

A scheduled run reaches the user only when the agent calls `channel_send`. Where the message goes depends on how the schedule was created:

| Schedule created | Delivered to |
|---|---|
| By the agent, with `schedule_manage`, in a chat | That chat |
| By the agent, inside a Telegram topic | That topic |
| With `talonctl add-schedule` | Nowhere by default: the agent must pass `externalChatId` (or the schedule has an origin, see above) |

Talon records the conversation that a schedule was created in and routes `channel_send` back to it, as long as the agent does not pass `externalChatId`. An explicit `externalChatId` always wins, so a persona that has learned one fixed chat ID sends every reminder there. The log line `channel.send: message sent successfully` shows the `recipient` and the `recipientSource` (`schedule origin`, `externalChatId argument` or `current thread`).

To deliver a CLI-created schedule into a Telegram topic, put the topic's thread key in its prompt, for example "send the result with `externalChatId` `-1004452318413:42`". Send `/chatid` inside the topic to get that key. A schedule thread without an origin gets no typing indicator, because there is no chat to show it in.

## Task Prompt Files

Schedules can reference reusable prompt files stored in a persona's `prompts/` directory instead of embedding prompt text inline. This keeps long or complex prompts version-controlled and editable without touching the schedule itself.

```
personas/
  assistant/
    system.md
    personality/
      01-tone.md
    prompts/               # task prompt files
      morning-briefing.md
      weekly-review.md
```

When creating a schedule, use `promptFile` (the filename without `.md`) instead of `prompt`:

```
"Create a schedule at 8am weekdays using the morning-briefing prompt file"
```

The tool call uses `promptFile` in place of `prompt` — they are mutually exclusive:

```json
{
  "action": "create",
  "cronExpr": "0 8 * * 1-5",
  "label": "Morning briefing",
  "promptFile": "morning-briefing"
}
```

Prompt files are read on demand when the schedule fires, so edits to the file take effect on the next execution without restarting the daemon. The `talonctl add-persona` command scaffolds an empty `prompts/` directory alongside the `personality/` folder.

A persona with `personas/assistant/prompts/morning-summary.md` uses `promptFile: morning-summary`. The scheduler resolves that alias through the persona loader when the schedule fires.

The CLI creates, lists and removes schedules too:

```bash
npx talonctl add-schedule \
  --persona assistant \
  --channel my-telegram \
  --cron "0 9 * * 1-5" \
  --label "Morning summary" \
  --prompt "Summarize what I should focus on today."
npx talonctl list-schedules --persona assistant
npx talonctl remove-schedule <schedule-id>
```

See the [CLI reference](cli.md) for all options.
