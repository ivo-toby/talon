# Image handling

Read this file when a persona must discuss uploaded images.

Image handling is a two-part Inspection setup plus one independent lookup
grant. None of it happens automatically on upgrade.

An **Inspection** needs exactly two things — the shipped `vision` manifest declares
`requiredCapabilities: []`, so no image capability is involved:

1. `vision` listed under the persona's `subagents` key in `talond.yaml`. There is
   no `talonctl` flag for persona sub-agent assignment, so edit the config.
2. `subagent.invoke` — the existing capability on the invoke tool:

```bash
npx talonctl set-capabilities --persona <name> --add "subagent.invoke:*"
```

`image.read:thread` is a **separate** permission, not part of an Inspection. It
exposes `image_lookup`, the model-free reader for the thread's Images and saved
Findings; it needs no vision assignment, never calls a model, and downloads
nothing, so it is safe to grant where you would not grant vision. Recommended (so
the persona can re-read an existing Finding instead of paying for a repeat
Inspection), but optional:

```bash
npx talonctl set-capabilities --persona <name> --add "image.read:thread"
```

Uploads are ingested and described regardless of all of the above. When confirming
setup, mention that:

- Pixels go only to the `vision` sub-agent; the main persona stays text-only.
- Only `anthropic` / `openai` / `google` / `ollama` may be in the vision chain;
  a text-only override is rejected at config load, not skipped.
- Normalized image files are deleted after `images.retentionHours` (default 24h),
  but Image records, GPS/EXIF and Findings persist until separately deleted and
  may appear in replies — including in admitted group chats.
- Inspections work from normal messages and scheduled tasks, not from background
  agents (those are refused before any model is called).
- The defaults in the `images:` block suit most setups. If the operator wants to
  tune it: `maxInputPixels` (default 100 MP, a decompression-bomb guard, max
  ~268 MP) and `maxNormalizedBytes` (default 3.75 MB; lower it if the vision
  provider has a smaller per-image limit — oversized images are re-encoded smaller
  automatically). Any `images` change needs a daemon restart; `talonctl reload`
  keeps the running values. See `config/talond.example.yaml`.
- On a sequential connector an image-bearing message delays other traffic on that
  connector — Telegram polling is the example, waiting up to ~120 seconds (a fixed
  60-second remote-fetch budget plus a separate 60-second normalization deadline).
  WhatsApp handles each chat in order but chats in parallel, so a text sent right
  after a photo waits for that photo while other chats keep flowing; a downloaded
  WhatsApp image still carries the same per-message 60-second fetch + 60-second
  normalization budgets. Email does no remote fetch — its bytes
  already arrived with the message — so only the shared 60-second normalization
  deadline applies there.
