# Talon × Jev — Architecture Decision

## Problem

Talon already asks generative sub-agents to make several narrow decisions: the memory retriever ranks candidates after a keyword prefilter; the memory groomer decides to keep, prune, or consolidate entries; the session observer records a compact state; and the reflector rewrites that state when it grows. These calls are not merely artifact generation. They determine which history survives and reaches the next agent session.

The concrete risk is not generic “better AI.” It is loss or pollution of continuation state. `ContextRoller.checkAndRotateOM()` converts new transcript turns into observations, persists them, and later replaces every observation with one generative `consolidatedLog` (`src/daemon/context-roller.ts`). `ContextAssembler` then treats that log as the prior state for the next session (`src/daemon/context-assembler.ts`). A fluent but incomplete observation can drop an unresolved task, user constraint, or important decision. Conversely, retaining too much history causes noisy prompts and re-entry into old work—the code explicitly caps replay at 20,000 characters to prevent that.

The present grooming path has a more acute safety problem. `memory-groomer` calls a generative model over every selected item and then directly deletes records for `prune`; consolidation inserts a generated replacement before deleting its sources, but is not one transaction (`src/subagents/default/memory-groomer/index.ts`). IDs are filtered against the fetched set, but semantic action correctness is delegated to the model. A wrong prune can be permanent.

Jev is worth considering only where it can make a narrow, observable judgment that deterministic Talon policy can consume. It must not replace generative artifact creation, database safety, capability enforcement, or numerical policy.

## Relevant current architecture

| Path | Current responsibility and seam |
| --- | --- |
| `src/daemon/context-roller.ts` | Rotates at deterministic context-usage ratio (default 0.4), calls observer/summarizer, persists state transactionally, rotates provider session, and triggers reflection past a deterministic character threshold (default 40,000). |
| `src/daemon/context-assembler.ts` | Selects newest observation plus older observations inside 20,000 chars; attaches continuation hints only when stored metadata says the task is incomplete; scopes replay by `rotatedThroughTs`. |
| `src/subagents/default/session-observer/index.ts` | Generatively extracts structured observations, `taskComplete`, continuation hints, and memory updates from a fenced transcript; validates only the JSON shape and defaults ambiguous completion to `true`. |
| `src/subagents/default/session-reflector/index.ts` | Generatively rewrites the full observation log into a shorter log; accepts any non-empty generated text. |
| `src/subagents/default/memory-retriever/index.ts` | Deterministic keyword filter; returns keyword order for at most ten candidates, otherwise uses generative JSON ranking with a relevance floor of 0.3 and falls back to keyword results on malformed output. |
| `src/subagents/default/memory-groomer/index.ts` | Generative structured action plan, then direct keep/prune/consolidate mutation. It preserves generated content before deleting sources but lacks semantic confirmation and transactional grouping. |
| `src/core/database/repositories/memory-repository.ts` | Compound thread/item keys and explicit SQLite transaction support. This owns mutation atomicity. |
| `src/tools/tool-filter.ts`, `src/tools/host-tools-bridge.ts` | Capability-to-tool mapping, authenticated bridge request checks, fail-closed capability resolution, handler dispatch, timeout, and tracing. |
| `src/usage/token-tracker.ts` | Persists aggregate input/output/cache token and cost fields by run, useful for workflow-level comparisons. |

The context-rotation lifecycle begins after response delivery (`src/daemon/agent-runner.ts:1139-1163`), so an asynchronous validation gate there can avoid increasing user-visible reply latency. It must not cause a session to rotate before the existing observer result is safely persisted.

## Jev capabilities that matter

Jev evaluates one JSON/string state against independent typed questions. A `Noul` returns a yes probability; `Choice` returns a closed-set selection, distribution, and confidence; `Score` returns an ordered rubric result, distribution, and confidence. Questions in one request share state but are independent, and TypeSafe says they are evaluated in parallel. The application owns branching, thresholds, weights, and follow-up requests.

That maps to Talon only when state is deliberately small and the output is a single semantic judgment. The official jaggedness guidance matters more than the marketing: Jev is literal; it is weak at counting, arithmetic, dates, multi-hop indirection, generation, and large irrelevant state. It does not treat state as hostile by default. Its probabilities do not guarantee complementary or other structural invariants across separately worded questions. Therefore the integration must project the minimum state, use one direct wording, enforce identities in code, and preserve the existing prompt-injection framing.

