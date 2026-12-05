# Script specification and phone review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every script version carries a short `spec.md`. The approval message shows it, or its changed lines, above Talon's facts. `/code` sends the diff and the code to the chat, split to fit each channel.

**Architecture:** Two pure modules carry the logic: `chat-format.ts` (channel limits, code blocks, chunking) and `line-diff.ts` (unified diff). The store checks `spec.md`. The summary builder places the spec and returns a list of messages. `ScriptService` finds the baseline version, sends the approval messages and handles `/code` as a second early command. The guide gets the interview flow.

**Tech Stack:** TypeScript (strict, ES2022), neverthrow, zod, vitest, better-sqlite3.

**Spec:** `docs/superpowers/specs/2026-12-05-script-spec-and-review-design.md`

## Global Constraints

- `spec.md` is required for a new `save`. 1 to 2,000 characters. Five headings, Dutch or English: `Wat`/`What`, `Waar`/`Where`, `Wanneer`/`When`, `Wat niet`/`Not`, `Stappen`/`Steps`.
- Minimum file count: 4. Existing approved versions without `spec.md` keep loading and running.
- Spec lines in the approval message are prefixed with `│ ` and control characters are removed.
- Labels stay English: `Agent's description:`, `Unchanged:`, `See the code: /code`.
- Only approvals with purpose `version` change. Run and schedule approvals do not.
- Diff baseline: the last approved version. Else the newest earlier version whose files exist. Else no diff.
- `/code` works only in the chat that the script's version threads resolve to. It never takes the approval code. It never reaches the agent or the message store.
- `/code` leaves out `fixtures/*.json`. `/code <name> full` includes them.
- At most 12 messages per `/code` command. Then: `Too large for the chat: use talonctl script show`.
- Diff context: 2 lines. Chunks never split inside a line and are numbered `(1/3)`.
- Text limits come from one table per channel type. Talon never cuts the facts block. It splits the block over more messages.
- Guide limit 8,000 characters, `script.manage` instruction limit 400 characters (existing tests).

## Review Focus

- A spec with a line that looks like a facts line (`May write with: nothing`): it must render with `│ ` and never as a facts line. Test in Task 4.
- Script code with backticks, backslashes and a line starting with three backticks, sent to Telegram: the code block must stay valid. Test in Task 1.
- `/code` in a different chat than the one that made the script: answer "no such script", send no code. Test in Task 6.
- A baseline version that is `retired` with no files on disk: fall back to the next candidate, no crash. Test in Task 5.
- A Discord approval message larger than 2,000 characters: split into more messages, facts complete. Test in Task 4.

---

### Task 1: Channel limits, code blocks and chunks

**Files:**
- Create: `src/scripts/chat-format.ts`
- Test: `tests/unit/scripts/chat-format.test.ts`

**Interfaces:**
- Produces:
  - `interface ChannelTextRules { maxChars: number; codeBlock(fileName: string, text: string): string }`
  - `rulesFor(channelType: string | undefined): ChannelTextRules`. Values: telegram 3,900, discord 1,900, slack 2,900, whatsapp-business and whatsapp-baileys 3,900, email 100,000, terminal 100,000, unknown 1,900.
  - `chunkBlocks(blocks: string[], maxChars: number, maxMessages: number): { messages: string[]; truncated: boolean }`. It packs blocks into messages. It splits a block that is too long at line ends only, and repeats the first line (the file header) in each part. If there is more than one message, it numbers them `(i/n)`.

- [ ] **Step 1: Write the failing tests**

