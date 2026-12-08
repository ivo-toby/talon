# talonctl commands

Every config change goes through these commands. Skill formats for `add-skill` are at the end.

| Command | Purpose |
|---------|---------|
| `npx talonctl setup` | Bootstrap (dirs, config, migrations) |
| `npx talonctl add-channel --name <n> --type <t>` | Add a channel |
| `npx talonctl add-persona --name <n>` | Scaffold persona + add to config |
| `npx talonctl add-skill --name <n> --persona <p> [--format <fmt>]` | Add a skill to a persona |
| `npx talonctl bind --persona <p> --channel <c>` | Bind persona to channel |
| `npx talonctl unbind --persona <p> --channel <c>` | Remove binding |
| `npx talonctl add-mcp --skill <s> --name <n> --transport <stdio\|sse\|http> ...` | Add MCP server |
| `npx talonctl auth-mcp <skill>:<server>` | Authorize an HTTP MCP server with OAuth |
| `npx talonctl add-provider --name <n> --command <c> [--context both] [--type <t>]` | Add a provider |
| `npx talonctl set-default-provider --name <n> --context <ctx>` | Set default provider |
| `npx talonctl test-provider --name <n>` | Test a provider works |
| `npx talonctl list-providers` | Show all providers |
| `npx talonctl list-channels` | Show channels |
| `npx talonctl list-personas` | Show personas |
| `npx talonctl list-skills` | Show skills |
| `npx talonctl list-schedules` | Show scheduled tasks |
| `npx talonctl add-schedule --persona <p> --channel <c> --cron <expr> --label <l> --prompt <text>` | Add scheduled task |
| `npx talonctl add-schedule --persona <p> --channel <c> --cron <expr> --label <l> --script <name> [--input <json>]` | Schedule an approved script |
| `npx talonctl remove-schedule <id>` | Remove a scheduled task |
| `npx talonctl script list\|show\|diff\|runs ...` | Inspect scripts, versions, diffs and runs |
| `npx talonctl list-capabilities` | Show all available capability labels |
| `npx talonctl set-capabilities --persona <p> --allow <labels>` | Set persona capabilities |
| `npx talonctl set-capabilities --persona <p> --add <labels>` | Add capabilities to persona |
| `npx talonctl set-capabilities --persona <p> --remove <labels>` | Remove capabilities from persona |
| `npx talonctl set-capabilities --persona <p> --show` | Show persona's current capabilities |
| `npx talonctl env-check` | Audit env var placeholders |
| `npx talonctl config-show` | Show effective config for local inspection; do not paste output |
| `npx talonctl remove-channel --name <n>` | Remove a channel |
| `npx talonctl remove-persona --name <n>` | Remove a persona |
| `npx talonctl migrate` | Run database migrations |
| `npx talonctl doctor` | Validate configuration |

`config-show` masks only a fixed list of secret key names. It is not a redaction boundary for every field, such as MCP `headers`, `env` values or URLs. Read its output yourself and never paste it into the chat or a log.

## Skill formats

When adding a skill, choose a format with `--format`:

- **SKILL.md** (`--format skillmd`, recommended for new skills): Single markdown file with YAML frontmatter for metadata and markdown body for instructions. No separate prompts directory.
- **skill.yaml** (`--format yaml`, default/legacy): Separate YAML manifest file plus a `prompts/` directory for prompt fragments.

Example:
```bash
# New style (recommended)
npx talonctl add-skill --name my-skill --persona assistant --format skillmd

# Legacy style (default if --format is omitted)
npx talonctl add-skill --name my-skill --persona assistant
```
