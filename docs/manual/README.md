# Talon manual

The reference for Talon, in reading order. The [project README](../../README.md) has the overview and the Docker quick start.

1. [Deployment](deployment.md): run Talon from source, as a systemd service, in Docker, or in wake-only mode.
2. [Configuration](configuration.md): the `talond.yaml` file, its sections and environment variable substitution. The [Config reference](config-reference.md) lists every field, type and default.
3. [Architecture](architecture.md): message flow, the durable queue, memory, the data model and the project layout.
4. [Providers](providers.md): the model runtimes (Claude Code, Gemini CLI, Codex CLI, OpenAI-compatible) and how to configure them.
5. [Channels](channels.md): Telegram, Slack, Discord, WhatsApp, email and terminal, and how to run several connectors. [Telegram topic workspaces](telegram-topics.md) turns a forum group into separate conversations.
6. [Personas](personas.md): persona configuration, templates and capability labels.
7. [Skills and MCP](skills-and-mcp.md): skill formats, lazy loading, MCP servers and OAuth.
8. [Sub-agents](sub-agents.md): small models for mechanical tasks, model overrides, failover and the rolling context window.
9. [Background agents](background-agents.md): long-running provider workers next to the foreground conversation.
10. [Scheduling](scheduling.md): cron schedules, schedules that run a script, and task prompt files.
11. [Scripts](scripts.md): approved TypeScript routines that a schedule runs in a Docker container without a model.
12. [Images](images.md): image upload, the vision sub-agent, retention and limits.
13. [Browser voice](voice.md): the authenticated WebRTC voice channel.
14. [Agent-to-agent (A2A)](a2a.md): personas that hand tasks to each other.
15. [Execution environments](execution-environments.md): sandboxed Sprites VMs for background work.
16. [Security](security.md): capabilities, provider-native tools, the host-tools bridge and secrets.
17. [Observability](observability.md): Langfuse traces and token usage.
18. [CLI reference](cli.md): every `talonctl` command.
19. [Development](development.md): build, test, lint and contribute.
20. [Host tools](host-tools.md): the built-in MCP tools that the agent calls, with their arguments and capability labels.
