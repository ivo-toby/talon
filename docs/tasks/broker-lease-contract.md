# Task brief: broker lease contract module (Phase 1 of background Docker execution)

Status: draft

## Outcome and boundaries

New standalone module `src/execution-broker/` implementing the execution-broker
contract with NO Docker, network, or persistent-store I/O: no Docker API, no HTTP
server, no Talon wiring. The only filesystem access is read-only path
canonicalization (`realpathSync`) in path validation. It is the pure contract
layer (types, request validation, immutable lease binding, workspace path
policy, lifecycle state machine) behind a pluggable `ContainerBackend` with an
in-memory implementation for tests. Later tasks add the real Docker backend,
the authenticated HTTP API, the Talon broker client, and the Talon host tool.

Must be delivered:

- `ExecutionBrokerError` (extends `TalonError`, bracket-code style). Error
  messages MUST NOT contain lease IDs, argv elements, or command output; they
  may name the failing field and the error code (spec AC 8).
- Request/allowlist validation for BOTH the create-lease input and the execute
  input: unknown-field rejection, profile/workspace ID format checks,
  parent→worker grant tuple check, argv/timeout bounds.
- Command shape (approved decision): `argv: string[]` only, non-empty, each
  element a string, bounded count and total length from profile. No shell
  string field; a shell is reachable only as explicit argv
  (`["bash","-lc","…"]`) if the profile image provides one.
- Path policy: workspace-relative working directory resolution (adapted, in its
  own namespace, from `src/execution-env/path-policy.ts`; do not modify that
  file). Absolute `cwd` values are rejected outright (not resolved). Rule:
  1. `lexical = path.resolve(workspaceHostRoot, cwd)`. If `lexical` is not
     within `workspaceHostRoot` → `CWD_OUTSIDE_WORKSPACE`.
  2. `real = canonicalize(lexical)` (realpath of existing ancestors, missing
     tail re-appended, as in the precedent), compared against
     `canonicalize(workspaceHostRoot)`. If `real` is outside → `SYMLINK_ESCAPE`.
  3. Return the container-side path `mountTarget + "/" + relative(realRoot, real)`.
  Security posture (approved decision): the container mount is the real
  confinement boundary; this host-side check is defense-in-depth that catches
  misconfiguration and protects broker-side path handling. Known limitation:
  symlinks with absolute container-view targets (e.g. `/epic-wiki/x`) resolve
  differently on the host and are rejected (fail-safe). Validation is
  point-in-time; a writable workspace can change after the check — acceptable
  because of the mount boundary.
- Lease store: immutable per-task binding of (taskId, personaId, profile,
  workspace, leaseId), idempotent revoke, reject unknown/mismatched/revoked
  leases. Lease IDs come from `crypto.randomBytes(32)` (base64url), opaque,
  never derivable from the binding data.
- Lifecycle orchestrator: create-lease → execute (argv + cwd + timeout) →
  structured result (`exitCode`, `stdout`, `stderr`, `stdoutTruncated`,
  `stderrTruncated`, `timedOut`) → cancel/cleanup. stdout and stderr are each
  capped at the profile output cap. Validation happens before any backend
  mutation. Cancellation and timeout always request backend container removal.
- Timeout semantics (approved decision): a command timeout makes the lease
  terminal (container removed, lease revoked); subsequent execute on that lease
  is rejected with `LEASE_REVOKED`. Talon must create a new task to retry.
- Profile bounds enforced in this layer: max timeout (requested timeout must be
  ≤ profile max), output cap, max concurrent executions per lease and max
  active leases per profile (`CONCURRENCY_LIMIT`).
