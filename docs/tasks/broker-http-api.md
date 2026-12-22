# Task brief: authenticated broker HTTP API (Phase 2b of background Docker execution)

Status: approved by the controller under the standing instruction of Ivo on 2026-11-09 to run autonomously. Ivo can revoke it.

## Outcome and boundaries

Add `src/execution-broker/http-server.ts`. It exposes the existing `ExecutionBroker` over a small HTTP API with a bearer token. The module has no Docker calls and no Talon wiring. The Compose service, the worker image, and the Talon client are later tasks.

The controller owns `http-types.ts`. It defines `BrokerApi`, `BrokerHttpServerOptions`, and the contract of this slice.

`createBrokerHttpServer(options): Result<http.Server, ExecutionBrokerError>`. The function returns a server that is not listening. The caller binds it.

Rules, all fixed by `http-server.test.ts`:

- A token shorter than 32 characters gives `INVALID_ARGUMENT`.
- `GET /healthz` needs no token and returns `200 {"ok":true}`.
- Every other route needs `Authorization: Bearer <token>`. Compare with `timingSafeEqual` after a length check. A missing or wrong token gives `401 {"ok":false,"code":"UNAUTHORIZED","error":"Unauthorized"}` and the broker is never called. Authentication runs before routing for every path except `/healthz`.
- If `isReady` resolves true, `GET /readyz` returns 200. The default is ready. If `isReady` resolves false or throws, it returns 503.
- `POST /v1/leases` passes the parsed JSON body unchanged to `broker.createLease`. Success is `201 {"ok":true,"leaseId":"..."}`.
- `POST /v1/execute` passes the parsed JSON body unchanged to `broker.execute`. Success is `200 {"ok":true,"result":<ExecutionResult>}`.
- `POST /v1/revoke` needs a JSON object with a non-empty string `leaseId`. Otherwise the answer is `400 INVALID_ARGUMENT` and the broker is not called. Success is `200 {"ok":true}`.
- A broker error becomes `{"ok":false,"code":<brokerCode>,"error":<error.message>}`. The status depends on the code.
- INVALID_ARGUMENT is 400. GRANT_DENIED and LEASE_MISMATCH are 403.
- UNKNOWN_PROFILE, UNKNOWN_WORKSPACE and LEASE_NOT_FOUND are 404. LEASE_REVOKED is 409.
- CWD_OUTSIDE_WORKSPACE, SYMLINK_ESCAPE, TIMEOUT_EXCEEDS_PROFILE and QUOTA_UNENFORCEABLE are 422.
- CONCURRENCY_LIMIT is 429. BACKEND_FAILURE is 502.
- If the broker throws or rejects, the answer is `500 {"ok":false,"code":"INTERNAL","error":"Internal error"}`. The message of the thrown error is never sent.
- A body must be valid JSON and not empty, otherwise `400 INVALID_ARGUMENT`. A body over `maxBodyBytes` (default 1,000,000) gives `413 {"ok":false,"code":"PAYLOAD_TOO_LARGE",...}`, and the server stops reading the body.
- Any other route or method gives 404 after authentication.
- There is no global request lock. Several executes can run at the same time. The broker enforces its own limits.
- If the client closes the connection before the response ends on `POST /v1/execute`, the server calls `broker.revoke(leaseId)` once. If that value is a string, it takes `leaseId` from the body. A normal finish never revokes.
- Every response has `content-type: application/json; charset=utf-8`. The server never logs and never puts the token, a lease ID, argv, or output in an error text that it creates itself.

Do not edit any other file in `src/execution-broker/`. Out of scope: TLS, rate limiting, token rotation, Compose, and Talon wiring.

## Sources and open decisions

- `src/codex-runner/http-server.ts`: the auth, `readJsonBody` and `writeJson` pattern to follow. That server allows one active request. This server does not.
- `src/execution-broker/lifecycle.ts`: the `ExecutionBroker` methods that `BrokerApi` mirrors.
- Decided here: cancel and cleanup are both `revoke`, so the API has no separate cancel route. A client disconnect during execute counts as cancel.
- OPEN, deferred to task 2c: the Compose service, the loader that builds the broker from operator config, and the real-Docker integration run.
- Not verified here: behavior with a real broker and a real Docker daemon. The tests use a fake broker on a loopback port.

## Acceptance and checks

`npx vitest run tests/unit/execution-broker/http-server.test.ts` and `npx eslint src/execution-broker/http-server.ts`. The whole broker stays green with `npx vitest run tests/unit/execution-broker/` and `npx tsc --noEmit`.

## Expected changes and stop conditions

- New file only: `src/execution-broker/http-server.ts`. The controller adds the export to `index.ts` after acceptance.
- Stop and report in these cases. The slice needs a change to `http-types.ts`, `types.ts`, or a test. A worker run takes longer than 15 minutes with no writes. Randal's machine turns slow.
- Before commit: the controller reviews the diff itself. The memory rule of Ivo overrides the Codex step in CLAUDE.md.
