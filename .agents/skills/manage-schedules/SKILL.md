---
name: manage-schedules
description: |
  Manage scheduled tasks for Talon personas. Use when the user says
  "add schedule", "create schedule", "list schedules", "remove schedule",
  "scheduled task", or "cron job".
triggers:
  - "add schedule"
  - "create schedule"
  - "list schedules"
  - "remove schedule"
  - "scheduled task"
  - "cron job"
---

# Manage Schedules

Guide the user through creating, listing, or removing scheduled tasks.
Schedules live in the database (not the config file) and require a running daemon to fire.

## Phase 1: Determine Action

Ask what they want to do:
1. **Create** a new scheduled task
2. **List** existing schedules
3. **Remove** a schedule

## Phase 2a: Create Schedule

1. Run `npx talonctl list-personas` to show available personas.
2. Ask which persona should run the task.
3. Run `npx talonctl list-channels` to show available channels.
4. Ask which channel to bind the schedule to (this creates a thread for the schedule on that channel).
5. Ask for the cron expression. Offer common presets:
   - Every hour: `0 * * * *`
   - Twice daily (9am, 9pm): `0 9,21 * * *`
   - Daily at 9am: `0 9 * * *`
   - Every Monday at 9am: `0 9 * * 1`
   - Every 30 minutes: `*/30 * * * *`
6. Ask for a label (short name like `memory-grooming` or `git-pull-notes`).
7. Ask for the prompt (what the agent should do when triggered).
8. Ask whether the task should act on a chat's memory or send to a chat by default (e.g. memory grooming, a weekly review). If so, get the chat ID (`/chatid` in that chat) and add `--origin <chatId>`.
9. Run: `npx talonctl add-schedule --persona <name> --channel <channel> --cron "<expr>" --label "<label>" --prompt "<prompt>" [--origin <chatId>] --config talond.yaml`
10. Confirm with schedule ID and next run time.

If the task is an approved Talon script and not a prompt, use `--script <name>` in place of `--prompt`. A script schedule runs the approved version with no model step, so do not write a prompt that tells the agent to run a script. A cron expression repeats: for one run now, ask the agent to call `script_run` instead of a schedule. Add `--input '<json>'` if the script accepts an input. Run `npx talonctl script list --persona <name>` to see the scripts and their approved versions. The persona needs the capability `script.run:<name>` or `script.run:*`, or the scheduled run does not start.

## Phase 2b: List Schedules

Run: `npx talonctl list-schedules --config talond.yaml`
Optionally filter: `--persona <name>`

## Phase 2c: Remove Schedule

1. Run `npx talonctl list-schedules` to show existing schedules.
2. Ask which schedule to remove (by ID).
3. Run: `npx talonctl remove-schedule <id> --config talond.yaml`

## Notes

- Schedules fire in system local time (CET on the VM).
- Schedule output is silent -- the agent only sends messages if it explicitly uses channel.send.
- A schedule keeps its own state on its schedule thread. To work on the chat it serves (grooming its notes, a weekly review), its prompt must pass `scope: "conversation"` to `memory_access`, or to `subagent_invoke` for `memory-groomer`/`memory-retriever`. That needs an origin chat bound to the same persona: schedules created from the chat have one; for `talonctl add-schedule` pass `--origin <chatId>` (ask the user for it — `/chatid` in the chat shows it), or fix an existing schedule with `npx talonctl set-schedule-origin <id> --origin <chatId> --config talond.yaml`.
- Scheduled runs are one-shot and short-context: they do not use thread provider affinity, resume provider sessions, replay schedule-thread history, run context rotation, or store skipped final wrap-up text as outbound messages. Explicit channel.send deliveries are stored on the live recipient thread so replies have context.
- A schedule created from the CLI without `--origin` has no origin chat, so `channel_send` cannot infer a recipient chat. In that case the agent must either (a) pass `externalChatId` explicitly to `channel_send` after discovering it via `channel_list`, or (b) call `channel_broadcast` to fan out to every chat the persona is bound to. Broadcasts skip channel-default bindings (no `thread_id`) with a warning; the result includes `{ delivered, skipped, failed }` so the agent can tell the user which channels were unreachable.
- If the daemon log has a `schedule-migration` warning about schedules whose origin is a schedule thread, those schedules deliver nowhere. Ask the user which chat each one serves and run `npx talonctl set-schedule-origin <id> --origin <chatId> --config talond.yaml` for each listed ID. Do not delete the schedule or its thread's memory.
- The daemon must be running for schedules to fire (they live in the DB, not the config).
- After creating schedules, remind the user: schedules require a running daemon to execute.
