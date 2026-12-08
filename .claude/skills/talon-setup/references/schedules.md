# Scheduled tasks

Read this file for step 6 of the setup flow, or when the user adds a schedule.

Ask: **"Do you want to set up scheduled tasks?"**

Explain what they are: the agent runs a task prompt on a cron schedule and sends results to a channel. This makes the agent proactive instead of reactive. If a task has the same steps on each run (for example: read the agenda, send an overview), suggest a script instead of a prompt: ask the agent in the chat to write and schedule a script for it. A scheduled script costs no model tokens. Keep a prompt for work that needs judgment on each run.

Recommend starting with memory grooming (required for long-term health):

```bash
npx talonctl add-schedule \
  --persona assistant \
  --channel <primary-channel> \
  --cron "0 3 */2 * *" \
  --label "Memory grooming" \
  --prompt "Run the memory-grooming task prompt"
```

Explain: without memory grooming, the agent's stored memory fills up with stale and duplicate entries. Every 2-3 days at a quiet hour is the recommended cadence.

Then offer other common schedules:

```
Suggested schedules (optional):
  a) Morning briefing (weekdays 7am) — calendar, email, Jira, GitHub summary
  b) End-of-day summary (weekdays 6pm) — recap and tomorrow preview
  c) Weekly review (Friday 4pm) — stale tickets, forgotten follow-ups
  d) Week planning (Sunday 7pm) — upcoming week overview
  e) Custom schedule
  f) Done, skip the rest
```

For each selected, the user needs a task prompt file at `personas/<name>/prompts/<prompt-name>.md`. Either use the defaults that ship with the assistant persona or help the user write one.

Create each schedule with:

```bash
npx talonctl add-schedule \
  --persona <persona> \
  --channel <channel> \
  --cron "<expression>" \
  --label "<label>" \
  --prompt "Run the <prompt-name> task prompt"
```

Common cron expressions for reference:
- `0 7 * * 1-5` — weekdays at 7am
- `0 18 * * 1-5` — weekdays at 6pm
- `0 16 * * 5` — Friday at 4pm
- `0 19 * * 0` — Sunday at 7pm
- `0 3 */2 * *` — every 2 days at 3am
