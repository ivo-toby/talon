# Execution broker as a separate service

Status: Proposed design, 2026-12-08. Branch base: `feat/talon-scripts`.

## Intent

Talon must run untrusted code, and later most tool calls, in a governed isolate. A prompt injection can steer the daemon, so the daemon must not hold more authority than its job needs. The execution broker is the component that starts isolates. Today it runs inside talond, and talond holds the Docker socket. Access to a rootful Docker socket is root on the host. This design moves the broker out of talond into its own service. After the change, talond holds no Docker socket and can itself run in a container without one.

This is the first step of a longer path:

1. Broker as a separate service (this design).
2. A general isolate API for agent tools, so that shell and filesystem tools of the agents run through the broker and not on the host.
3. A runtime per profile in `ContainerBackend` (`runc`, `runsc` for gVisor, Kata), and later a remote backend such as Sprites.
4. Egress control per profile through a proxy with an allowlist.

Sprites leaves Talon in a separate change and becomes an optional MCP server. That change is out of scope here.

## Current state

- `src/scripts/config.ts` (`buildScriptBroker`) builds an `ExecutionBroker` inside talond. It creates the Docker client with `scripts.dockerSocket` (default `/var/run/docker.sock`).
- talond also builds the operator allowlist (profiles, workspaces, grants) from its own configuration.
- `src/scripts/daemon-wiring.ts` (`reapScriptContainers`) connects to Docker at startup to remove old containers.
- The script runner uses `createLease`, `executeStream` and `revoke`. A script talks to talond through stdin and stdout of the container: tool calls go out as lines on stdout, and answers come back on stdin (`src/scripts/protocol.ts`).
- `src/execution-broker/http-server.ts` has an authenticated HTTP API with `POST /v1/leases`, `POST /v1/execute` and `POST /v1/revoke`, plus `/healthz` and `/readyz`. Nothing starts this server. The API has no streaming exec, so scripts cannot use it.
- The codex runner (`src/codex-runner/`, `deploy/talon-codex-runner.service`) is a precedent: a separate HTTP service that Docker owns, so talond gets no Docker authority.

On talon-vm the `talon` user is in the `docker` group, and two personas have `nativeTools: true`. A prompt injection on those personas gives a shell as `talon`, and `docker run -v /:/host` then gives root.

## Goals

- When scripts are enabled, talond has no access to any Docker socket.
- The broker owns its allowlist. A compromised talond cannot add a profile, a workspace or a mount.
- Scripts keep working with the same behavior, limits and messages.
- One deployment path for a host install (systemd) and one for the Docker deployment.
- Fail closed: if the broker is not reachable, a script run fails with a clear error. talond does not fall back to a local Docker client.

## Non-goals

- Agent shell and filesystem tools through the broker (step 2).
- gVisor, Kata or Sprites backends (step 3).
- Network egress control (step 4).
- Removing Sprites from Talon.
- Strong identity of the persona at the broker. The broker trusts the persona name that talond sends. Profiles and workspaces bound what a lying talond can get.

## Anti-goals

- A broker that accepts arbitrary container specs: image, mounts, capabilities or network from the request. The request names a profile and a workspace. The broker owns everything else.
- A second Docker client in talond "for maintenance". Container cleanup moves to the broker.
- A TCP listener on all interfaces by default.

## Approaches

| Approach | What it does | Trade-off |
| --- | --- | --- |
| A. Status quo plus rootless Docker | talond keeps the in-process broker. The Docker daemon runs rootless under the talon user. | Cheap. A takeover of the socket gives the talon user, not root. But talond still holds Docker authority, so the daemon container cannot be isolated, and the allowlist stays in talond. |
| B. Broker as a separate service (recommended) | The broker runs as its own process with its own configuration and the Docker socket. talond talks to it over a Unix socket with a bearer token. | talond loses all Docker authority. Needs a streaming endpoint and a deployment unit. This is the base for steps 2 to 4. |
| C. Docker socket proxy in front of talond | talond keeps a Docker client, and a filtering proxy (for example docker-socket-proxy) limits the API. | API-level filters do not limit bind mounts, privileged mode or capabilities well. The allowlist stays in talond. |
| D. Remote isolates only | Scripts run in a hosted microVM service, and there is no local Docker. | No local root risk. Adds a cloud dependency and latency. This is better as a later backend (step 3) than as the only path. |

Choice: B. Approach A stays recommended in addition. A rootless Docker daemon under the broker user limits the damage of a compromised broker.

## Design

### Process and trust boundary

