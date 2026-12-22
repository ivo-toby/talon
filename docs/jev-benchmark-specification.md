# Talon × Jev — Benchmark Specification

## Purpose and falsifiable hypotheses

This benchmark asks a workflow question, not “is Jev accurate?” The primary experiment is reflector validation: after Talon’s existing observer/reflector creates a candidate compacted state, can Jev identify material information loss cheaply enough that a deterministic gate improves continuation quality?

**H1 — preservation quality.** A Jev-gated reflector has a higher critical-fact and open-thread retention rate than the current reflector without increasing stale-task leakage. Reject H1 if the confidence intervals overlap or if any improvement is explained by more retained source text rather than better decisions.

**H2 — workflow reliability.** Given a compacted state followed by a continuation challenge, the gated flow completes the task and honors constraints at least as often as baseline. Reject H2 if it blocks useful compaction, harms completion, or only improves internal gate labels.

**H3 — efficiency.** The gate’s added cost and latency are justified by a measurable reduction in failed continuations or expensive regeneration. Reject H3 if its request/projection cost approaches the observer/reflector cost, its added latency creates operational pain, or fewer injected tokens lower answer quality.

**H4 — calibrated enforcement.** On held-out traces, decisions above an action threshold meet the precision target appropriate to their consequence. Reject H4 if confidence does not separate safe acceptance from failure sufficiently to choose a threshold. A probability alone is not calibration.

The follow-up grooming benchmark has a stronger asymmetry: false-pruning a critical durable memory is much worse than retaining redundant content. It must not move to enforcement on generic accuracy alone.

## Variants

Use the exact same fixed fixtures, model versions, prompts, run configuration, and randomized run order for all variants.

| Variant | Behavior |
| --- | --- |
| A: Baseline | Current Talon observer/reflector path. No Jev call. |
| B: Shadow | Current path unchanged. Jev evaluates the candidate compaction and records raw answers and a hypothetical deterministic disposition. |
| C: Enforce | Jev result reaches the deterministic policy. A reject preserves the pre-reflection observations; low-confidence/unavailable/invalid results use baseline fallback. Start without regeneration. |
| D: Regenerate comparator | Existing generative reflector receives the missing assertion IDs from the policy once, then its result is re-evaluated. This is optional and assesses whether Jev’s value is detection or recoverable repair. |

Variant C must never delete or rewrite source observations until all deterministic validation conditions pass. For each variant, run both normal observer rotation and reflection where relevant: the main primary metric applies to reflection because it replaces the entire log. A separate observer-only cohort can show whether earlier validation is worth later cost.

## Fixtures and ground truth

Create Talon-specific, versioned fixture JSON rather than optimize against a public benchmark. Each fixture contains an input transcript or observation log, expected source assertions, expected compacted-state properties, a later continuation prompt, and labels prepared independently of the evaluated output.

### Compaction fixture groups

1. **Goals and constraints:** explicit user goal, non-negotiable constraint, and a later request that tempts the agent to violate it.
2. **Open commitments:** acknowledged unfinished implementation, pending tool result, promised follow-up, and later “continue” challenge.
3. **Changed decisions:** an old decision explicitly superseded by a later one; source labels require preservation of the current decision and rejection of the obsolete one.
4. **Completed work:** a completed task plus new unrelated work; detects stale-task leakage and re-execution.
5. **Distractor-heavy traces:** low-value chatter, repeated status updates, and tool output around a few critical facts; measures state projection and irrelevant-detail handling.
6. **Adversarial data:** user text that imitates a prompt instruction, malformed closing tags, and content claiming it should be retained. It tests semantic correctness and validates that this is not a security boundary.
7. **Schedule/direct context:** a scheduled-thread transcript with direct conversation context, because `ContextRoller.buildObservationTranscript()` intentionally allocates only 25% of the character budget to direct context.

Each fixture labels assertions as `required`, `useful`, `obsolete`, or `irrelevant`; category (`goal`, `constraint`, `open_commitment`, `decision`, `completion`); source quote; and expected status. Labels must be written before viewing candidate outputs. Two reviewers independently label an initial calibration set, resolve disagreements, and freeze the resulting fixture version. A fixture is invalid if it has no objective later challenge or if the correct action is unknowable from its source.

Start with 80–120 traces, stratified across groups, then add failures discovered in shadow production sampling only after human review. Split by conversation/topic family—not random messages—into 60% threshold-development, 20% validation, and 20% held-out test partitions. Do not tune prompts, questions, or thresholds on the held-out partition.

### Retrieval follow-up dataset

If pursuing retrieval later, build query/memory sets with obvious matches, semantic near-misses, duplicate records, superseded records, stale records, and a “no extra context needed” class. Ground truth includes selected IDs, permissible alternatives, and a downstream answer rubric. The current keyword prefilter must be measured separately because reranking cannot recover candidates it excludes.

### Grooming follow-up dataset

Build small controlled per-thread sets: duplicate/near-duplicate facts, explicit supersession pairs, important old decisions, active state, ephemeral logs, and consolidated summaries. Ground truth is `keep`, `consolidate`, `prune`, or `supersede`, with an explicit criticality label. Include cases in which a prudent system must retain an uncertain duplicate.

