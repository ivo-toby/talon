# Built-in Background Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Talon ships two built-in background agent profiles, `researcher` and `script-writer`. A main agent can start them and wait for them. Each has a small context of its own.

**Architecture:** The profiles are template directories that a loader reads at startup. `background_agent` `spawn` gets the arguments `wait` and `tools`. A built-in spawn runs as the caller's persona with the profile prompt and a narrow tool set. The manager gets a wait path that resolves on completion. If somebody waited, it skips the completion message.

**Tech Stack:** TypeScript (strict, ES2022, Node16 modules), neverthrow `Result`, zod configuration, better-sqlite3, vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-builtin-background-agents-design.md`

## Global Constraints

- Profile names `researcher` and `script-writer` are reserved. A persona with one of these names fails the configuration load.
- A built-in agent runs only on a background provider whose `enforcesMcpAllowedTools` is `true`. Today that is only `openai-compatible`.
- A built-in agent runs as the caller's persona: the caller's persona id is also the worker persona id.
- A built-in agent gets its profile prompt, the time context and the task. It gets no persona prompt, no thread context, no channel context, no persona roster and no persona tool instructions.
- Native tools are always off for built-in agents.
- `tools` holds 1 to 10 names. The contract is the script form `<server>.<tool>`.
- A researcher calls only tools whose class is `read`, by `ScriptService.listTools`.
- Result limit: 4,000 characters for both profiles.
- The wait is at most 30 minutes.
- The script-writer can use only the `script_manage` actions `guide`, `tools`, `show`, `list`, `save` and `test`.
- The schema default of `backgroundAgent.defaultProvider` is `openai-compatible`.
- `templates/script-authoring.md` stays at most 8,000 characters.
- Expected errors are neverthrow `Result` values. No raw throws across module boundaries.
- Run single test files with `npx vitest run <file>`. Ask before the full suite.
- Docs follow simple English. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- A researcher spawn that names a write tool (for example `mailbox.send_email`) must fail before any process starts, and the error names the tool. Test in Task 4.
- A stopped caller run while it waits must cancel the waited task. Test in Task 4.
- A wait that times out must not lose the result: the later completion still enqueues the completion message. Test in Task 3.
- An ambiguous native tool name (servers `google` and `google_workspace`, name `google_workspace_search`) must fail with the name in the error. Test in Task 2.
- A script-writer that calls `request_approval` must get a refusal, not an approval message in the chat. Test in Task 4.

## Rulings made while planning

- Ruling: the researcher's tool check uses `ScriptService.listTools` (one call per name). That reuses the read/write rule of scripts. If this is wrong, the cost is that a researcher needs the script runtime. Without it the spawn fails with "built-in researcher needs the script runtime".
- Ruling: the ponytail skill is appended to the script-writer prompt at load time, not loaded through the skill loader. A built-in agent then needs no skill loader server.
- Ruling: the 400-character test covers only the script tool instructions. `subagent.background.md` has no such limit, so the spec line "within the 400-character limit" does not apply there.
- Ruling: the profile name is stored in a new column `profile_name` of `background_tasks` (migration 024).

---

### Task 1: Profile templates, loader and configuration

**Files:**
- Create: `templates/background-profiles/researcher/profile.yaml`, `templates/background-profiles/researcher/prompt.md`
- Create: `templates/background-profiles/script-writer/profile.yaml`, `templates/background-profiles/script-writer/prompt.md`
- Create: `templates/background-profiles/script-writer/skills/ponytail/SKILL.md` and `templates/background-profiles/script-writer/skills/ponytail/LICENSE` (MIT text, source URL `https://github.com/DietrichGebert/ponytail`)
- Create: `src/subagents/background/builtin-profiles.ts`
- Modify: `src/core/config/config-schema.ts` (default `defaultProvider`, reserved names in the root `superRefine`)
- Modify: `config/talond.example.yaml`
- Test: `tests/unit/subagents/background/builtin-profiles.test.ts`, `tests/unit/core/config/config-schema.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const BUILTIN_PROFILE_NAMES = ['researcher', 'script-writer'] as const;
  export type BuiltinProfileName = (typeof BUILTIN_PROFILE_NAMES)[number];
  export interface BuiltinProfile {
    name: BuiltinProfileName;
    description: string;
    inherit: 'named-tools' | 'none';
    hostTools: string[];      // MCP host tool names, for example ['script_manage']
    resultLimit: number;      // characters
    prompt: string;           // prompt.md plus appended skills, frontmatter removed
  }
  export function isBuiltinProfileName(name: string): name is BuiltinProfileName;
  export function loadBuiltinProfiles(
    rootDirs: readonly string[],
  ): Result<ReadonlyMap<BuiltinProfileName, BuiltinProfile>, Error>;
  ```
  `rootDirs` are candidate `templates/background-profiles` directories, first existing wins, the same pattern as `daemon-bootstrap.ts:342-353`.