- Disk-quota guard: `ContainerBackend` exposes `capabilities(): { diskQuotaEnforced: boolean }`.
  Creating a lease for a read-write workspace when `diskQuotaEnforced` is
  false is rejected with `QUOTA_UNENFORCEABLE` (spec "Isolation and resource
  policy": reject write-enabled profiles if the disk bound cannot be enforced).
- `ContainerBackend` interface + `InMemoryContainerBackend` (create/remove/exec
  on a synthetic container record; configurable `diskQuotaEnforced`; exec
  returns a test-controllable promise so cancel-while-running and timeout are
  deterministic). The real Docker backend is NOT part of this task.

Error codes (`ExecutionBrokerErrorCode`): `INVALID_ARGUMENT`, `GRANT_DENIED`,
`UNKNOWN_PROFILE`, `UNKNOWN_WORKSPACE`, `CWD_OUTSIDE_WORKSPACE`,
`SYMLINK_ESCAPE`, `LEASE_NOT_FOUND`, `LEASE_MISMATCH`, `LEASE_REVOKED`,
`TIMEOUT_EXCEEDS_PROFILE`, `CONCURRENCY_LIMIT`, `QUOTA_UNENFORCEABLE`,
`BACKEND_FAILURE`.

Out of scope (unchanged): Docker daemon calls, HTTP/token auth (later tasks),
`src/tools/host-tools*`, `src/subagents/**`, `src/core/config/**`,
`src/execution-env/**`, root `sandbox` config, package.json (no new deps),
any change to Sprites behavior or `execution.env`.

## Sources and open decisions

- `docs/superpowers/specs/2026-09-30-background-docker-execution-design.md`,
  sections "Request and workspace contract", "Execution flow",
  "Isolation and resource policy", "Failure behavior", "Implementation
  sequence" step 1: contract, immutable binding, fail-closed, validation
  before launch, bounded output, concurrency bound, quota fail-closed.
- `src/execution-env/path-policy.ts` (canonicalizePath, isWithinRoot,
  resolveAllowedHostPath): realpath-aware containment precedent. It has a
  single rejection code and no separate symlink detection; the two-step rule
  above is new. Adapt in a new module; don't touch the original.
- `src/core/errors/error-types.ts:18` (`TalonError` abstract `code`), `:133`
  (`ExecutionEnvError extends TalonError`): error-class convention. Note the
  precedent echoes the input path in messages; this module must not echo
  argv/lease IDs.
- `src/execution-env/execution-env-types.ts:3-13` (status + error-code union
  shape): naming precedent for lifecycle states/codes.
- neverthrow `Result<T,E>` everywhere (CLAUDE.md + observed usage): return
  `Result`, no raw throws across module boundaries.
- Approved decisions (Ivo, 2026-10-02, in conversation): argv-only command
  shape; timeout ⇒ terminal lease; `GRANT_DENIED` for ungranted tuples;
  symlink posture (a) = mount is the boundary, host-side check is
  defense-in-depth.
- Proposed decision (needs operator OK): module location
  `src/execution-broker/`; error class lives in this module (not
  `core/errors/error-types.ts`) until a second consumer exists.
- Proposed decision: no persistent store in this task; lease store is
  in-memory. Persistence/correlation columns later ride on a
  `background_tasks` migration (task 6).
- UNKNOWN (operator): parent→worker grant source format. Brief hard-codes a
  typed `OperatorAllowlist` input object; config-file shape is decided in the
  later config task and must not be assumed here.

## Acceptance and checks

All rows: `npx vitest run tests/unit/execution-broker/` and
`npx eslint src/execution-broker tests/unit/execution-broker`. Every rejection
row also asserts the in-memory backend holds zero containers afterwards and
that the error message contains no lease ID or argv element.

| Situation | Expected result and preserved state | Source or approved decision |
| --- | --- | --- |
| Valid request against allowlist | lease created, binding immutable (frozen; mutation attempts have no effect); execute returns `exitCode/stdout/stderr/stdoutTruncated/stderrTruncated/timedOut` | spec "Request and workspace contract" |
| Output over profile cap | stdout and stderr each truncated to cap, corresponding `*Truncated` true | spec "bounded stdout/stderr" |
| Unknown extra field in create-lease input | rejected, `INVALID_ARGUMENT`, no lease, no container | spec fail-closed |
| Unknown extra field in execute input (e.g. `image`, `env`, `network`, `shell`) | rejected, `INVALID_ARGUMENT`, no exec, lease still usable | spec: never accept Docker options from the model |
| argv empty / non-string element / over count or length bound | rejected, `INVALID_ARGUMENT`, no exec | approved: argv-only |
| Ungranted parent/worker/profile/workspace tuple | rejected before lease creation, `GRANT_DENIED` | spec: operator-owned grants |
| Unknown profile / unknown workspace ID | `UNKNOWN_PROFILE` / `UNKNOWN_WORKSPACE`, no lease | spec AC 4 |
| cwd `../x`, `a/../../x` | `CWD_OUTSIDE_WORKSPACE`, no exec | brief path rule step 1 |
| cwd absolute (`/etc`, `/epic-wiki`) | `CWD_OUTSIDE_WORKSPACE`, no exec | brief: absolute rejected |
| symlink inside workspace → dir outside it (real temp dir) | `SYMLINK_ESCAPE`, no exec | brief path rule step 2 |
| symlink inside workspace → dir inside it | accepted; container path uses mountTarget + resolved relative path | brief path rule step 3 |
| execute with unknown lease / revoked lease / lease whose taskId or personaId differs from caller | `LEASE_NOT_FOUND` / `LEASE_REVOKED` / `LEASE_MISMATCH`, no backend mutation | spec: lease revocation, per-call binding check |
| revoke twice | second revoke is ok, no error, no extra backend call | spec: idempotent cleanup |
| requested timeout > profile max | `TIMEOUT_EXCEEDS_PROFILE`, no exec | spec: broker enforces own maximum |
| command exceeds timeout (fake timers) | `timedOut=true`, container removed, lease revoked; next execute → `LEASE_REVOKED` | approved: terminal lease |
| cancel while exec promise pending | backend remove requested, pending execute resolves as cancelled, next execute → `LEASE_REVOKED` | spec cancellation |
| concurrent exec beyond per-lease limit / lease beyond per-profile limit | `CONCURRENCY_LIMIT`, no extra container/exec | spec AC 6 |
| read-write workspace with `diskQuotaEnforced=false` | `QUOTA_UNENFORCEABLE`, no lease | spec quota fail-closed |
| backend create/exec throws or errs | `BACKEND_FAILURE`, container (if created) removal requested | spec fail-closed |

Test design is owned by the controller (outer agent): fake timers
(`vi.useFakeTimers`) or an injected clock for timeouts; a controllable exec
promise in `InMemoryContainerBackend` for cancel-while-running; real temp
directories (`fs.mkdtempSync`) for symlink rows, removed in `afterEach` so
cleanup runs on assertion failure. The worker implements against those tests.

Test-writing approval: covered by this brief (new tests only under
`tests/unit/execution-broker/`). Verification limitation: no real Docker runs
in this task (by design); Docker behavior is a later task's acceptance.

## Expected changes and stop conditions

- `src/execution-broker/{types,errors,allowlist,path-validation,lease,lifecycle,container-backend,index}.ts`: new files only.
- `tests/unit/execution-broker/*.test.ts`: new tests only.
- `src/core/errors/error-types.ts`: expected unchanged.
- Stop and ask if: spec meaning changes, a needed repo fact is missing, tests
  for existing modules must change, or implementation needs new dependencies
  or a persistent store.
- Before commit: Codex (GPT-5.4) review per CLAUDE.md; commit only with no
  critical/high/medium findings.

## Approval and handoff

Approval: pending operator review of this brief (registered in TinySDD;
`task approve` only after Ivo approves in conversation).

Evidence: (to be filled by controller after checks run in this harness)

Remaining work or concerns: phases 2–7 of the plan are separate, dependent
tasks (docker backend + compose, worker image pinning, backgroundAgent
config/grants + broker client, execution.command host tool, task
lifecycle/status semantics, wiki workspace E2E + docs). Deployment-shape
choice (Compose broker vs host-side supervisor) is still OPEN and does not
block this task.

## Slices (approved by Ivo 2026-10-02; supersedes single-task execution)

The single task produced four empty patches (docs/reviews/broker-contract-single-task.md).
The outcomes above are delivered as five TinySDD tasks. `types.ts` is
controller-owned and fixed for all slices. Each slice's tests import its module
directly (not `index.ts`). Accepted slice patches are applied to the project
before a dependent slice runs.

| Task | Files | Tests | Depends on |
| --- | --- | --- | --- |
| broker-errors-lease | errors.ts, lease.ts | errors-lease.test.ts | — |
| broker-path-validation | path-validation.ts | path-validation.test.ts | S1 |
| broker-memory-backend | container-backend.ts | container-backend.test.ts | S1 |
| broker-allowlist | allowlist.ts | allowlist.test.ts | S1 |
| broker-lifecycle | lifecycle.ts, index.ts | broker-contract.test.ts, lifecycle.test.ts | S1–S4 |

Allowlist module API (new, defined by allowlist.test.ts): `parseCreateLeaseInput`,
`parseExecuteInput` (shape only), `checkArgvBounds(argv, profile)`,
`findGrant(allowlist, input)`; LeaseStore adds `activeCount(profile)`.
Worker: thinking medium, 30 min per slice. Each slice check:
`npx vitest run tests/unit/execution-broker/<slice>.test.ts` plus eslint on its files.