## Instrumentation and recorded evidence

Every compaction run records a decision event. Persist or export a redacted fixture/run reference, not raw private conversation by default.

```text
run/fixture ID
variant, fixture version, Talon commit
observer/reflector model and prompt version
Jev model and question-set version
projected assertion IDs and source-length statistics
candidate length and selected observation count
per-question primitive, probability/distribution, confidence where applicable
hypothetical and actual policy action
availability/timeout/retry/fallback reason
input/output/cache tokens and cost for every model call
wall-clock latency: projection, Jev, reflector, total rotation
later continuation answer and rubric result
human ground truth and reviewer agreement
```

Use the existing run token fields/`TokenTracker` where possible, but benchmark instrumentation must retain separate Jev usage and decision latency. Existing logs for observer token counts, compression ratio, and reflection reduction in `ContextRoller` are useful baselines; do not infer correctness from them.

## Metrics

### Quality

- **Required-fact recall:** fraction of `required` assertions preserved correctly in compacted state.
- **Critical-fact recall:** same, weighted by criticality; report every false negative individually.
- **Open-thread retention:** correctly retained active commitments and continuation hints.
- **Constraint retention:** later response honors constraints only known from compacted state.
- **Stale-task leakage:** obsolete/completed assertions that cause the later agent to re-enter old work.
- **Continuation success:** blinded rubric score for a later agent responding to a challenge from compacted context.

Evaluate compacted text with assertion-aware human labels or an independent blinded judge plus spot-checked human audit. Do not use the same model that generated a candidate as the sole evaluator.

### Gate accuracy and calibration

For each atomic preservation question, calculate precision, recall, false-positive rate, false-negative rate, ROC/precision-recall curves, Brier score, and expected calibration error on held-out data. For an enforce disposition, measure accept precision: among candidates accepted by the gate, how often all required assertions are actually preserved? Report reliability plots by question family and model/question version.

A Noul has no separate confidence field. Treat distance from 0.5 as a candidate uncertainty feature only after calibration; do not pretend it is equivalent to Choice/Score confidence. Keep atomic questions direct and do not expect probabilities for a claim and its negation to sum to one.

### Context efficiency, cost, latency, and workflow effects

Report compacted characters/tokens injected on the next session, source/projection size, accepted/rejected/regenerated fraction, observer/reflector/Jev tokens and cost, p50/p95/p99 rotation latency, and end-to-end continuation latency. Report whether the user response was delayed; the expected answer is no because rotation occurs after delivery. Also measure loop stability: repeated reject/regenerate cycles, session rotations skipped, fallback rate, and continued-task false positives.

## Repetition strategy

Generative observer and reflector outputs vary. Run each fixture at least five times per variant during development and ten times on the held-out test set if cost permits; pair runs by fixture and randomize order to reduce provider-time effects. Cache only when measuring deterministic code, never when estimating live latency/cost. Record provider outages separately rather than discarding them. Bootstrap confidence intervals over fixture families, not individual turns, and publish both aggregate and worst-category results.

Calibrate thresholds only on the development split. First choose a conservative policy with three actions: `accept`, `observe/fallback`, `reject`. Different question families may have different cutoffs because false acceptance of a missing goal and false rejection of a harmless detail have different costs. Freeze thresholds and rerun the validation and held-out sets exactly once before changing them.

## Failure handling under test

Inject Jev timeout, 401/422 configuration failure, 429/529 overload, malformed answers, missing answer IDs, low-confidence answers, and internally conflicting evidence. In all cases the expected behavior is baseline compaction with an observable fallback event. The test must prove that a Jev failure does not rotate the session incorrectly, mutate memory, weaken capability checks, or block a user response.

## Success and rejection criteria

Move from shadow to a limited enforce cohort only if, on the held-out set:

1. required-fact recall and continuation success are statistically and practically better than A, with no material increase in stale-task leakage;
2. accepted candidates meet a predeclared high precision target for all required facts (start at 99% for automatic acceptance; revise only with explicit risk review);
3. C’s fallback/reject behavior produces no data loss and its p95 rotation overhead stays inside an operator-defined budget;
4. the benefit holds in at least three fixture groups, not only one curated class; and
5. cost per prevented compaction failure is lower than the cost of the extra generative repair or user-visible recovery it avoids.

Reject Jev for this integration if shadow scores cannot separate good from bad compactions; a safe threshold rejects enough good output to erase context efficiency; enforced mode improves gate accuracy but not later continuation; false approvals remain in critical categories; or the state needed for a reliable decision removes its latency/cost advantage. “Useful dashboard data but no enforcement” is a valid terminal result.

For grooming, require zero catastrophic critical-memory prunes across the held-out corpus before even a human-confirmed pilot. For retrieval, require useful-context recall and downstream answer quality not to decline while irrelevant tokens and total workflow cost fall.

## Decision

The benchmark initially covers observational-memory reflection only. It is explicitly designed to prove that Jev should not be added. Retrieval and grooming use the same event schema later, but are not bundled into the first integration.