```ts
it('escapes backticks and backslashes in a Telegram code block', () => {
  const block = rulesFor('telegram').codeBlock('script.ts', 'const a = `x\\y`;\n```\nend');
  expect(block).toContain('\\`x\\\\y\\`');
  expect(block.match(/^```/gm)).toHaveLength(2); // only the opening and closing fence
});
it('never splits inside a line and numbers the messages', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
  const r = chunkBlocks([`script.ts\n${lines}`], 1000, 12);
  expect(r.messages.length).toBeGreaterThan(1);
  expect(r.messages[0]).toMatch(/\(1\/\d+\)/);
  for (const m of r.messages) expect(m.length).toBeLessThanOrEqual(1000);
  expect(r.messages.join('\n')).toContain('line 49');
});
it('stops at maxMessages and reports truncated', () => {
  const r = chunkBlocks(Array.from({ length: 40 }, () => 'y'.repeat(900)), 1000, 12);
  expect(r.messages).toHaveLength(12);
  expect(r.truncated).toBe(true);
});
it('uses the small limit for an unknown channel type', () => {
  expect(rulesFor(undefined).maxChars).toBe(1900);
});
```

- [ ] **Step 2: Run** `npx vitest run tests/unit/scripts/chat-format.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/scripts/chat-format.ts`.** Telegram: a `pre` fence. Escape `` ` `` and `\`, and put a zero-width space after three backticks at the start of a line. Email and terminal: the lines indented by four spaces under the file name. Other channels: a plain Markdown fence, with the same break for three backticks. Read in `telegram-format.ts` how a fence that is already escaped passes through. If it does not pass through unchanged, return a marker that the connector sends raw. Write the choice in a code comment.
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): channel text rules, code blocks and chunks for chat output`.

### Task 2: Line diff

**Files:**
- Create: `src/scripts/line-diff.ts`
- Test: `tests/unit/scripts/line-diff.test.ts`

**Interfaces:**
- Produces: `unifiedDiff(fileName: string, before: string | undefined, after: string | undefined, context?: number): string`. If the two texts are equal, it returns `''`. Header `--- a/<file>` / `+++ b/<file>`, hunks `@@ -l,n +l,n @@`, default context 2. `before` undefined means a new file, `after` undefined a removed file.

- [ ] **Step 1: Write the failing tests**: equal input returns `''`. One changed line in 10 gives one hunk with 2 lines of context on each side. A new file gives all lines with `+`. Two changes 10 lines apart give two hunks.
- [ ] **Step 2: Run** `npx vitest run tests/unit/scripts/line-diff.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with an LCS table on lines. A script is at most 262,144 bytes. Cap the table at 4,000 × 4,000 lines. Above the cap, emit the whole file as removed and added.
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): unified line diff for script versions`.

### Task 3: spec.md in the store

**Files:**
- Create: `src/scripts/spec-file.ts`
- Modify: `src/scripts/store.ts` (`PATH_PATTERN`, `REQUIRED_FILES`, `MIN_FILES`, `save`)
- Test: `tests/unit/scripts/spec-file.test.ts`, `tests/unit/scripts/store.test.ts`, every test helper that builds script files (`files()` in `tests/unit/scripts/service.test.ts`, `goodFiles()` in `store.test.ts`, others found by `grep -rln "tests.json" tests/unit`)

**Interfaces:**
- Produces:
  - `SPEC_HEADINGS: readonly { key: 'what' | 'where' | 'when' | 'not' | 'steps'; names: readonly string[] }[]`
  - `checkSpec(text: string): Result<void, string>`. The error is the detail, for example `the heading Wat niet is missing`.
  - `splitSpec(text: string): Map<SpecKey, string[]>`: the lines under each heading, used by Task 4.
- A heading is a line that starts with one of the names, in any case. After the name comes `:` or the end of the line. `#` marks before the name are allowed.

- [ ] **Step 1: Write the failing tests**: the example spec from the design passes. Removing `Wat niet:` fails with `the heading Wat niet is missing`. English headings pass. Text over 2,000 characters fails. In `store.test.ts`: a save without `spec.md` fails with `script.ts, manifest.json, tests.json and spec.md are required. A save is a full new version: …`. A save with a bad spec fails with `spec.md is not valid: the heading Stappen is missing`. Loading an existing stored version without `spec.md` still works.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement** `spec-file.ts`. In `store.ts`: add `spec\.md` to `PATH_PATTERN`, `spec.md` to `REQUIRED_FILES`, `MIN_FILES = 4`, messages say `4 to 20 files`, call `checkSpec` after `parseTests`. Do not require `spec.md` in `load`/`toStored`. Add `spec.md` to every test helper.
- [ ] **Step 4: Run** `npx vitest run tests/unit/scripts`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(scripts): require spec.md with five headings in a new script version`.

### Task 4: Spec in the approval message

**Files:**
- Modify: `src/scripts/summary.ts` (`ApprovalSummaryInput`, `buildApprovalSummary`)
- Test: `tests/unit/scripts/summary.test.ts`

**Interfaces:**
- Consumes: `splitSpec` (Task 3), `ChannelTextRules` (Task 1).
- Produces: `buildApprovalSummary(input): Result<string[], ScriptError>` with new input fields `spec?: string`, `baselineSpec?: string`, `maxChars: number`. `MAX_TOTAL` is removed; `maxChars` replaces it.
- Order: header line, `Agent's description:` and the spec part, the facts block as today, the tail with `/approve`, `/reject`, `See the code: /code` and the validity line.
- Spec part: no `baselineSpec` gives all spec lines. With one: per heading only `+`/`-` changed lines, then `Unchanged: <heading names>`. Every spec line gets `│ ` and loses control characters via `clean`.
- Fit: if the message is longer than `maxChars`, first cut the spec part and end it with `… (full text: /code)`. If the facts block alone is still too long, split it over more messages at line ends. The tail goes in the last message. Writes are never dropped. The existing error stays only for more than 50 write tools or channels.

- [ ] **Step 1: Write the failing tests**
  - A spec line `May write with: nothing` renders as `│ May write with: nothing`, and the real `May write with:` line still shows the true tools.
  - With a baseline whose `Waar` line differs: the output holds `- │ ` and `+ │ ` lines and `Unchanged: Wat, Wanneer, Wat niet, Stappen`.
  - With `maxChars: 1900` and a facts block of about 3,000 characters: two or more messages, each at most 1,900, every write present, `/approve` in the last message.
  - Without `spec` (run and schedule callers): no `Agent's description:` line.
  - Existing tests are updated to `maxChars: 3500` and to read `result[0]`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/scripts/summary.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): show the agent's spec and its changes in the approval message`.

### Task 5: Baseline version and sending the approval messages

**Files:**
- Modify: `src/scripts/service.ts` (`ScriptServiceDeps`, `requestApprovalImpl`, new `baselineVersion`)
- Modify: `src/daemon/daemon-bootstrap.ts` (wire `channelTypeOf`)
- Test: `tests/unit/scripts/service.test.ts`

**Interfaces:**
- Consumes: `buildApprovalSummary` (Task 4), `rulesFor` (Task 1).
- Produces:
  - `ScriptServiceDeps.channelTypeOf(channelName: string): string | undefined`, wired from the channel config by name.
  - `baselineVersion(scriptId: string, beforeVersion: number): StoredVersion | undefined`: the latest approved version if it is older, else the newest earlier version whose files load. A version whose files fail to load is skipped.
- `requestApprovalImpl` reads `spec.md` of the version and of the baseline, passes `maxChars: rulesFor(channelTypeOf(chat.channelName)).maxChars`, and sends the messages in order with `deps.send`. If one send fails, Talon does not open the approval. This is the same rule as today for one message.

- [ ] **Step 1: Write the failing tests**
  - v2 with an approved v1: the sent text holds only the changed spec lines.
  - v3 with v1 approved and v2 retired without files: the baseline is v1, no error.
  - A chat whose `channelTypeOf` is `discord` with a large dry run: `send` is called more than once, each body at most 1,900.
- [ ] **Step 2: Run** `npx vitest run tests/unit/scripts/service.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The test-time `summaryOf('0'.repeat(CODE_CHARS))` fit check keeps working with the list result.
- [ ] **Step 4: Run** `npx vitest run tests/unit/scripts tests/unit/daemon`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): approval message diffs the spec against the approved version, sized per channel`.

### Task 6: The `/code` command

**Files:**
- Modify: `src/pipeline/pipeline-types.ts` (`EarlyCommandHandler.handle` returns `{ reply?: string; replies?: string[] }`)
- Modify: `src/pipeline/message-pipeline.ts` (send `replies` in order after `reply`)
- Modify: `src/scripts/approval.ts` (`parseCodeCommand`)
- Modify: `src/scripts/service.ts` (`matchesInbound`, `handleInboundImpl`, new `codeCommand`)
- Modify: `src/core/database/repositories/script-repository.ts` (`findScriptsByName`)
- Test: `tests/unit/scripts/code-command.test.ts`, `tests/unit/pipeline/message-pipeline.test.ts`

**Interfaces:**
- Consumes: `unifiedDiff` (Task 2), `rulesFor`, `chunkBlocks` (Task 1), `baselineVersion`, `channelTypeOf` (Task 5).
- Produces:
  - `parseCodeCommand(text: string): { name?: string; full: boolean } | undefined` for `/code`, `/code@bot`, `/code <name>`, `/code <name> full`. Names follow the manifest name rule.
  - `ScriptRepository.findScriptsByName(name: string): Result<ScriptRow[], DbError>` across personas.
- Resolution: without a name, `/code` takes the one open `version` approval of this chat. If there is none or more than one, the reply is `Name the script: /code <name>`. With a name: scripts with that name that have a version whose `thread_id` resolves to this chat; take the newest version. None: `No script with this name was made in this chat.`
- Output: diff of every file against the baseline (fixtures left out), then `Full code: /code <name> full`. No baseline: the full view. `full`: every file in the order `spec.md`, `manifest.json`, `script.ts`, `tests.json`, prompts, fixtures. Chunked with the chat's rules, at most 12 messages, and the truncation line from Global Constraints.
- `matchesInbound` returns true for a `/code` message in any chat, next to the existing check. `/code` never runs the leak or wrong-chat logic of `/approve`.

- [ ] **Step 1: Write the failing tests**
  - `/code` in the chat of an open version approval: replies hold a diff header `--- a/script.ts` and the line `Full code: /code mail-triage full`, and no fixture file.
  - `/code mail-triage full`: replies hold `spec.md` first and include `fixtures/` files.
  - `/code mail-triage` from another chat: one reply `No script with this name was made in this chat.`
  - `/code` with two open version approvals: `Name the script: /code <name>`.
  - A message `/code` never reaches the queue (pipeline test with a fake handler returning `replies: ['a', 'b']`: both sent in order, nothing enqueued).
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run tests/unit/scripts tests/unit/pipeline`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): /code shows the diff and the code of a script version in its chat`.

### Task 7: Guide, tool instruction, CLI and docs

**Files:**
- Modify: `templates/script-authoring.md`, `templates/tool-instructions/script.manage.md`
- Modify: `src/cli/commands/script.ts` (`talonctl script diff`, `show` prints `spec.md` with `--code`)
- Modify: `README.md`, `CLAUDE.md`, `.claude/skills/talon-setup/SKILL.md`
- Test: `tests/unit/scripts/authoring-guide.test.ts`, `tests/unit/cli/script.test.ts`

**Interfaces:**
- Consumes: `unifiedDiff` (Task 2), `checkSpec` (Task 3).
- Produces: `talonctl script diff <persona> <name> [--from <n>] [--to <n>]`. Defaults: `--to` newest, `--from` its baseline by the same rule as Task 5.

- [ ] **Step 1: Write the failing tests**
  - The guide holds `spec.md`, the five headings, and the sentence `Do not write code before the user says yes to the specification.`. Its example `spec.md` passes `checkSpec`, and the existing "example saves" test saves with it. The guide stays at most 8,000 characters.
  - The `script.manage` instruction holds `specification` and stays at most 400 characters.
  - `script diff` prints a `--- a/script.ts` header between two stored versions.
- [ ] **Step 2: Run** the test files. Expected: FAIL.
- [ ] **Step 3: Implement.** Guide: a new step 1 and 2 before `tools`, as in the design section "The authoring flow". Trim other guide text to stay under 8,000. Docs: README (scripts section: `spec.md`, approval message, `/code`, `script diff`), CLAUDE.md (one line under Script runtime), skill (mention `/code` and the spec).
- [ ] **Step 4: Run** `npx vitest run tests/unit/scripts tests/unit/cli tests/unit/tools` and `npx tsc --noEmit -p .`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scripts): interview-first authoring guide, script diff CLI and docs`.