- [ ] **Step 1: Write the failing tests**

```ts
it('loads both built-in profiles from the templates', () => {
  const r = loadBuiltinProfiles([join(process.cwd(), 'templates/background-profiles')]);
  expect(r.isOk()).toBe(true);
  const p = r._unsafeUnwrap();
  expect([...p.keys()].sort()).toEqual(['researcher', 'script-writer']);
  expect(p.get('researcher')).toMatchObject({ inherit: 'named-tools', hostTools: [], resultLimit: 4000 });
  expect(p.get('script-writer')).toMatchObject({ inherit: 'none', hostTools: ['script_manage'], resultLimit: 4000 });
});
it('appends the ponytail skill to the script-writer prompt without frontmatter', () => {
  const prompt = loadBuiltinProfiles([templatesDir])._unsafeUnwrap().get('script-writer')!.prompt;
  expect(prompt).toContain('# Ponytail');
  expect(prompt).not.toMatch(/^---$/m);
});
it('fails when a profile directory is missing a prompt', () => { /* temp dir with profile.yaml only */ expect(r.isErr()).toBe(true); });
it('fails when no root directory exists', () => { expect(loadBuiltinProfiles(['/nope']).isErr()).toBe(true); });
```

Configuration tests:

```ts
it('defaults the background provider to openai-compatible', () => {
  expect(BackgroundAgentConfigSchema.parse({}).defaultProvider).toBe('openai-compatible');
});
it('refuses a persona named after a built-in profile', () => {
  const r = TalondConfigSchema.safeParse({ ...minimalConfig, personas: [{ ...minimalPersona, name: 'researcher' }] });
  expect(r.success).toBe(false);
  expect(JSON.stringify(r.error?.issues)).toContain('"researcher" is a built-in background profile');
});
```

Use the existing fixtures of `config-schema.test.ts` for `minimalConfig` and `minimalPersona`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `npx vitest run tests/unit/subagents/background/builtin-profiles.test.ts tests/unit/core/config/config-schema.test.ts`
Expected: FAIL, the module does not exist and the default is `claude-code`.

- [ ] **Step 3: Write the templates**

`profile.yaml` fields: `name`, `description`, `inherit`, `hostTools`, `skills` (list of directory names under `skills/`), `resultLimit`. Parse with a zod schema in the loader. Descriptions:
- researcher: "Answers one question about one or more tools by calling them with small, harmless requests. Read tools only. Returns the shape of the output, not the output."
- script-writer: "Writes and tests a Talon script from an approved specification. Returns the script name, the version, the test result and what it did not finish."

`prompt.md` holds the rules of the spec sections "Researcher" and "Script-writer", as numbered instructions. The script-writer prompt also says: "Do not request approval. Do not change spec.md."

Copy the ponytail `SKILL.md` from the source URL unchanged. Read it before you commit it.

- [ ] **Step 4: Implement `loadBuiltinProfiles` and the configuration changes**

In `config-schema.ts`, change `BackgroundAgentConfigSchema.defaultProvider` to `.default('openai-compatible')`. Find the root `superRefine` (around line 831, the `value.personas.forEach` block). If `isBuiltinProfileName(persona.name)`, add an issue on `['personas', index, 'name']` with the message `"<name>" is a built-in background profile; choose another persona name`. In `config/talond.example.yaml`, set `defaultProvider: openai-compatible` and add one comment line that names the two built-in profiles.

- [ ] **Step 5: Run the tests and see them pass**

