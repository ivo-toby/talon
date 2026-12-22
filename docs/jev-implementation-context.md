# Talon × Jev — Implementation Context

## Goal

Run a bounded, disabled-by-default experiment that validates the **existing generative session-reflector output** with TypeSafe Jev. The experiment determines whether a deterministic gate can detect material loss in compacted observational memory. It is not a replacement for Talon’s observer/reflector, a general semantic policy layer, or a tool-security feature.

## Selected experiment

Add an optional semantic-decision adapter and call it only from the observational-memory reflection path. In `shadow` mode it records a decision but changes nothing. In `enforce` mode it may reject the newly generated consolidated observation and preserve the existing observations. Begin with no automatic generative retry.

### Hypothesis

A small projected state plus batched atomic Jev Nouls can identify a compacted observation log that loses explicit goals, critical constraints, or unresolved commitments. Retaining the old log on a failed validation improves later continuation reliability more than it costs in added rotation work.

## Non-goals

- Do not use Jev to generate observations, summaries, merge text, tool arguments, or memory content.
- Do not integrate with tool authorization, capabilities, approval, schemas, bridge authentication, filesystem/network boundaries, or destructive-operation policy.
- Do not call Jev per normal turn or per tool call.
- Do not change the existing observer/reflector output format, context budgets, selection order, or database schema in the first slice.
- Do not add retrieval ranking or memory-grooming enforcement.
- Do not claim calibrated thresholds before running the benchmark.

## Existing architecture anchors

- `src/daemon/context-roller.ts` → owns rotation trigger, observer invocation, observation persistence, reflection trigger, transactional replacement of observations, and session rotation.
- `ContextRoller.checkAndRotateOM()` → writes an observation on a deterministic context-usage threshold, then calls `maybeReflect()` after response delivery.
- `ContextRoller.maybeReflect()` → reads all observations, calls `session-reflector`, and currently replaces every entry in a SQLite transaction if the returned `consolidatedLog` is non-empty.
- `src/subagents/default/session-observer/index.ts` → generatively creates observations, `taskComplete`, continuation hints, and optional named memory updates from a fenced transcript.
- `src/subagents/default/session-reflector/index.ts` → generatively rewrites the observation log and returns `{ consolidatedLog }`; it has no semantic output validation.
- `src/daemon/context-assembler.ts` → injects newest-first bounded observation history (20,000 chars), carries `rotatedThroughTs`, and surfaces incomplete-task hints. It is the downstream consumer whose context quality we protect.
- `src/core/database/repositories/memory-repository.ts` → owns `runInTransaction`, insert, delete, and compound `(thread_id, id)` semantics. Keep all mutations here.
- `src/usage/token-tracker.ts` → existing run-level aggregate token/cost tracking. Jev telemetry needs comparable but separate fields/events.
- `tests/unit/daemon/context-roller.test.ts` → unit seam for reflection transaction, failure behavior, and OM thresholds.
- `tests/integration/rolling-context-window.test.ts` → existing rotation lifecycle integration coverage.

## Proposed change

Introduce one narrow interface, e.g. `SemanticDecisionClient` under a new focused module (`src/semantic-decisions/` is preferable over adding code to memory or tools). It exposes:

```ts
validateCompaction(input: CompactionValidationInput): Promise<Result<CompactionDecision, SemanticDecisionUnavailable>>
```

`CompactionValidationInput` contains only projected assertions and candidate text:

```ts
{
  sourceAssertions: Array<{
    id: string;
    kind: 'goal' | 'constraint' | 'open_commitment' | 'decision';
    text: string;
    required: boolean;
  }>;
  candidateLog: string;
  questionSetVersion: string;
}
```

The adapter calls TypeSafe’s JavaScript SDK (`@typesafe-ai/sdk`) using `TypeSafeClient.systemOne`. It sends the candidate and assertion list as structured state and emits one direct Noul per assertion, e.g. “Does `candidateLog` preserve `sourceAssertions[3]` without presenting it as completed or superseded?” It returns raw probabilities, model identifier, token usage, elapsed time, and any provider error. It does not select a policy action.

A separate deterministic policy converts this result to `accept | reject | fallback`. Keep its configuration/thresholds versioned and explicit. Initial `enforce` policy should be intentionally conservative: `reject` only for a required assertion whose calibrated probability clearly indicates loss; low confidence/uncertainty is `fallback`, not rejection. The policy must not use arithmetic assumptions across separate Noul answers.

## Data flow

### Before

```text
all observations
  → session-reflector (generative consolidatedLog)
  → non-empty output?
  → SQLite transaction: delete all observations, insert consolidated observation
  → ContextAssembler injects compacted state on next fresh session
```

### After

```text
all observations
  → deterministic assertion projection
  → session-reflector (generative consolidatedLog)
  → semantic-decision adapter (batched Jev Nouls)
  → deterministic policy
      off/shadow: existing replacement transaction
      enforce + accept: existing replacement transaction
      enforce + reject: retain old observations, log decision
      unavailable/timeout/invalid/uncertain: existing replacement transaction, log fallback
  → ContextAssembler unchanged
```

