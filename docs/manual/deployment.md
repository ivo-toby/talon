# Deployment

Run Talon from a clone — the path for native/systemd deployments and
local development. For the zero-build container path, see
[Quick start (Docker)](../../README.md#quick-start-docker) in the README.

For the full deployment walkthrough, see the [setup guide](../setup-guide.md).

## Prerequisites

- **Node.js 24+**. Talon uses `process.loadEnvFile`. Check with `node --version`.
- **Docker**. `talonctl setup` and `talonctl doctor` check that Docker is installed and running.
- **Git**, to clone the repository
- **A model provider**. Use an **OpenAI-compatible endpoint** (a hosted API, Ollama or vLLM; it needs a base URL, and an API key if the endpoint wants one), or install and authenticate **Claude Code** (`npm install -g @anthropic-ai/claude-code`), **Codex CLI** or **Gemini CLI**
- **SQLite** (ships with better-sqlite3, no separate install)

For **Codex CLI**, Talon looks for operator credentials (`auth.json`) in `CODEX_HOME` if set, otherwise in `~/.codex`. Each invocation uses a separate temporary Codex home seeded with those credentials. In Home Assistant, `CODEX_HOME` can point to persistent add-on storage such as `/data/talon/codex-home`.

## Install

```bash
git clone https://github.com/ivo-toby/talon.git
cd talon
npm install
npm run build
```

Both `dist/index.js` (the daemon) and `dist/cli/index.js` (`talonctl`) are built. Verify the build with `node dist/cli/index.js --version`. If you get a module error, confirm that Node 24 is active.

## First-Time Setup

```bash
# Run interactive setup — checks environment, creates directories, generates config
npx talonctl setup

# Add a Telegram channel
npx talonctl add-channel --name my-telegram --type telegram

# Add a persona (copies system.md from templates/ if available)
npx talonctl add-persona --name assistant

# Run database migrations
npx talonctl migrate

# Check everything is ready
npx talonctl doctor
```

`talonctl setup` runs seven steps: OS detection, Node version check, Docker availability check, data directory creation, config generation, database migrations and config validation. `talonctl migrate` creates the SQLite database at `data/talond.sqlite` and applies all migrations. `talonctl doctor` checks Node.js, Docker, config validity, database access and data directories, so run it after a config change and before you start the daemon. Fix any failure first.

Never hardcode credentials in `talond.yaml`. Use `${ENV_VAR}` placeholders and put the values in `.env` in the project root:

```bash
# .env
TELEGRAM_BOT_TOKEN=your-token-here
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
```

Talon loads `.env` at startup through `process.loadEnvFile`. Run `npx talonctl env-check --config talond.yaml` any time to list placeholders whose variables are not set. Take a backup before you migrate: `npx talonctl backup --output backups/pre-migration-$(date +%Y%m%d)`.

## Start the Daemon

```bash
# Direct
node dist/index.js --config talond.yaml

# Or via npm
npm run talond
```

A healthy start logs `daemon: starting`, one `channel connector started` line per enabled channel, `daemon: all channel connectors started` and `daemon: running`. Then send a message to the bot; the agent answers within a few seconds. The daemon logs structured JSON to stdout. Use `logLevel: info` for normal operation and `debug` when you debug connector issues.

## Deployment

Talon supports three deployment modes.

### 1. Native Daemon (systemd)

The recommended mode for Linux servers. The daemon runs as a systemd service with automatic restart on failure.

```bash
# Install the service (detects user, directory, and node path)
sudo ./deploy/install-service.sh

# Or with explicit options
sudo ./deploy/install-service.sh --user talon --dir /home/talon/talon

# Start the daemon
sudo systemctl start talond

# Check status and follow logs
sudo systemctl status talond
journalctl -u talond -f

# The daemon will auto-start on boot and restart on crash

# Enable on boot in one step
sudo systemctl enable --now talond

# Reload config without restarting
npx talonctl reload
```

The install script generates a systemd unit from `deploy/talond.service` with your paths substituted. It reads environment variables from `.env` in the project root via `EnvironmentFile`.

If Codex subscription sub-agents are enabled, add `--codex-runner` to the
install command. It installs a root-owned systemd dependency that launches the
contained runner through Docker Compose before `talond`; the daemon itself is
never given Docker-socket access. Complete the runner's one-time dedicated
Codex login when the installer prints the command, then start `talond` as
normal. See [Codex runner deployment](sub-agents.md#codex-runner-deployment).

The service includes security hardening: `NoNewPrivileges`, `PrivateTmp`, `ProtectKernelTunables`, `SystemCallFilter=@system-service`, `RestrictAddressFamilies`, and more.

### 2. Containerized Daemon (Docker)

The zero-build path — a published multi-arch image plus a starter bundle
of config templates, a `talonctl` wrapper, and guided setup skills.

```bash
curl -fsSL https://github.com/ivo-toby/talon/releases/latest/download/talon-starter.tar.gz | tar xz
cd talon-starter
./install.sh
cp .env.example .env                              # fill in secrets
cp config/talond.example.yaml config/talond.yaml  # edit for your setup
docker compose up -d
```

The image is published at `ghcr.io/ivo-toby/talond` (`:latest` and
per-release tags, linux/amd64 + linux/arm64). The bundle bind-mounts
`config/`, `personas/`, `data/`, and `userdata/` so you edit everything
from the host. The image includes GitHub CLI (`gh`); set optional `GH_TOKEN`
in `.env` for authenticated GitHub operations. The token is available to
processes launched by `talond`, so scope it to the repositories and permissions
needed. See [`starter/README.md`](../../starter/README.md) for the full walkthrough,
[`starter/docs/providers.md`](../../starter/docs/providers.md) for provider configuration, and
[`starter/docs/troubleshooting.md`](../../starter/docs/troubleshooting.md) when
something misbehaves.

To build the image yourself instead of pulling the published one:

```bash
docker build -f deploy/Dockerfile -t talond .
```

### 3. Wake-Only Mode (Timer)

For low-traffic deployments. A systemd timer wakes the daemon periodically to process the queue, then exits.

```bash
sudo cp deploy/talond-wake.service /etc/systemd/system/
sudo cp deploy/talond.timer /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable talond.timer
sudo systemctl start talond.timer
```

Default: wakes every 5 minutes. Adjust `OnUnitActiveSec` in `talond.timer`.

### Deployment Files

| File                                                       | Purpose                                           |
| ---------------------------------------------------------- | ------------------------------------------------- |
| [`deploy/talond.service`](../../deploy/talond.service)           | systemd service unit template                     |
| [`deploy/install-service.sh`](../../deploy/install-service.sh)   | Install script (generates unit, enables service)  |
| [`deploy/talon-codex-runner.service`](../../deploy/talon-codex-runner.service) | Contained Codex runner systemd dependency |
| [`deploy/docker-compose.native-runner.yaml`](../../deploy/docker-compose.native-runner.yaml) | Loopback-only native daemon runner overlay |
| [`deploy/Dockerfile`](../../deploy/Dockerfile)                   | Multi-stage talond container image (node:24-slim) |
| [`deploy/Dockerfile.sandbox`](../../deploy/Dockerfile.sandbox)   | Agent sandbox image with SDK runtime              |
| [`deploy/docker-compose.yaml`](../../deploy/docker-compose.yaml) | Example Compose setup                             |
| [`deploy/talond.timer`](../../deploy/talond.timer)               | systemd timer (wake-only mode)                    |
| [`deploy/talond-wake.service`](../../deploy/talond-wake.service) | systemd oneshot for timer-triggered wake          |