The TypeScript seam is small: `@typesafe-ai/sdk` exposes `TypeSafeClient`, `choice`, and `systemOne({ state, questions })`. The API includes model, typed answers, and token usage; it can return 401, 422, 429, and 529. Those details imply a separate optional adapter with bounded timeout, retry policy, model/version logging, and a typed result that is safe to ignore. It should not be added as a general “semantic policy engine.”

## Deterministic / semantic / generative boundary

| Decision | Owner |
| --- | --- |
| Context ratio, character budgets, observation selection/order | deterministic Talon |
| Create observation or consolidated prose | generative observer/reflector |
| Does generated compacted state preserve a named constraint/open thread? | Jev candidate |
| Which source fields and transcript range enter a Jev state | deterministic Talon |
| Capability grant, approval requirement, bridge authentication, schema validation | deterministic Talon |
| Whether a tool is useful | deferred Jev candidate, never authorization |
| Candidate retrieval / keyword match / top-K bounds | deterministic Talon |
| Candidate semantically supports the current intent | Jev candidate |
| Generate a memory merge | generative model |
| Duplicate/supersession judgment among pre-grouped memories | Jev candidate |
| Database inserts, deletes, transaction, provenance and retention policy | deterministic Talon |

## Candidate integrations

### 1. Observational-memory preservation validation — primary

**Current mechanism:** observer emits observations and continuation metadata; the reflector later emits a replacement log. Outputs are shape-checked, not semantically checked.

**Jev state:** compact source facts assembled deterministically from the pre-rotation transcript: explicit user requests, assistant commitments, detected open items, stated constraints, plus generated candidate observation/log. Do not send the entire 100,000-character transcript. Each source assertion retains a stable ID and short quoted span.

**Atomic questions:** for each source assertion: “Does `candidate` preserve assertion `source[i]` without changing its status?”; separate Nouls for current goal, unresolved commitment, critical constraint, and stale/completed-task leakage. Avoid a single “is this a good summary?” question.

**Primitive:** batched Noul questions. A `Choice` is not useful because the system must preserve multiple independent facts.

**Deterministic consumer:** calculate required-fact coverage from question probabilities; decide accept, retry once with the missing assertion list, or retain current observations. It never makes Jev write text. Low confidence, invalid output, timeout, overload, injection alarm, or contradictory results mean accept existing normal behavior and record that validation was unavailable.

**Expected benefit:** fewer destructive compaction failures without placing delay in the response path. The gate is naturally sparse: only context rotation/reflection, not each turn.

**Failure modes:** projected state may omit the fact whose loss matters; a candidate can preserve wording but distort relationships; a high-confidence false approval is possible; an extra generative retry can increase total cost. The test must expose all of these.

**Benchmarkability:** excellent. Held-out long traces have labelled goals, constraints, open threads, completed work, and later continuation questions. This gives a direct workflow outcome rather than a proxy classification score.

**Complexity:** moderate, isolated behind a disabled adapter and a shadow/enforce mode. It needs a fact-extraction fixture representation, decision event storage, and one adapter—not a new general policy layer.

### 2. Memory grooming semantic admission — follow-up only

**Current mechanism:** `memory-groomer` combines candidate generation, semantic action selection, merge writing, and mutations.

**Jev state:** two or more pre-grouped memory records plus deterministic metadata: type, age bucket, named key, and any explicit supersession reference. Candidate grouping must be deterministic (same key, known type, or a bounded lexical/embedding shortlist).

**Atomic questions:** `likely_duplicate`, `newer_record_supersedes_older`, `older_record_contains_unique_durable_information`, and `safe_to_prune`. Keep “safe to prune” deliberately narrow: a negative answer means do nothing.

**Primitive:** Noul for safety and uniqueness; Choice only for a closed action proposal if the action is not an authority.

**Deterministic consumer:** by default record a shadow recommendation. If later enforced, Jev may block a generative prune recommendation or require human/secondary review; it must not authorize deletion. A transaction inserts provenance and the surviving record before source removal.

**Expected benefit:** reduce catastrophic delete risk and make existing generative grooming measurable.

**Failure modes:** current grooming does not separate semantic grouping from generated merge text; state grows quickly; safe retention bias can make the system do nothing; destructive error asymmetry demands a very high measured threshold.

**Benchmarkability:** good with labelled controlled memory sets, but it needs a new safe mutation/provenance design. This is why it is second, not first.

**Complexity:** high relative to the experiment because the current implementation directly mutates after one model call.

### 3. Retrieval admission — deferred

**Current mechanism:** keyword filtering, deterministic shortcut at ten candidates, or generative relevance ranking.

