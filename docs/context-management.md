# Context Management

Talon supports provider-scoped context management for `agentRunner` providers.
This is the mechanism that decides when to rotate a long-running session, write
a compressed summary, and start the next run with a fresh session plus selected
history.

## Config Shape

Context management lives under `agentRunner.providers.<name>.contextManagement`.

```yaml
agentRunner:
  defaultProvider: claude-code
  providers:
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 1000000
      contextManagement:
        enabled: true
        triggerMetric: cache_read_input_tokens
        thresholdRatio: 0.5
        recentMessageCount: 10
        summarizer: session-summarizer
```

Fields:

- `enabled`: turns automatic summarize-and-rotate on or off for that provider
- `triggerMetric`: the metric used to decide when to rotate
- `thresholdRatio`: fraction of `contextWindowTokens` that triggers rotation
- `recentMessageCount`: recent verbatim messages injected into a fresh session. When `enabled` is true, rotation bounds the history instead: a fresh session gets every message since the last rotation (safety cap 200), so the replayed block only changes when rotation runs and prompt prefix caches stay valid. One exception: a provider without a provider-side session that uses `session-observer` gets up to 2 × `recentMessageCount` messages, because Talon observes its older messages each time the window overflows. Voice runs keep `recentMessageCount`. Otherwise the value only applies when rotation is off.
- `summarizer`: subagent name used to summarize the transcript

## Strategies

### None

Disable context management completely:

```yaml
contextManagement:
  enabled: false
```

Use this when you want uninterrupted session resumption and are willing to
accept higher latency or larger resumed sessions.

### Latency Optimization

Rotate based on resumed-context growth:

```yaml
contextManagement:
  enabled: true
  triggerMetric: cache_read_input_tokens
  thresholdRatio: 0.5
  recentMessageCount: 10
  summarizer: session-summarizer
```

This is the recommended Claude Code profile when resumed sessions start getting
slow. It rotates before the cached session grows too large.

### Cost Optimization

Rotate based on fresh input growth instead of cache reads:

```yaml
contextManagement:
  enabled: true
  triggerMetric: input_tokens
  thresholdRatio: 0.5
  recentMessageCount: 10
  summarizer: session-summarizer
```

Use this when you care more about token cost behavior than latency, especially
for providers where cached-context cost is low or unavailable.

### Codex Latency Optimization

Rotate based on Codex cached prompt reuse:

```yaml
contextManagement:
  enabled: true
  triggerMetric: cache_read_input_tokens
  thresholdRatio: 0.8
  recentMessageCount: 10
  summarizer: session-summarizer
```

Codex CLI reports cached prompt reuse as `cached_input_tokens`. Talon
normalizes that into `cache_read_input_tokens`, which makes it the best signal
when you want to rotate before resumed Codex requests get slow.

## Choosing `triggerMetric`

- `cache_read_input_tokens`:
  Best for latency control on Claude Code. It tracks resumed-session growth.
  Codex CLI also exposes this metric via its `cached_input_tokens` usage field,
  normalized by Talon as `cache_read_input_tokens`.
- `cache_creation_input_tokens`:
  Tracks the new cache written by the current Claude run.
- `cache_total_input_tokens`:
  Tracks total Claude cached context after the run (`cache_read_input_tokens` +
  `cache_creation_input_tokens`). This is the best signal when you want
  rotation to follow total cached session footprint.
- `input_tokens`:
  Best when you want the policy tied to fresh prompt size instead of cached
  context size. This also works for providers that do not report cache-read
  metrics.

If you configure a metric the selected provider does not expose, Talon logs an
error and skips rotation for that run instead of silently falling back.

## Choosing `thresholdRatio`

- Lower values rotate earlier.
- Higher values keep sessions longer.
- `0.5` is a good starting point for latency-oriented Claude sessions.
- `0.8` is a more conservative starting point when you want fewer rotations.

The effective threshold is:

```text
selected_metric / contextWindowTokens >= thresholdRatio
```

## Prompt layout and prefix caches