Run: the command of Step 2. Expected: PASS. Then `npx tsc --noEmit` and `npx eslint src/subagents/background/builtin-profiles.ts src/core/config/config-schema.ts`. Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add templates/background-profiles src/subagents/background/builtin-profiles.ts src/core/config/config-schema.ts config/talond.example.yaml tests/unit/subagents/background/builtin-profiles.test.ts tests/unit/core/config/config-schema.test.ts
git commit -m "feat(background-agents): built-in researcher and script-writer profiles"
```

---

### Task 2: Tool name resolution and the researcher tool check

**Files:**
- Create: `src/subagents/background/builtin-tools.ts`
- Test: `tests/unit/subagents/background/builtin-tools.test.ts`

**Interfaces:**
- Consumes: `ScriptToolInfo` from `src/scripts/types.ts` (`name`, `toolClass: ToolClass | 'unknown'`).
- Produces:
  ```ts
  export type ResolvedToolName =
    | { ok: true; server: string; tool: string; scriptName: string }
    | { ok: false; reason: 'unknown' | 'ambiguous' };
  export function resolveToolName(name: string, serverNames: readonly string[]): ResolvedToolName;
  export interface ResearcherTool { server: string; tool: string; scriptName: string }
  export function checkResearcherTools(input: {
    names: readonly string[];
    serverNames: readonly string[];
    describe: (scriptName: string) => Promise<Result<ScriptToolInfo[], ScriptError>>;
  }): Promise<Result<ResearcherTool[], string>>;
  ```

`resolveToolName` accepts three forms, in this order:
1. Script form `<server>.<tool>`: the part before the first `.` is a name in `serverNames`.
2. Claude form `mcp__<server>__<tool>`.
3. Joined form `<server>_<tool>`, as `mcp-tool-limits.ts:154` builds it. Every server name `s` with `name.startsWith(s + '_')` is a candidate. One candidate is ok. More than one is `ambiguous`. None is `unknown`.

`checkResearcherTools` returns `err(message)` with these exact texts:
- `tools must hold 1 to 10 tool names`
- `unknown tool: <name>`
- `ambiguous tool name: <name>; use <server>.<tool>`
- `<scriptName> is not a read tool; a researcher can only call read tools`

It calls `describe(scriptName)` once per tool. An `err` from `describe` becomes `unknown tool: <name>`. Duplicate names count once.

- [ ] **Step 1: Write the failing tests**

```ts
const servers = ['google', 'google_workspace', 'mailbox'];
it('resolves the script form', () => {
  expect(resolveToolName('mailbox.list_emails_metadata', servers)).toEqual({ ok: true, server: 'mailbox', tool: 'list_emails_metadata', scriptName: 'mailbox.list_emails_metadata' });
});
it('resolves the claude form', () => {
  expect(resolveToolName('mcp__mailbox__send_email', servers)).toMatchObject({ ok: true, scriptName: 'mailbox.send_email' });
});
it('refuses an ambiguous joined name', () => {
  expect(resolveToolName('google_workspace_search', servers)).toEqual({ ok: false, reason: 'ambiguous' });
});
it('refuses a write tool with its name in the error', async () => {
  const r = await checkResearcherTools({ names: ['mailbox.send_email'], serverNames: servers,
    describe: async (n) => ok([{ name: n, toolClass: 'write' }]) });
  expect(r._unsafeUnwrapErr()).toBe('mailbox.send_email is not a read tool; a researcher can only call read tools');
});
it('refuses 11 names and 0 names', async () => { /* both: 'tools must hold 1 to 10 tool names' */ });
it('treats an unknown class as not read', async () => { /* toolClass 'unknown' → the not-a-read-tool error */ });
it('returns the resolved tools for read tools', async () => { /* two read tools → ok with two entries */ });
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `npx vitest run tests/unit/subagents/background/builtin-tools.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement both functions in `src/subagents/background/builtin-tools.ts`**

- [ ] **Step 4: Run the tests and see them pass**

Run: the command of Step 2. Expected: PASS. Then `npx tsc --noEmit`.

- [ ] **Step 5: Commit**

```bash
git add src/subagents/background/builtin-tools.ts tests/unit/subagents/background/builtin-tools.test.ts
git commit -m "feat(background-agents): resolve tool names and check researcher tools"
```

---

### Task 3: Manager: built-in prompt, provider check, waiting and the profile column

**Files:**
- Create: `src/core/database/migrations/024-background-task-profile.sql`
- Modify: `src/subagents/background/background-agent-types.ts`, `src/core/database/repositories/background-task-repository.ts`
- Modify: `src/subagents/background/background-agent-manager.ts` (`spawn` at line 186, `handleCompletion` at line 653, `enqueueNotification` at line 784, `buildSystemPrompt` at line 1102)
- Test: `tests/unit/subagents/background/background-agent-manager.test.ts`, the repository test next to the repository

**Interfaces:**
- Consumes: `BuiltinProfile` (Task 1).
- Produces:
  ```ts
  // SpawnBackgroundAgentInput gains:
  builtinProfile?: BuiltinProfile;
  waitForSlotMs?: number;          // wait this long for a free slot instead of failing
  // BackgroundTask gains:
  profileName: string | null;
  // BackgroundAgentManager gains:
  waitForTask(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<BackgroundTask | null>;
  ```
  `waitForTask` resolves with the finished task, or `null` on timeout or abort. On `null` the waiter is removed. A task that already finished resolves at once from the repository.

Behavior:
- The migration adds `profile_name TEXT` (nullable) to `background_tasks`. Take the next free prefix, 024. `create` stores `input.profileName ?? input.builtinProfile?.name ?? null`.
- If `builtinProfile` is set and `providerEntry.provider.enforcesMcpAllowedTools` is not `true`, `spawn` fails before it starts a process. Exact message: `Built-in profile "<name>" needs an openai-compatible background provider; "<provider name>" does not enforce MCP allowedTools`.
- With `builtinProfile`, `buildSystemPrompt` returns the profile prompt, the time context, the `## Background Task Context` block, the fixed background instructions and `## Task`. It leaves out `personaPrompt`, `toolInstructions`, `channelContext` and `threadContext`. The input can carry them, and they still stay out.
- With `waitForSlotMs`, a full `maxConcurrent` does not fail at once. `spawn` checks `countActive` every 1,000 ms until a slot is free or the time is up. Then it fails with today's message.
- If waiters exist for the task, `handleCompletion` resolves them and does not call `enqueueNotification`. Without waiters, it enqueues as today.

- [ ] **Step 1: Write the failing tests**

```ts
it('builds a built-in prompt without persona text or thread context', () => { /* spawn with builtinProfile and personaPrompt 'PERSONA', threadContext 'THREAD'; captured systemPrompt contains the profile prompt, not 'PERSONA' and not 'THREAD' */ });
it('refuses a built-in profile on a provider that does not enforce allowedTools', async () => { /* provider stub enforcesMcpAllowedTools=false; error text as above; processFactory not called */ });
it('resolves waitForTask on completion and skips the completion message', async () => { /* queueManager.enqueue not called */ });
it('enqueues the completion message when the wait timed out before completion', async () => { /* waitForTask(id, 10) → null; then complete → enqueue called twice (notification + message) */ });
it('waits for a free slot when waitForSlotMs is set', async () => { /* fake timers; countActive 3 then 2 → spawn ok */ });
it('stores the profile name', () => { /* repository row profile_name === 'researcher' */ });
```

Use the existing fakes in `background-agent-manager.test.ts` (`processFactory`, repository and queue stubs).

- [ ] **Step 2: Run the tests and see them fail**

Run: `npx vitest run tests/unit/subagents/background/background-agent-manager.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the migration, type, repository and manager changes**

- [ ] **Step 4: Run the tests and see them pass**

Run: `npx vitest run tests/unit/subagents/background tests/unit/core/database`
Expected: PASS. Then `npx tsc --noEmit` and eslint on the changed files.

- [ ] **Step 5: Commit**

```bash
git add src/core/database/migrations/024-background-task-profile.sql src/subagents/background src/core/database/repositories/background-task-repository.ts tests/unit/subagents/background tests/unit/core/database
git commit -m "feat(background-agents): built-in prompt, provider check and waiting in the manager"
```

---

### Task 4: `background_agent` spawn, bridge context and the script-writer gate

**Files:**
- Modify: `src/tools/host-tools/background-agent.ts` (`BackgroundAgentArgs`, `spawn`, `profiles`)
- Modify: `src/tools/host-tools-bridge.ts` (`registerRunAuthentication` at line 369, the call context near line 732, handler construction at line 327)
- Modify: `src/tools/host-tools/channel-send.ts` (`ToolExecutionContext` at line 120)
- Modify: `src/tools/tool-timeouts.ts`
- Modify: `src/tools/host-tools/script-manage.ts`
- Modify: `src/tools/host-tools-mcp-server.ts` (the `background_agent` schema near line 846)
- Modify: `src/daemon/daemon-bootstrap.ts` (load the profiles, pass them and a script service getter)
- Modify: `src/subagents/background/background-agent-manager.ts` (pass `builtinProfile` to `registerRunAuthentication`)
- Test: `tests/unit/tools/host-tools/background-agent.test.ts`, `tests/unit/tools/host-tools/script-manage.test.ts`, `tests/unit/tools/tool-timeouts.test.ts`

**Interfaces:**
- Consumes: Task 1 (`BuiltinProfile`, `isBuiltinProfileName`), Task 2 (`checkResearcherTools`), Task 3 (`builtinProfile`, `waitForSlotMs`, `waitForTask`).
- Produces:
  ```ts
  // BackgroundAgentArgs gains:
  wait?: boolean;
  tools?: string[];
  // ToolExecutionContext gains:
  builtinProfile?: BuiltinProfileName;
  abortSignal?: AbortSignal;
  // registerRunAuthentication input gains:
  builtinProfile?: BuiltinProfileName;
  // BackgroundAgentHandlerDeps gains:
  builtinProfiles: ReadonlyMap<BuiltinProfileName, BuiltinProfile>;
  getScriptService: () => Pick<ScriptService, 'listTools'> | null;
  ```

Behavior of a spawn with `profile` set to a built-in name:
- `tools` is required for `researcher` and refused for `script-writer` and persona profiles: `tools is only allowed for the researcher profile`.
- `researcher`: when `getScriptService()` is `null`, fail with `built-in researcher needs the script runtime`. Otherwise run `checkResearcherTools` with the server names of the caller's `runtimeContext.mcpServers` and `describe = (n) => service.listTools({ personaId, threadId, name: n })`. Pass only the servers of the resolved tools, each with `allowedTools` set to exactly its resolved tool names. `allowedMcpTools` is `[]`.
- `script-writer`: the caller's `filterAllowedMcpTools(capabilities)` must contain `script_manage`, else fail with `script-writer needs script.manage`. `mcpServers` is `{}`. `allowedMcpTools` is `['script_manage']`.
- Both: `workerPersonaId` is the caller's persona id, `disableNativeTools: true`, `hasSkills: false`, no thread context, `builtinProfile` set, `profileName` set. Provider and model resolve from the caller's persona as today.
- `wait: true`: pass `waitForSlotMs` equal to the wait bound, then `waitForTask(taskId, bound, context.abortSignal)`. The bound is `min(timeoutMinutes ?? 30, 30)` minutes, minus the time spent waiting for a slot. On a finished task return `{ taskId, status, result, cut }`, where `result` is `task.output ?? task.error ?? ''` cut at the profile's `resultLimit`, and `cut` says whether it was cut. On `null` from an abort, call `backgroundAgentManager.cancel(taskId)` and return an error `Run stopped; background task <taskId> cancelled`. On `null` from a timeout, return `{ taskId, status: 'running' }`.
- `wait` with a persona profile or without a profile works the same way, with no result limit change. The result is cut at 4,000 characters.

Bridge: put `builtinProfile` in the run authentication record and copy it into the authenticated context, like `scheduleRun`. Put the run's abort signal (`runAborts.get(runId)?.signal`) in the context as `abortSignal`.

Timeouts: if `args.wait === true`, `getHostToolRequestTimeoutMs('subagent.background', args)` returns `resolvePersonaTaskWaitMs(min(timeoutMinutes ?? 30, 30) * 60_000) + HOST_TOOLS_TIMEOUT_GRACE_MS`. Otherwise it returns today's value.

Script-writer gate in `script-manage.ts`: the allowed actions are `guide`, `tools`, `show`, `list`, `save` and `test`. If `context.builtinProfile === 'script-writer'` and the action is not allowed, return an error result `the script-writer cannot use <action>`.

`profiles` action: list the built-in profiles first, each with `name`, `description` and `builtIn: true`, then the persona profiles as today.

Tool schema: add `wait` (boolean) and `tools` (array of strings, maxItems 10) with one line each. Change the `profile` description to name the built-in profiles and say that `tools` uses `<server>.<tool>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('refuses a researcher on a write tool before any spawn', async () => { /* listTools → toolClass 'write'; error names the tool; manager.spawn not called */ });
it('gives a researcher only the named servers, narrowed to the named tools', async () => { /* spawn input mcpServers has one key with allowedTools ['list_emails_metadata']; allowedMcpTools []; workerPersonaId === caller id; disableNativeTools true; threadContext undefined */ });
it('refuses a script-writer without script.manage', async () => {});
it('returns the cut result when it waited', async () => { /* waitForTask → task with 5,000-char output; result length 4,000; cut true */ });
it('returns running when the wait timed out', async () => {});
it('cancels the waited task when the run stops', async () => { /* abortSignal aborted; manager.cancel called with taskId */ });
it('lists built-in profiles first', async () => {});
```

In `script-manage.test.ts`:

```ts
it('refuses request_approval for the script-writer', async () => {
  const r = await handler.execute({ action: 'request_approval', name: 'x' }, { ...ctx, builtinProfile: 'script-writer' });
  expect(r.status).toBe('error');
  expect(r.error).toContain('the script-writer cannot use request_approval');
});
```

In `tool-timeouts.test.ts`: `wait: true` with `timeoutMinutes: 45` gives `30 * 60_000 + 5_000`. Without `wait` it gives `HOST_TOOLS_REQUEST_TIMEOUT_MS`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `npx vitest run tests/unit/tools/host-tools/background-agent.test.ts tests/unit/tools/host-tools/script-manage.test.ts tests/unit/tools/tool-timeouts.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the handler, bridge, timeout, gate, schema and bootstrap changes**

In `daemon-bootstrap.ts`, load the profiles with `loadBuiltinProfiles([join(import.meta.dirname, '../templates/background-profiles'), join(process.cwd(), 'templates/background-profiles')])`. A load error stops the boot with the error text. Pass a getter that returns the script service once `setScriptService` ran.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npx vitest run tests/unit/tools tests/unit/subagents tests/unit/daemon`
Expected: PASS. Then `npx tsc --noEmit` and `npm run lint`.

- [ ] **Step 5: Commit**

```bash
git add src/tools src/daemon/daemon-bootstrap.ts src/subagents/background tests/unit/tools tests/unit/subagents
git commit -m "feat(background-agents): spawn built-in profiles with wait and tools"
```

---

### Task 5: Guidance, parallel tool calls and documentation

**Files:**
- Modify: `templates/tool-instructions/subagent.background.md`
- Modify: `templates/script-authoring.md`
- Modify: `README.md`, `CLAUDE.md`, `.claude/skills/talon-setup/SKILL.md` (and any other setup skill that names `defaultProvider: claude-code` for background agents)
- Test: `tests/unit/scripts/authoring-guide.test.ts`

**Interfaces:**
- Consumes: the argument names `wait`, `tools`, `profile` and the profile names from Task 4.

- [ ] **Step 1: Write the failing test**

```ts
it('tells the agent to research tools and hand the build to the script-writer', () => {
  const guide = read('templates/script-authoring.md');
  expect(guide).toContain('researcher');
  expect(guide).toContain('script-writer');
  expect(guide.length).toBeLessThanOrEqual(8000);
});
```

- [ ] **Step 2: Run the test and see it fail**

Run: `npx vitest run tests/unit/scripts/authoring-guide.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write the guidance**

`subagent.background.md`: add a section "Built-in profiles". It says that `researcher` with `wait: true` and `tools` in `<server>.<tool>` form tells you what a tool returns before you promise it. It says that `script-writer` with `wait: true` builds a script after the user approved the specification. It says that a built-in agent sees only your task. So the task must hold everything it needs: the question, or the full `spec.md` and the research answers.

`script-authoring.md`: change the authoring steps to: research the tools with `researcher`, settle the specification with the user, hand it to `script-writer` with the research answers, then `request_approval`. Trim other text so that the file stays at most 8,000 characters.

- [ ] **Step 4: Measure parallel tool calls**

Read how the Mastra loop in `src/providers/openai-compatible/agent-cli/index.ts` runs several tool calls of one step (look for the option or code path in `@mastra/core`). Write the finding in one sentence in the README section on built-in profiles: whether researchers started in one step run at the same time or one after the other.

- [ ] **Step 5: Update the docs**

README: add a section "Built-in background profiles". It names the two profiles and the `wait` and `tools` arguments. It states the openai-compatible requirement (with a link to issue #363), the reserved names and the new default `defaultProvider: openai-compatible`. CLAUDE.md: one line under the per-persona background override bullet on built-in profiles and the reserved names. Setup skills: use `openai-compatible` as the background default.

- [ ] **Step 6: Run the test and see it pass**

Run: `npx vitest run tests/unit/scripts/authoring-guide.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add templates README.md CLAUDE.md .claude/skills tests/unit/scripts/authoring-guide.test.ts
git commit -m "docs(background-agents): guidance and docs for the built-in profiles"
```