**Jev state:** query, one candidate, candidate metadata, and the already selected set; state must stay one query–candidate pair per request to avoid pair ambiguity.

**Atomic questions:** `relevant_to_current_intent`, `adds_information_not_already_selected`, `likely_stale_or_superseded`, and optionally `worth_context_tokens`.

**Primitive:** batched Nouls per candidate. The deterministic consumer limits top-K, sorts only after a stable eligibility test, and preserves fallback keyword behavior.

**Expected benefit:** could replace a free-form JSON-ranking call and inject fewer irrelevant memories. TypeSafe’s own RAG cookbook makes this shape plausible, but it does not prove the value on Talon memories.

**Failure modes:** current candidate recall is weak because keyword filtering can exclude semantic matches before Jev sees them; per-candidate cost scales with K; no embedding path exists today; state can carry untrusted content. Benchmark only after the compaction experiment establishes the adapter and observability.

**Benchmarkability:** good, but answer-quality evaluation is harder than fact-preservation evaluation.

**Complexity:** moderate, but lower expected immediate value than compaction validation.

### 4. Tool-call usefulness — reject for now

Tool usefulness is superficially Jev-shaped but occurs on the latency-critical agent loop and often requires task-state reasoning across multiple steps. It cannot decide permission, schemas, filesystem boundaries, network policies, approval, authentication, or destructive rules. Talon already exposes tools only by capability and rechecks that authorization in its authenticated bridge. Adding a synchronous semantic check would add a vendor dependency and false-negative task failures where every call is visible to the user. Reconsider only for explicitly expensive, reversible read tools after a measured tool-waste problem exists.

## Recommendation

Run one primary experiment: **shadow-mode and then confidence-gated validation of observational-memory compaction**, beginning with the reflector output, not every observer output. Reflection is infrequent, replaces all current observations, and has the clearest destructive failure mode. In shadow mode it records Jev’s independent preservation results but does not influence insertion, deletion, rotation, or prompts. In enforce mode it may reject a reflector replacement and retain the existing observation set; one bounded generative retry is optional and only after calibration.

The possible follow-up is grooming **veto**, not autonomous grooming: Jev can flag generated prune/consolidate actions for retention/review after deterministic grouping and before mutation. Retrieval validation and tool-call checks are deferred.

Smallest architecture: a `semantic-decisions` adapter exposes `validateCompaction(input): Result<CompactionDecision, Unavailable>`. Configuration is `off | shadow | enforce`; the default is `off`. It takes only projected source assertions and candidate text, calls Jev once with batched Nouls, returns raw probabilities plus model/version/usage/latency, and does no mutation. `ContextRoller.maybeReflect()` owns the fallback: unavailable or uncertain results keep current behavior; an enforced rejection preserves the old observations. Existing SQLite transaction logic remains the only mutation authority.

## Non-goals

- No Jev-backed permission, approval, capability, schema, auth, sandbox, filesystem, network, or destructive-operation decision.
- No model-routing framework or Jev check on every thought/tool call.
- No replacement of the observer, reflector, summarizer, or generated merge text.
- No invented global confidence threshold and no claim that Jev probabilities are calibrated for Talon before measuring them.
- No shared memory-semantics layer with Postgram without a separately agreed ownership boundary.

## Risks

Jev may be too literal or too weak for fragmented transcript facts; projecting state may cost nearly as much as the generation it validates; a high-confidence false pass may be worse than no gate; and a retry can make a rare context rotation expensive. The system must log model version and question version because calibration drifts with either. Since source transcript content is untrusted, validation state needs the same data framing and adversarial fixtures as observer prompts; the Jev result is convenience evidence, never a security signal.

## Decision log

1. The primary issue is preservation of continuation state, not generic semantic ranking.
2. Reflection is the smallest high-leverage gate because it replaces accumulated observations and is off the response path.
3. Jev validates candidate text; generative models create it; deterministic code owns all state transitions.
4. Shadow data and workflow outcomes choose thresholds. A configured number before data is a hypothesis, not policy.
5. Grooming requires a safe mutation redesign before enforcement and is therefore a follow-up.
6. Tool validation is rejected until a concrete measured waste problem outweighs added latency and reliability risk.

### Sources

- https://docs.typesafe.ai/introduction
- https://docs.typesafe.ai/concepts/state
- https://docs.typesafe.ai/primitives
- https://docs.typesafe.ai/confidence
- https://docs.typesafe.ai/model-jaggedness/jev-1.13
- https://docs.typesafe.ai/sdk/javascript
- https://docs.typesafe.ai/api