Servers that cache by prefix (llama.cpp) only resume from a checkpoint at the
start of a user message. For `openai-compatible` with `splitHistoryMessages: true`
Talon therefore sends the live
prompt, with `options.splitHistoryMessages: true` (default `false`), as separate user messages, most stable first: Observation Log (with the
preamble), Recent Messages, image projection, then the new user message. Runs
without history (scheduled runs, A2A) send one user message. With the option off (the default) the same text goes out as one user message and only the system message is made stable. Templates that need strict user/assistant alternation (Gemma, older Mistral) fail with it on. With the option off (the default) the same text goes out as one user message; only the system message is made stable. Templates that need strict user/assistant alternation (Gemma, older Mistral) fail with it on.

The system message is identical for every request of a persona, scheduled runs
and other threads included. Two things that vary per thread moved out of it, into
the end of the last user message: the channel context (under the line "Runtime
context (from Talon, not from the user):") and the workspace instructions that
Mastra would otherwise add to the system message (they name the thread's
working directory).

What this saves: a new turn changes Recent Messages and what follows, so the
Observation Log message is reused. What it does not save: there is no checkpoint
inside a message, so any change to the Observation Log message reprocesses all of
it. That includes an observation appended by a rotation, an append by
`observeRecentWindowOverflow` (it adds observations and drops the pre-roll tail
without a rotation), the continuation hint that follows the log, and the oldest
observations that leave the replay budget. The log is rendered oldest first and
only changes through those events, never per turn.

With `apiMode: responses` the parts are joined into one string, so there are no
per-section checkpoints. The system prompt is still the same for every thread.
Other providers get the same text as one string and keep the channel context in
the system prompt.

## Context budget

With `enabled: true`, rotation bounds the replayed history. Talon derives the
other compression values from the context windows, so they fit together.

You set four values:

1. `contextWindowTokens` on the agent-runner provider.
2. `thresholdRatio`: rotation runs at `contextWindowTokens × thresholdRatio`.
3. `contextWindowTokens` on each `session-observer` and `session-reflector`
   model under `subagents` (optional).
4. `reflectionThresholdChars`: the observation-log size at which the reflector
   runs.

Talon derives these values. It counts 3 chars per token.

- Observer transcript cap: the smallest observer window × 3 × 0.75 chars. If no
  observer model declares a window, the cap is 100,000 chars.
- Observation replay budget: `reflectionThresholdChars`, at least 20,000 chars.
  The prompt holds the whole observation log until the reflector consolidates it.

The observer reads the oldest messages since the last rotation first. If they do
not all fit, the rotation boundary moves to the last message that fits. The rest
stays in the replayed history and goes into the next rotation. The reflector
output replaces the observations only if it starts with `Date:` and the model
did not stop at its token limit.

At startup Talon checks the values:

| Check | Result |
| --- | --- |
| `reflectionThresholdChars` is larger than the reflector input budget | configuration error |
| `thresholdRatio` is above 0.85 | warning |
| The rotation point is more than 4× the observer input budget | warning |
| No observer or reflector model declares `contextWindowTokens` | warning |

After a run, Talon warns once per persona and provider if the system prompt
alone uses more than half of the rotation point. Tool definitions are not
counted in this estimate.

Rules for each choice:

- Set `contextWindowTokens` to what the model handles well, not to the vendor
  maximum. A 1M-token model can use 256,000 here.
- A higher `thresholdRatio` gives fewer rotations and better prompt caching, but
  longer and slower turns.
- A lower `reflectionThresholdChars` gives a smaller memory block, but each
  consolidation loses more detail.

## Summarizer

The default summarizer is `session-summarizer`. Its manifest now uses
`claude-sonnet-5-5`, and Talon respects the manifest's `model.maxTokens` value
when invoking it.

## Migration

The old top-level `context` block has been removed.

This no longer works:

```yaml
context:
  thresholdTokens: 80000
  recentMessageCount: 10
```

Existing configs with a top-level `context` block fail validation and must be
migrated to `agentRunner.providers.<name>.contextManagement`. See
[Providers](manual/providers.md) for updated examples.
