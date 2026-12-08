<p align="center">
    <img src="assets/logo-inverted/talon-logo-inverted.png" alt="Talon" width="200" />
  </p>

# Talon

**Self-hosted AI agents that work where you do.**

[![Tests](https://img.shields.io/badge/tests-2135%20passing-brightgreen)](#testing)
[![Node](https://img.shields.io/badge/node-%3E%3D24-blue)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-AGPL--3.0-green)](LICENSE)
[![TypeScript](https://img.shields.io/badge/typescript-strict-blue)](https://www.typescriptlang.org)

---

## What is Talon?

Talon is an open-source runtime for long-lived AI workflows. Connect a persona to the channels and tools you already use, choose its model provider and tool boundaries, and run it on infrastructure you control.

It is for operators who want more than another chat window: a personal or small-team assistant that can retain context, run scheduled work, and use explicitly configured integrations. Talon is self-hosted software, not a hosted AI service. External model providers and MCP servers receive only the data you choose to send to them.

### Why Talon?

- **Useful across your existing tools** — connect chat channels, schedules, skills, and MCP integrations around one assistant.
- **Runs where you choose** — deploy Talon yourself and select the model endpoint and integrations that fit your needs.
- **Built to keep working** — a durable queue, persistent threads, and background execution support work that outlives a single message.
- **Explicit boundaries** — personas receive only configured host-tool capabilities; host-side effects are audit logged.
- **Composable by design** — use one persona for one job or route work among specialised personas when the workflow warrants it.

---

## Quick start (Docker)

The fastest way to run Talon — no clone, no build, no toolchain. Download
the starter bundle, add your tokens, and bring it up:

```bash
# 1. Download and extract the starter bundle
curl -fsSL https://github.com/ivo-toby/talon/releases/latest/download/talon-starter.tar.gz | tar xz
cd talon-starter

# 2. Install the talonctl helper (no sudo)
./install.sh

# 3. Configure
cp .env.example .env                              # add your bot token + provider key
cp config/talond.example.yaml config/talond.yaml  # set allowedChatIds, pick a provider

# 4. Run
docker compose up -d
talonctl status
```

The daemon image is published to `ghcr.io/ivo-toby/talond` — multi-arch
(linux/amd64 + linux/arm64), `:latest` plus per-release tags. The compose
file pulls it for you; there is nothing to build.

**Guided setup with Claude Code.** The bundle ships a setup skill — run
`claude` in the extracted folder and type `/talon-setup-docker` to be
walked through provider choice, channel config, and first boot
conversationally.

Full bundle reference: [`starter/README.md`](starter/README.md). Prefer
running from a source clone as a systemd service? See
[Quick start (from source)](docs/manual/deployment.md#quick-start-from-source).

### Is Talon a fit?

Talon is a good fit if you are comfortable operating self-hosted software and
want to connect AI to your own channels and services. It is not a consumer
assistant, a hosted SaaS, or a guarantee that an external model provider,
integration, or automation is safe without your configuration and review.

---

## Documentation

The full reference lives in [`docs/manual/`](docs/manual/README.md).

---

## License

[MIT](LICENSE)
