## Schedule Management

Use `schedule_manage` to create, list, update, or delete scheduled tasks.
Schedules run on cron expressions or fixed intervals and execute under your
persona context.
For an approved script, set `script` and leave out `prompt` and `promptFile`: it runs without a model. Never schedule a prompt that calls `script_run`.
