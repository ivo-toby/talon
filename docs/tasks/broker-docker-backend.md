# Task brief: Docker transport and container backend (Phase 2a of background Docker execution)

Status: approved by controller under Ivo's standing instruction of 2026-11-09 to run autonomously. Ivo can revoke it.

## Outcome and boundaries

Add the real `ContainerBackend` for `src/execution-broker/`. It talks to the Docker Engine HTTP API over a unix socket with `node:http`. No new dependency (the `dockerode` alternative is rejected: one more supply-chain surface for four endpoints). The authenticated broker HTTP API, the Compose service, the worker image, and Talon wiring are later tasks (plan tasks 2b, 3, 4).

Three new modules, one per slice. `docker-types.ts` is controller-owned and fixed for all slices.

- `docker-stream.ts`: `demuxDockerStream(buffer: Buffer): Result<DemuxedOutput, ExecutionBrokerError>`. Parses Docker's multiplexed stream (8-byte header: stream type, three zero bytes, uint32 big-endian size). Type 1 is stdout, 2 is stderr, 0 (stdin) is ignored, anything else is `BACKEND_FAILURE`. A truncated header or a frame longer than the remaining bytes is `BACKEND_FAILURE`. Decode each stream with one `TextDecoder`-style streaming decode so a multi-byte character split across frames survives. Errors never echo output bytes.
- `docker-client.ts`: `createDockerEngineClient({ socketPath, maxResponseBytes? }): DockerEngineClient`. Default `maxResponseBytes` is 8 MiB. If a request has a body, the client sets `content-type: application/json`. Without a body it sets no content-type. Any HTTP status is returned as `ok`. Connect errors, aborts, an already-aborted signal (no request is sent), and oversize responses are `BACKEND_FAILURE`. Error text never contains the socket path, request body, or response body.
- `docker-backend.ts`: `createDockerBackend(client, config): Result<ContainerBackend, ExecutionBrokerError>`.

Backend rules (all fixed by `docker-backend.test.ts`):

- Config validation: image must match `^[^\s@]+@sha256:[0-9a-f]{64}$`, user must be `uid:gid` with a non-zero uid, and memory, pids, cpu and tmpfs limits must be positive integers. Failure is `INVALID_ARGUMENT`.
- `createContainer` sends `POST /containers/create`. The body has the digest image, `Cmd ["sleep","infinity"]`, `NetworkDisabled true`, and no `Env`.
- The `HostConfig` of that call has `NetworkMode "none"`, `ReadonlyRootfs`, `CapDrop ["ALL"]`, and `SecurityOpt ["no-new-privileges"]`. It also has memory, pids and cpu limits and a `/tmp` tmpfs (`rw,noexec,nosuid,size=<bytes>`). It has one bind, `hostPath:mountTarget:ro|rw`.
- After create, `createContainer` sends `POST /containers/{id}/start`. If start fails, it force-removes the created container and returns `BACKEND_FAILURE`.
- `exec` sends `POST /containers/{id}/exec`. `Cmd` is argv and `WorkingDir` is the container path. It attaches stdout and stderr, sets `Tty false`, and sets no stdin, no `Env`, and no privileged flag.
- Then `exec` sends `POST /exec/{id}/start` (`Detach false, Tty false`) and demuxes the body. After that it sends `GET /exec/{id}/json` for `ExitCode`. A `Running: true` inspect is `BACKEND_FAILURE`. The abort signal of the request goes to every call.
- `removeContainer`: `DELETE /containers/{id}?force=true&v=true`. 204 and 404 are success (idempotent cleanup).
- Container IDs placed in a URL path must match `^[A-Za-z0-9_.-]+$` and must not be `.` or `..`, otherwise `INVALID_ARGUMENT` and no request.
- Error messages never contain argv elements, command output, response bodies, host paths, or IDs.
- `capabilities()` returns `{ diskQuotaEnforced: config.diskQuotaEnforced }`.

Do not edit `types.ts`, `lifecycle.ts`, `allowlist.ts`, or the other accepted broker files. Also out of scope: HTTP server and token auth, Compose, worker image, `src/tools/**`, `src/core/config/**`, and `package.json`.

## Sources and open decisions

- `docs/superpowers/specs/2026-09-30-background-docker-execution-design.md`, "Isolation and resource policy" and "Failure behavior".
- `docs/tasks/background-docker-execution-plan.md`, task 2.
- Docker Engine API endpoints: container create, start and delete, exec create, exec start, and exec inspect. An exec stream without a TTY is multiplexed.
- Decided here: use raw `node:http`, not `dockerode`. The container's main process is the fixed command `sleep infinity`. The worker image must provide `sleep`, and task 3 must keep that.
- OPEN, deferred to task 2b and 3: the quota mechanism, the real-Docker integration run, and the Compose wiring. `diskQuotaEnforced` stays operator-set and defaults to false, so read-write leases fail closed.
- Not verified here: behavior against a real Docker daemon. These slices are unit-tested against a fake client and a mock unix-socket server only.

## Acceptance and checks

Each slice: `npx vitest run tests/unit/execution-broker/<slice>.test.ts` and `npx eslint src/execution-broker/<file>.ts`. Whole broker stays green: `npx vitest run tests/unit/execution-broker/` and `npx tsc --noEmit`.

| Slice | Files | Tests | Depends on |
| --- | --- | --- | --- |
| broker-docker-stream | docker-stream.ts | docker-stream.test.ts | none |
| broker-docker-client | docker-client.ts | docker-client.test.ts | none |
| broker-docker-backend | docker-backend.ts | docker-backend.test.ts | stream |

`docker-backend.ts` imports `demuxDockerStream` from `./docker-stream.js` and the types from `./docker-types.js` and `./types.js`. The test for it injects a fake `DockerEngineClient`, so it does not need `docker-client.ts`.

## Expected changes and stop conditions

- New files only: `src/execution-broker/docker-{stream,client,backend}.ts`. The controller adds exports to `index.ts` after acceptance.
- Stop and report in these cases. A slice needs a change to `types.ts`, `docker-types.ts`, or a test. A worker run takes longer than 15 minutes with no writes. Randal's machine turns slow.
- Before commit: the controller reviews the diff itself (Ivo's memory rule overrides the Codex step in CLAUDE.md).
