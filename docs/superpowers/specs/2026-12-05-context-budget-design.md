# Context budget: derive the compression values from one set of inputs

Status: implemented, 2026-12-05

## Problem

Context management in Talon depends on several values that operators set independently, plus two values that are hard-coded:

| Value | Where | Default |
| --- | --- | --- |
| `contextWindowTokens` | per provider | none |
| `thresholdRatio` (rotation threshold) | per provider | none |
| `reflectionThresholdChars` | per provider | 40,000 chars |
| Observer transcript cap | `context-roller.ts`, `MAX_TRANSCRIPT_CHARS` | 100,000 chars, fixed |
| Observation replay budget | `context-assembler.ts`, `OBSERVATION_REPLAY_CHAR_BUDGET` | 20,000 chars, fixed |

These values depend on each other, but nothing checks that they fit together. Three failures follow from the current defaults:

1. The observer drops messages. The transcript fills from newest to oldest up to 100,000 chars, but the rotation boundary moves to the newest message. If more than 100,000 chars arrived since the last rotation, the oldest messages are never observed and leave the prompt.
2. Observations disappear before the reflector runs. The prompt replays at most 20,000 chars of observations (oldest dropped first), but the reflector consolidates only from 40,000 chars.
3. A rotation threshold can exceed what the model handles. Rotation, not a fixed message count, now bounds the replayed history. `contextWindowTokens × thresholdRatio` must therefore stay below the real model limit, with room for one turn of tool calls.

A fourth input is missing: the context window of the compression model. The observer and the reflector run on their own model, and Talon cannot check that their input fits.

## Inputs

Operators set these values. Only the third one is new.

1. `agentRunner.providers.<name>.contextWindowTokens`: the context window of the agent model.
2. `agentRunner.providers.<name>.contextManagement.thresholdRatio`: the fraction of the window at which rotation runs.
3. `subagents.<name>.model[].contextWindowTokens` (new, optional): the context window of each model in a sub-agent chain. It applies to `session-observer`, `session-reflector` and `session-summarizer`.
4. `agentRunner.providers.<name>.contextManagement.reflectionThresholdChars`: the size of the observation log at which the reflector runs.

## Derived values

Talon calculates these values at startup. A token is counted as 3 chars, which is conservative for mixed Dutch and English text.

- Rotation point: `rotationTokens = contextWindowTokens × thresholdRatio`.
- Compression input budget: `compressionInputChars = (min over the observer chain of contextWindowTokens) × 3 × 0.75`. The 0.75 leaves room for the observer prompt and its output. If no model in the chain has a context window, Talon keeps the current 100,000 chars.
- Observer transcript cap: `compressionInputChars`, minus the image section as today.
- Observation replay budget: `max(20,000, reflectionThresholdChars)` chars. The prompt then always holds the complete observation log until the reflector consolidates it.

## Behavior changes

1. The observer never drops messages. The transcript fills from the oldest message since the last rotation, and the rotation boundary moves to the last message that fits. Messages that do not fit stay in "Recent Messages" and go into the next rotation. If the prompt is still above the rotation point, the next turn rotates again.
2. The reflector input must fit. If `reflectionThresholdChars` exceeds the compression input budget of the reflector chain, startup fails with a configuration error that names both values.
3. The reflector output is checked before it replaces anything. Talon rejects output that is empty, that does not start with `Date:`, or that the model ended at `maxTokens`. Talon keeps the existing observations and logs a warning.

## Startup checks

If the values cannot work, Talon reports a configuration error. If they are risky, Talon reports a warning.

| Check | Level |
| --- | --- |
| `thresholdRatio` > 0.85 | warning: one turn of tool calls can overflow the window |
| `reflectionThresholdChars` > compression input budget of the reflector chain | error |
| `rotationTokens × 3` > compression input budget × 4 | warning: the observer needs several rotations to catch up |
| `contextWindowTokens` missing on all observer or reflector models | warning: Talon falls back to fixed caps |

Talon cannot know the size of the fixed prompt (persona, tools, skills) at startup. Talon checks it after the first run of a thread. If the fixed part uses more than half of `rotationTokens`, Talon logs a warning, because each rotation then frees little room.

## Setup skill

`.claude/skills/talon-setup/SKILL.md` and `.claude/skills/talon-setup-docker/SKILL.md` get a section on context management. The section explains the four inputs, the derived values and the startup checks. It gives one rule for each choice:

- Set `contextWindowTokens` to the value that the model handles well, not to the maximum that the vendor advertises. A 1M model can use 256,000 here.
- A higher `thresholdRatio` gives fewer rotations and better prompt caching, but longer and slower turns.
- A lower `reflectionThresholdChars` gives a smaller memory block, but loses more detail at each consolidation.
- Set `contextWindowTokens` on the observer and reflector models.

The skill uses the startup checks to explain a warning to the operator.

## Out of scope

- Splitting one rotation over several observer calls.
- Counting tokens with a real tokenizer.
- The order of messages that arrive while the agent runs.

## Open questions

1. Is 3 chars per token right for the models in use, or must it be configurable per model?
2. If an operator sets a small `reflectionThresholdChars`, must the replay budget stay at a minimum of 20,000 chars?
