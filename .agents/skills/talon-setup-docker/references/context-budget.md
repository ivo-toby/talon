# Context management budget

Use this section when the operator configures `contextManagement`, adds a
provider, or asks about a context-budget warning at startup.

Ask for four values and explain each one:

1. The provider `contextWindowTokens`. Advise the size that the model handles
   well, not the vendor maximum. A 1M-token model can use 256,000.
2. `thresholdRatio`. Rotation runs at `contextWindowTokens × thresholdRatio`.
   Higher gives fewer rotations and better prompt caching, but longer and slower
   turns. Advise 0.7 to 0.8, never above 0.85.
3. `contextWindowTokens` on each `session-observer` and `session-reflector`
   model under `subagents`. Without it, Talon uses a fixed 100,000-char observer
   transcript.
4. `reflectionThresholdChars`. Lower gives a smaller memory block, but each
   consolidation loses more detail. It must fit in the reflector input budget:
   the smallest reflector window × 3 × 0.75 chars.

Check the values before you write the configuration:

- If `reflectionThresholdChars` is larger than the reflector input budget, the
  daemon does not start. Lower the value or choose a reflector model with a
  larger window.
- If the rotation point (`contextWindowTokens × thresholdRatio × 3` chars) is
  more than 4× the observer input budget, the observer needs several rotations
  to catch up. Advise a larger observer window or a lower rotation point.

The full rules are in `docs/context-management.md#context-budget`.
