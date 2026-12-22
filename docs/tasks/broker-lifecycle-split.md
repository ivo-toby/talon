# S5 re-split: broker lifecycle (approved by Ivo 2026-10-02)

Operator record only; not a TinySDD-bound brief. (Appending this to
broker-lease-contract.md made every accepted slice's acceptance stale, because
acceptance is bound to the shared brief's digest; that change was reverted.)

`broker-lifecycle` timed out at 15 min with zero writes
(worker-2026-10-02T14-58-13-478Z-dc97cf99: 9 reads, one ~58K-char thinking
response simulating async test timing). It stays registered but unused. S5 is
re-cut by behavior:

| Task | Files | Tests | Depends on |
| --- | --- | --- | --- |
| broker-lifecycle-core (S5a) | lifecycle.ts, index.ts | broker-contract.test.ts | S1–S4 |
| broker-lifecycle-async (S5b) | lifecycle.ts | lifecycle.test.ts (+ broker-contract stays green) | S5a |

S5a: sequential createLease/execute/revoke only (scope in its context manifest).
S5b: edits the accepted file to add timeout, cancellation via revoke, per-lease
exec concurrency and backend-failure cleanup; its manifest cites S5a's code.