- A new entry point `src/execution-broker/main.ts` starts the broker service. It reads its own configuration file, builds the `ContainerBackend` and the `ExecutionBroker`, removes old containers, and listens on a Unix socket.
- The broker runs as a separate user, for example `talon-broker`. That user has access to the Docker socket. Rootless Docker under that user is the recommended setup. The `talon` user is not in the `docker` group.
- The Unix socket has mode `0660`, and its group contains only the broker user and the talon user. The bearer token is a second check. Both are required.
- The broker configuration file is owned by the broker user and is not writable by `talon`. It holds the token, the image digest, the limits, the profiles, the workspaces with host paths and the grants.

### Broker configuration

A new YAML file, for example `/etc/talon-broker/broker.yaml`. A Zod schema in `src/execution-broker/config.ts` defines it:

- `listen.socketPath`: path of the Unix socket.
- `token`: at least 32 characters. `${ENV}` substitution is allowed, the same as `talond.yaml`.
- `docker.socketPath`: the Docker socket of the broker user.
- `image`: pinned by digest. The same rule as today (`SCRIPT_IMAGE_DIGEST_RE`).
- `limits`: worker user (`10001:10001` today), memory, pids, nano CPUs, tmpfs size. Today these are constants in `src/scripts/config.ts`. They move with the same values.
- Each profile keeps its `maxTimeoutMs`. For scripts this is the value of `scripts.runTimeoutMs` today.
- `profiles`, `workspaces`, `grants`: the `OperatorAllowlist` shape from `src/execution-broker/types.ts`.

For scripts, the operator configures the two script profiles and the script workspace that `buildScriptBroker` builds today. `talonctl` gets a command that prints this section from `talond.yaml` (`talonctl broker config`), so the migration is one command. The command only prints. The operator places the file.

### Streaming exec

Scripts need a duplex stream: stdout lines from the container, and stdin lines to the container. The HTTP API gets one new endpoint:

- `GET /v1/execute-stream` with a WebSocket upgrade (`ws` is already a dependency). The first client message is the `ExecuteInput` JSON. The broker answers with one of two frames: `{ "type": "started" }`, or `{ "type": "error", "code", "message" }` followed by a close.
- After `started`, the client sends `{ "type": "stdin", "data" }` and `{ "type": "stdin-end" }`. The broker sends `{ "type": "stdout", "data" }`, and at the end `{ "type": "result", "result" }` (the `ExecutionResult`) or `{ "type": "error", ... }`, and then closes.
- A close by the client revokes the lease. This is the same as a disconnect on `/v1/execute` today (`http-server.ts:154-161`). The server owns the revoke.
- The broker sends a WebSocket ping every 15 seconds. After two missed pongs it closes the connection and revokes the lease.
- If a send to the broker fails, the client ends the run with `BACKEND_FAILURE` and calls `revoke`.
- `BrokerApi` gets `executeStream`. The upgrade handler checks the bearer token itself, because the `upgrade` event does not pass through the request handler.
- The bearer token is checked on the upgrade request, the same as on the other routes.

The existing `/v1/execute` stays for non-streaming callers.

Frame size caps: the first frame (`ExecuteInput`) at most the existing body cap (1,000,000 bytes). A `stdin` or `stdout` frame at most 1 MiB plus 4 KiB of framing. The 1 MiB is the line cap of the script protocol (`MAX_LINE_BYTES` in `src/scripts/protocol.ts`). The stream does not apply `outputCapChars`, the same as today.

Transport: a Unix socket only, for the host install and for the Docker deployment. There is no TCP listener.

### Client in talond

- `src/execution-broker/client.ts` implements the slice of `ExecutionBroker` that scripts use (`createLease`, `executeStream`, `revoke`) over the Unix socket. It returns the same `Result` and `ExecutionBrokerError` types. `src/scripts/runner.ts` changes in one place: a lease error with code `BACKEND_FAILURE` gets the text "the script sandbox is not reachable" instead of the generic refusal.
- talond configuration: `scripts.broker.socketPath` and `scripts.broker.token`. The fields `scripts.dockerSocket` and `scripts.image` move to the broker configuration. If `scripts.enabled` is true and `scripts.broker` is missing, talond refuses to start. The error names the migration command.
- `reapScriptContainers` leaves talond. The broker removes all containers with its label at its start. It owns every container with that label.
- At its start, talond calls a new `POST /v1/reset`. The broker revokes every active lease and removes their containers. This replaces the reap that talond did at each start, so a talond restart leaks no leases.
- The broker also revokes a lease whose age is more than the `maxTimeoutMs` of its profile plus 30 seconds.
- At its start, talond reads the profiles through a new `GET /v1/profiles`. If `scripts.runTimeoutMs` is more than the `maxTimeoutMs` of a script profile, talond logs an error and uses the profile value.
- `talonctl doctor` (or the existing health check) calls `/readyz` of the broker with the token from `talond.yaml`.