The projection must be bounded and auditable. Do not pass the full `fullLog` plus every original message. Start from structured fixtures in the benchmark harness; production assertion extraction should not silently rely on a second unmeasured LLM. If no deterministic projection is available for a production experiment, limit the first experiment to replay fixtures rather than pretending the state is complete.

## Jev decision

### `compaction-preserves-assertion`

**State:** projected source assertion(s), their category/required flag, and the generated candidate log. Source transcript/log text is input data, never instruction.

**Atomic question:** one Noul per assertion. It asks whether the candidate preserves its factual status, not whether it is a “good summary.” Keep direct positive wording and use a criteria definition for yes/no. Split changed decisions into a current-decision assertion and an obsolete-decision leakage assertion.

**Primitive:** Noul. It gives a continuous probability suitable for a deterministic threshold. Choice/Score confidence is not needed for a multi-assertion preservation check.

**Consumer:** deterministic compaction policy. It requires all required assertion checks to pass an empirically calibrated rule; it separately rejects explicit stale-task leakage. It never creates text or deletes anything itself.

**Shadow behavior:** persist a redacted decision event containing fixture/run ID, question IDs, probabilities, hypothetical policy action, model and question-set version, timing, token usage, and eventual human/continuation outcome. Do not alter mutation behavior.

**Enforced behavior:** on reject, leave existing observation rows untouched and write an audit/observability event. On accept, execute the current `memoryRepo.runInTransaction()` replacement unchanged. Do not add a regeneration loop until the shadow benchmark says it is useful.

**Fallback:** Jev unavailable, timed out, returns malformed/missing data, has an unsupported model version, or has an uncalibrated/low-confidence result. Use the current reflector behavior and record `fallback_reason`. Never fail a user response or a rotation because Jev failed.

**Evaluation:** required-fact recall, open-thread retention, stale-task leakage, later continuation success, accept precision, calibration, cost, and p95 rotation overhead as specified in `docs/jev-benchmark-specification.md`.

## Deterministic boundaries

Talon remains authoritative for context ratio and character budgets; selecting/ordering observations; session rotation; SQL transactions; source IDs; database mutation; audit records; all retries/backoff limits; and fallback behavior. `src/tools/tool-filter.ts` and `src/tools/host-tools-bridge.ts` remain entirely outside this experiment: capability allow/deny, approval, bridge secret checks, run/thread/persona binding, tool argument schemas, network/filesystem restrictions, and timeouts are not probabilistic decisions.

## Configuration

Add a narrow config section with `mode: off | shadow | enforce`, fixed request timeout, selected Jev model, question-set version, and an explicit policy version. Default `off`. Configuration validation must reject nonsensical values and never expose secrets in logs. Do not expose free-form arbitrary questions through operator config in the first experiment; that would make measurements incomparable.

## Observability

Emit one structured semantic-decision event per attempted validation. Include only hashes/IDs or test fixture IDs for source material by default; conversation text may be sensitive. Correlate to thread/run and reflection operation. Track availability rate, timeout/rate-limit rate, fallback/reject/accept counts, question and model version, projected/candidate size, Jev usage, and elapsed time. Ensure the existing reflector reduction and observer compression metrics remain comparable.

## Benchmark requirements

Implement the benchmark harness before enabling `enforce`. Fixtures must include long traces with explicit goals, constraints, open commitments, superseded decisions, completed tasks, distractors, adversarial text, and schedule/direct-context cases. Split fixture families before tuning. Run baseline, shadow, and enforce in paired repeats. Evaluate a later continuation task, not just whether Jev agrees with labels. Add injected timeout, invalid response, and overload cases proving fallback does not change the current transaction/session behavior.

## Acceptance criteria

- `off` produces zero Jev calls and no behavior change.
- `shadow` produces decision telemetry but the exact same reflected state as baseline.
- Any Jev failure results in baseline behavior plus observable fallback, not data loss or delayed user reply.
- `enforce` never replaces observations after a deterministic reject.
- Held-out benchmark results meet the predeclared preservation, continuation, calibration, latency, and cost criteria before enabling the mode outside a test cohort.
- Existing `context-roller` unit/integration behavior continues to pass; add tests only after user approval under repository policy.

## Explicitly deferred

Memory grooming veto, retrieval admission/reranking, tool usefulness checks, model escalation, memory admission, Postgram ownership alignment, generated repair prompts, automatic confidence threshold tuning, and any persistent global probabilistic-policy abstraction.

## Decisions already made

1. Start at reflection, not individual agent turns or tool calls.
2. Jev validates candidate compaction; it does not generate it.
3. Old observations are retained on enforced rejection.
4. Jev outages degrade to current Talon behavior.
5. Thresholds and enforce eligibility come from shadow data and held-out workflow evidence.

## Open implementation questions

1. Can source assertions be extracted deterministically from the observer’s already structured output, or should the first run be fixture-only until that contract is extended?
2. Where should redacted semantic-decision events live: existing observability traces, a dedicated repository table, or benchmark-only JSONL initially?
3. What operational p95 rotation budget is acceptable for the operator, given rotation happens after reply delivery?
4. Which model/version pinning and data-retention policy satisfy Talon operators before real conversation content is sent to a third-party decision API?
