# Implementation plan: background Docker command execution

Derived from `docs/superpowers/specs/2026-09-30-background-docker-execution-design.md`
(spec). Each task is registered in TinySDD with its own brief when work starts;
briefs trace to this plan and the spec. Branch: `spec/background-docker-execution`.

Sequencing rule: no task starts until its dependencies are accepted in TinySDD.

Per-task gates (CLAUDE.md): implementation happens on a `feat/…` branch cut
from this spec branch; before every commit, a Codex (GPT-5.4) review must
report no critical/high/medium findings.

## Task chain

### 1. broker-contract — pure contract module (registered, pending_approval)

- Delivers: `src/execution-broker/` types, request validation, immutable
  lease store, workspace path policy, lifecycle behind `ContainerBackend`
  (in-memory impl). No I/O.
- Brief: `docs/tasks/broker-lease-contract.md`.
- Checks: `npx vitest run tests/unit/execution-broker/`, eslint on touched paths.
- Spec criteria covered (partially, in isolation): 2, 4, 6 (concurrency,
  timeout max, output cap, quota fail-closed guard).
- Approved decisions: argv-only commands; timeout ⇒ terminal lease;
  `GRANT_DENIED` for ungranted tuples; mount is the confinement boundary,
  host-side symlink check is defense-in-depth.

### 2. broker-docker-backend — real Docker transport + authenticated API

- Delivers: real `ContainerBackend` speaking the Docker Engine HTTP API over
  `/var/run/docker.sock` (raw HTTP via `node:http` — no new dependency;
  alternative `dockerode` is a decision to make in the brief); hardened
  container params (read-only rootfs, non-root UID, cap-drop ALL,
  no-new-privileges, seccomp default, tmpfs size bound, no env inheritance,
  network none by default); token-authed HTTP API exposing exactly
  lease-create / exec / cancel / cleanup / /readyz; per-call binding
  revalidation; metadata-only logs; absolute per-command deadline.
  Implements `ContainerBackend.capabilities().diskQuotaEnforced` truthfully
  (task 1 refuses read-write leases when false). Working directory is set via
  exec `WorkingDir` using the container-side path from task 1's path policy.
- Reuses: `createCodexRunnerHttpServer` auth pattern
  (`src/codex-runner/http-server.ts`).
- Depends on: 1. Also produces the Compose service definition (broker only;
  no socket mount for talond).