### Paths

The broker mounts the scripts root by its host path. When talond runs in a container, it sees the scripts root at another path. The broker workspace configuration holds the host path. talond only names the workspace id. This rule exists today (`WorkspaceConfig.hostPath`) and does not change.

### Deployment

- Host install: a systemd unit `deploy/talon-broker.service`. It runs as `talon-broker` with `NoNewPrivileges`, `ProtectSystem=strict` and `ReadWritePaths` limited to the socket directory. Rootless Docker under `talon-broker` is the documented setup. A rootful Docker daemon with `talon-broker` in the `docker` group is the fallback, with the same startup warning as today.
- Docker deployment: a `broker` service in `deploy/docker-compose.yaml`. Only that service mounts the Docker socket. talond gets the broker socket through a shared volume and gets no Docker socket. The Talon images use one shared image with two entry points.

### Errors and limits

- Broker unreachable, a 401, or a protocol error: the client returns `BACKEND_FAILURE` with a message that names the cause, without the token. The run fails with the text "the script sandbox is not reachable".
- A wrong token or a missing socket permission is logged at the broker without the token. talond logs the HTTP status only.
- The broker keeps its existing limits: profile timeouts, output caps, argv caps, leases per profile, execs per lease.

## Testing

- Unit tests for the client against the real HTTP server with an `InMemoryContainerBackend`, over a temporary Unix socket. Cover lease, stream, stdin, abort by close, revoke, wrong token and broker down.
- The existing script runner tests run against the client with the in-memory backend, so the script behavior is proven through the new transport.
- A configuration test: talond with `scripts.enabled` and no `scripts.broker` refuses to start.
- A Docker deployment test that asserts that only the broker service mounts the Docker socket (follow `tests/unit/deploy/dockerfile.test.ts`).

## Migration

1. Install the broker unit and its configuration (`talonctl broker config` prints the section).
2. Add `scripts.broker` to `talond.yaml` and remove `scripts.dockerSocket` and `scripts.image`.
3. Remove the `talon` user from the `docker` group.
4. Restart both services.

### Grants

The broker trusts the persona name that talond sends (see Non-goals). Grants per persona name in the broker configuration therefore add friction and no real protection. Each new persona then needs a change in the broker configuration and a restart. The broker grant accepts `parentPersona: "*"` and `workerPersona: "*"`. The script setup uses `*`. Profiles and workspaces remain the boundary.

### Scripts root

- talond writes the scripts root (the SDK install and the script store). The broker mounts it read-only by its host path.
- Host install: the root is owned by `talon`, with group `talon-broker`, mode `0750` for directories and `0640` for files. The worker user in the container must be able to read the files. Under rootless Docker the uid mapping decides this. The builder checks the mapping on a real host before the documentation calls the setup supported.
- Docker deployment: the workspace `hostPath` is a path in the namespace of the Docker daemon, not of the broker container. The broker cannot check that path. The compose file mounts the same host directory into talond and names that host path in the broker configuration. The deployment test checks that the two match.
- The broker checks at startup that the image is pinned by digest and that every workspace `hostPath` is absolute. If the broker can see the path, it also checks that the path exists.

## Calls made by the author after the builder check

- Close of the stream revokes the lease. The server owns the revoke.
- Orphan leases: talond calls `POST /v1/reset` at its start, and the broker has an age limit per lease.
- Frame caps follow the script protocol (1 MiB lines), not `outputCapChars`.
- Timeout: the broker profile owns `maxTimeoutMs`, and talond reads it through `GET /v1/profiles`.
- Grants accept `*`, because the broker cannot check the persona name.
- Unreachable broker maps to `BACKEND_FAILURE`, and `runner.ts` changes in one place for the message.
- Unix socket only, also in the Docker deployment.

## Left to the builder

- Names of files and units. They follow the patterns above.
- The exact WebSocket close codes.
- Whether `talonctl broker config` also writes the token, or only a placeholder.

## Open questions for the owner

- Does the broker user get rootless Docker on talon-vm, or stay on the rootful daemon with a dedicated user for now?
- Is a short transition period with a fallback to the in-process broker acceptable, behind an explicit `scripts.broker.inProcess: true`? This design leaves it out, to avoid keeping the Docker socket path alive.
