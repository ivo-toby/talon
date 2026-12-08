# Scripts and host safety

Read this file when the user wants agents to write scripts, or when talond logs one of the host-safety warnings in the table at the end.

A script is a small TypeScript program that an agent writes and the user approves in the chat. A schedule then runs it in a Docker container with no model step between the tool calls, so a run costs no model tokens. Use it for a routine with fixed steps, such as a morning agenda or a mail intake.

## The risk

Talon starts script containers through the Docker socket. Access to a rootful Docker socket is root on the host: anyone who can use the socket can start a container that mounts `/` and writes to it. Two things can reach the socket.

- talond itself. If an attacker gets code to run inside talond, that code has the socket.
- A persona with `nativeTools: true`. It has a host shell as the daemon user, and that shell can use the socket.

Rootless Docker runs the Docker daemon as the daemon user. Access to its socket is then equal to that user, not root. That is the setup to aim for. The script containers themselves are locked down in both modes: no capabilities, `no-new-privileges`, a read-only root filesystem, no network unless the manifest asks for it on a live run (a script with `network: true` uses the default Docker bridge, so it can reach the host, other containers on that bridge and the LAN, not only internet hosts), memory and pids limits, user `10001:10001`, and an image pinned by digest.

## Ask where Talon runs

Ask: **"Where does Talon run: a dedicated VM or server, your own laptop or desktop, or the Docker deployment?"**

| Answer | Advice |
|---|---|
| Docker deployment (`deploy/docker-compose.yaml`) | Scripts are not supported. Never mount the Docker socket into the talond container. Stop here. |
| Own laptop or desktop | Use rootless Docker (below). Keep `nativeTools: false` on every persona that other people can talk to. Do not enable scripts on rootful Docker. |
| Dedicated VM or server | Rootless Docker is the advice. Rootful Docker is acceptable only if the user accepts that a takeover of talond is root on that VM. Say this once and let the user choose. |

## Check the current state

Run these as the daemon user and show the output:

```bash
id                                                  # groups: is "docker" in the list?
docker info --format '{{.SecurityOptions}}'          # "name=rootless" means rootless
stat -fc %T /sys/fs/cgroup                           # must be cgroup2fs for limits under rootless
cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/cgroup.controllers
grep "^$(whoami):" /etc/subuid /etc/subgid
loginctl show-user "$(whoami)" -p Linger
grep -n "nativeTools: true" talond.yaml               # which personas have a host shell?
```

If `docker info` already shows `name=rootless` and `scripts.dockerSocket` points at that daemon, skip to **Enable scripts**.

## Set up rootless Docker

The user runs every `sudo` command. Never run `sudo` yourself. Give the commands one block at a time and wait for the output.

Before step 2, ask whether anything else on this host uses rootful Docker (`sudo docker ps -a`, compose stacks, other services). Step 2 turns rootful Docker off. If something else needs it, rootless Docker can run next to it, but then the daemon user must still leave the `docker` group, or the gain is gone.

1. Prerequisites. The package names are for Debian and Ubuntu with Docker's own apt repository (`docker-ce`). For other systems, point the user to https://docs.docker.com/engine/security/rootless/.
   ```bash
   sudo apt install uidmap dbus-user-session slirp4netns docker-ce-rootless-extras
   sudo modprobe nf_tables
   echo nf_tables | sudo tee /etc/modules-load.d/nf_tables.conf
   sudo loginctl enable-linger <daemon-user>
   ```
   If `/etc/subuid` or `/etc/subgid` has no line for the daemon user, add one: `sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 <daemon-user>`.

   If the `cgroup.controllers` output lacks `cpu`, `memory` or `pids`, delegate them and reboot:
   ```bash
   sudo mkdir -p /etc/systemd/system/user@.service.d
   printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
   sudo systemctl daemon-reload
   ```

2. Turn off rootful Docker and take the daemon user out of the `docker` group:
   ```bash
   sudo systemctl disable --now docker.service docker.socket
   sudo gpasswd -d <daemon-user> docker
   ```
   The group change works after a new login. A new SSH session or a reboot is the simplest way. `id` must no longer list `docker`.

3. Install rootless Docker as the daemon user, without sudo:
   ```bash
   dockerd-rootless-setuptool.sh install
   systemctl --user enable --now docker
   docker context use rootless
   ```
   If the tool asks for `modprobe nf_tables`, step 1 was skipped. Do not use `--skip-iptables`, because scripts with `network: true` then fail.

4. Check the daemon and the limits. The first command must show `rootless`. The test container must print `ok` with no warning about memory, pids or CPU:
   ```bash
   docker info | grep -iE "rootless|cgroup"
   docker run --rm --read-only --cap-drop ALL --network none \
     --memory 256m --pids-limit 64 --cpus 1 --user 10001:10001 \
     node:22-slim node -e 'console.log("ok")'
   ```
   Warnings about `cpuset` or `io` in `docker info` are harmless, because scripts do not use those limits.