- Spec criteria: 4, 5, 6 (container-side bounds), 8 (broker logs), 9 (startup
  recovery of orphans lives with the broker's own reconcile).
- Checks: unit tests against a socket-mock HTTP server; optional integration
  guarded by a real docker socket presence flag (documented, skipped locally
  if unavailable).

### 3. worker-image — pinned worker image

- Delivers: worker image derived from `deploy/Dockerfile.sandbox` (already
  non-root/read-only-rootfs/cap-drop hardened), build script producing an
  unpinned + a digest-pinned manifest, Compose wiring. Broker config consumes
  the digest, never a tag.
- Depends on: 2 (image contract fixed).
- Spec criteria: 5 (container posture), 6 (bounded tmpfs/limits in image).

### 4. talon-config-grants — Talon config + operator grants + broker client

- Delivers: `backgroundAgent.commandExecution` schema (enabled, runnerEndpoint,
  runnerToken, taskGrants: parentPersona/workerPersona/profile/workspace);
  Talon-side broker HTTP client (lease-create / exec / cancel / cleanup /
  readyz, bearer auth, abort-signal propagation, lease ID never logged);
  broker-side allowlist config format (image digest, workspace→host-path map,
  mounts mode, limits, network policy); fail-closed validation; docs for
  `config/talond.example.yaml`.
- Explicitly avoids the dormant root `sandbox` block (spec: PR #192 removes it).
- Depends on: 2 (API contract) — parallel track with 3 after 2.
- Spec criteria: 2 (operator-owned grants), 4 (missing runner / bad auth).

### 5. execution-command-tool — new capability-gated host tool

- Delivers: `execution.command` tool (new name; `execution.env` untouched and
  still Sprite-specific) in `src/tools/host-tools-mcp-server.ts` +
  `host-tools-bridge.ts`; handler authorizes per call using trusted bridge
  auth (`registerRunAuthentication` context) + lease binding; redacted
  telemetry on all three layers (provider observations, bridge, broker);
  tool-output cap integration consistent with `mcp-per-server-limits`
  (`fetch_tool_output` recovery unchanged).
- Timeout budget: `src/tools/tool-timeouts.ts` sets
  `HOST_TOOLS_REQUEST_TIMEOUT_MS = 5 min`, `HOST_TOOLS_TIMEOUT_GRACE_MS = 5 s`,
  and `getHostToolRequestTimeoutMs` only special-cases `persona.*`. Either add
  an `execution.command` branch (profile max + response/cleanup grace) or cap
  profile max below 5 min minus grace and cleanup time. Decide in the brief.
- Depends on: 1 (contract types), 2 (API contract), 4 (config + client).
- Spec criteria: 1, 2, 8.

### 6. task-lifecycle-status — lease acquisition + true task semantics

- Delivers: task creation validates parent→worker grant and acquires the
  immutable lease before the provider run starts; binding persisted in
  `background_tasks` (new migration, mirroring 008's pattern); lease revoked
  on every terminal path (complete/fail/cancel/timeout); cancel propagates to
  broker; execution outcome recorded separately from provider exit and
  reflected in `status` + truthy parent notification; daemon startup recovery
  wired to broker reconcile.
- UNKNOWN (operator, decide in brief): what the spec's "profile-defined
  completion check" is — exit-code rule, marker file, or agent-reported
  result — and how recoverable non-zero exits differ from infrastructure
  failure.
- Depends on: 4, 5.
- Spec criteria: 7, 9, 10, 11.

### 7. wiki-workspace-e2e — epic-wiki binding + end-to-end proof + docs

- Delivers: `epic-wiki` workspace mapping (host path ↔ `/epic-wiki` inside
  Talond as seen today), updated wiki-maintenance invocation, docs per repo
  rule — CLAUDE.md requires README, `.claude/skills/`, CLAUDE.md; the Codex
  mirrors AGENTS.md and `.agents/skills/` must be kept in sync too, plus
  selfdoc and `config/talond.example.yaml` — end-to-end acceptance
  run: OAuth MCPs active, native shell tools absent, `execution.command`
  reaches the wiki workspace in a disposable container, secret sentinels
  absent from logs/traces, non-command task unaffected.
- Depends on: 1–6.
- Spec criteria: 1–11 final verification pass.

## Verification strategy

- Every task: vitest suite for its slice at the 80% coverage gate + eslint.
- Tasks 2, 6 additionally verified by a scripted integration run when a Docker
  socket and the built image exist locally; skipped runs are recorded as
  skipped, not passed.
- Task 7 is the acceptance pass against the spec's 11 criteria and produces
  the evidence file referenced in `tinysdd task review`.

## Risks

- **Workspace quota** (AC 6): Docker bind mounts don't enforce quotas;
  `--storage-opt` needs block-storage drivers. Plan: quota-backed volume or
  host-level enforcement + fail-closed check; the exact mechanism is the
  number-one review item for task 2/3.
- **Deadline fitting** (AC 6): broker command deadline must be strictly below
  host-tool/MCP transport timeouts with response+cleanup grace; measured in
  task 5's integration.
- **PR #192** removes the root sandbox config; this plan doesn't touch it.
  If it lands mid-stream, only task 4's context changes.
- **Status semantics** (AC 7) touches a shared module (`background-agent-manager`);
  task 6 carries a regression guard: all existing background-task tests must
  stay green untouched.

## Estimate

Task totals from the sizing pass: ~11–19 engineer-days; tasks 1–2 ≈ 4–7,
3 ≈ 1–2, 4 ≈ 0.5–1, 5 ≈ 1–2, 6 ≈ 2–3, 7 ≈ 2–4 (incl. docs + e2e).