5. Set the socket in `talond.yaml` under `scripts:`. The config needs a fixed path, so use the UID (`id -u`):
   ```yaml
   scripts:
     dockerSocket: /run/user/<uid>/docker.sock
   ```

The rootless daemon has its own image store. Images pulled under rootful Docker are not there, so pull the script image again in **Enable scripts**.

## Enable scripts

Do these steps after the host check above. Skip none of them.

1. Pull a Node.js 22.18+ image and copy its digest:
   ```bash
   docker pull node:22-slim
   docker image inspect --format '{{index .RepoDigests 0}}' node:22-slim
   ```
2. Add to `talond.yaml`:
   ```yaml
   scripts:
     enabled: true
     root: data/scripts
     image: node@sha256:<64 hex>
     dockerSocket: /run/user/<uid>/docker.sock   # rootless; omit for /var/run/docker.sock
   ```
3. Give the persona `script.manage:own` and `script.run:*` (see `capabilities.md`), and keep `nativeTools: false` for it.
4. Optional: ask **"Do you want scripts to use a decision model for yes/no and ranking judgments?"** If yes, add `TYPESAFE_API_KEY` and `TYPESAFE_BASE_URL` (`https://api.typesafe.ai`, or the URL of an Ollaya server) to `.env`, and optionally `TYPESAFE_MODEL`. Without both variables, the `model.decide` script tool is off. Tell the user that with the hosted API the script data goes to TypeSafe.
5. Restart the daemon. The `scripts` section is fixed for the life of the process.
6. Check the start log:
   ```bash
   journalctl -u talond -b | grep -E "scripts:|scripts are enabled"
   ```
   Explain each line with the table below.

## Personas with nativeTools

A persona with `nativeTools: true` has a host shell as the daemon user. With scripts on, that shell can use the Docker socket: under rootful Docker that is root, under rootless Docker it is the rights of the daemon user. Advise:

- `nativeTools: false` for every persona that untrusted people can talk to, such as group chats, public channels or email from anyone.
- Never `script.manage` or `script.run` on a persona with `nativeTools: true`. That agent can change the database and the script files, so the approval in the chat is no boundary for it.
- If a persona needs both a host shell and scripts, split it into two personas and let them delegate with `persona.send`.

## What the warnings mean

| Log line | Meaning | What to do |
|---|---|---|
| `scripts: the Docker daemon is rootless` (info) | The check found a rootless daemon. | Nothing. |
| `scripts: the Docker daemon is not rootless...` | The socket is root on the host. | Set up rootless Docker, or accept the risk on a dedicated VM. |
| `scripts: could not check whether Docker is rootless` | talond could not reach the socket within 5 seconds. | Check `scripts.dockerSocket` and that Docker runs. After a reboot, talond can start before the rootless daemon of the user: restart talond, and if it happens at each boot add a drop-in with `After=user@<uid>.service` and `Wants=user@<uid>.service` to the talond service. |
| `scripts: old script containers could not be removed` | The same cause as the line above, at the cleanup step. | Same as above. |
| `scripts are enabled and these personas have nativeTools: true: ...` | Listed personas have a host shell that can use the socket. The text says root under rootful Docker, and the daemon user under rootless Docker. | See **Personas with nativeTools**. The line stays as long as the combination exists. |

## How scripts work for the user

The agent finds approved scripts with `script_manage` action `search` and pins the ones it uses often, so they are listed in its system prompt (at most 10). The agent then writes a script with `script_manage`, Talon tests it and sends an approval message with a code, and the user answers `/approve <code>` in the chat. Tell the user to read the planned writes in that message: they come from a dry run on real data, and they show whether the script read the tool results correctly.

Each version has a `spec.md` in plain language. Before it writes code, the agent asks the user what the script should do and shows the specification in the chat. The approval message starts with that specification. Tell the user that they can type `/code` in the chat to see the diff of the version against its baseline, which is the last approved version, else the newest earlier version whose files load. Talon answers every message that starts with `/code` itself. It never reaches the agent. The first message names the script, the version, its state and the baseline. `/code <name>` picks a script made in that chat. If exactly one version of that script awaits approval, it shows that version. Otherwise it shows the newest version. The approval message names its baseline too, for example `Changes since v2 (approved):`. A `spec.md` with text before the first heading is refused. `/code <name> full` sends every file in full, fixtures included, with no diff. Without a baseline, `/code` sends the full files without fixtures. A bare `/code` works only when the chat has exactly one open approval. Otherwise it asks for a name. `/code` works only in the chat where the script was made. On the host, `talonctl script diff <persona> <name>` shows the same diff.
