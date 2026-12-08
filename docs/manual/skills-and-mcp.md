# Skills and MCP

Skills are modular bundles of prompts, tools, and configuration that snap onto personas. Skills use **lazy loading** — only metadata (name + description) is injected into the system prompt. Full instructions are loaded on demand when the agent calls the `skill_load` tool.

## Skill Formats

Two on-disk formats are supported:

**SKILL.md** (recommended) — single file with YAML frontmatter:

```
skills/<skill_name>/
  SKILL.md             # YAML frontmatter + markdown instructions
  mcp/*.json           # MCP server definitions (optional)
  tools/*.yaml         # tool manifests (optional)
  migrations/*.sql     # DB migrations (optional)
```

**skill.yaml + prompts/** (legacy) — separate manifest and prompt files:

```
skills/<skill_name>/
  skill.yaml           # metadata, required capabilities
  prompts/*.md         # prompt instruction fragments
  mcp/*.json           # MCP server definitions (optional)
  tools/*.yaml         # tool manifests (optional)
  migrations/*.sql     # DB migrations (optional)
```

## Adding a Skill

```bash
# SKILL.md format (recommended)
npx talonctl add-skill --name web-search --persona assistant --format skillmd

# Legacy YAML format
npx talonctl add-skill --name web-search --persona assistant
```

## Lazy Loading

Only skill name and description are included in the agent's system prompt per run. When the agent needs a skill's full instructions, it calls `skill_load`. MCP servers from skills still connect eagerly at startup.

| Scenario           | Eager (old) | Lazy (current) |
| ------------------ | ----------- | -------------- |
| 7 skills, using 1  | ~21k tokens | ~3.7k tokens   |
| 20 skills, using 0 | ~60k tokens | ~2k tokens     |

Background agents use eager loading to ensure full access without calling `skill_load`.

### Per-skill eager opt-in

Some skills describe reflexive behaviors (e.g. "search memory before answering") that smaller models miss when only the description is available. Mark such a skill `eager: true` in its `SKILL.md` frontmatter (or `skill.yaml`) and its full body is merged into the persona system prompt at startup — the rest of the persona's skills stay lazy.

```yaml
---
name: my-skill
description: Use when …
eager: true
---
```

Defaults to `false`. Useful when a persona runs on a model that doesn't reliably autonomously call `skill_load` for indirect triggers (most open-weight ≤70B-effective models).

The Talon + Postgram starter stack includes an eager `postgram-memory` skill. Its search guidance treats compact Postgram hits as matched chunks: before answering factual status, policy, completion, or verification questions from memory, the agent recalls the relevant full entities by ID and reports when the answer cannot be confirmed. See [`starter-stack/README.md`](../../starter-stack/README.md#how-the-agent-uses-postgram).

## Skill Resolution

Persona capabilities and skill requirements are intersected at runtime:

```
granted = persona.capabilities ∩ skill.requiredCapabilities
```

Skills with unmet capabilities produce a warning at startup and are skipped.

## Skill Files

The `SKILL.md` frontmatter takes these keys:

- `name`
- `version`
- `description`
- `requiredCapabilities`
- `eager` (see above)

MCP servers, tool manifests, and migrations load from the sibling directories, not from frontmatter. The `skill.yaml` format takes the same keys. It also takes `promptFragments`, `toolManifests`, `mcpServers` and `migrations`, which all default to empty lists. When a list is omitted, the loader discovers `prompts/*.md`, `tools/*.yaml`, `mcp/*.json` and `migrations/*.sql`.

Example `SKILL.md`:

```markdown
---
name: web-search
version: 0.1.0
description: Search the web and summarize the results
requiredCapabilities:
  - net.http:egress
---

# Web Search

Prefer precise queries.
Always include source URLs in the final answer.
```

`talonctl add-skill` scaffolds the skill directory and adds the skill name to the `skills` list of the target persona in `talond.yaml`. `talonctl list-skills` lists skills, and `--persona <name>` limits the list to one persona.

### Tool manifests

A skill can ship extra tool manifests in `tools/*.yaml`. Each manifest takes `name`, `description`, `capabilities`, an optional `parameterSchema`, and an `executionLocation` of `host`, `sandbox` or `mcp`.

### Required capabilities

A skill is usable only if every `requiredCapabilities` label is in the persona's combined `allow` and `requireApproval` set. The preferred label format is `<domain>.<action>:<scope>`, for example `memory.access:thread`, `net.http:egress` or `subagent.invoke`. The loader accepts a scope-less label such as `net.http`, but it logs a warning.

### MCP server definitions

`talonctl add-mcp` writes a JSON file into `skills/<skill>/mcp/`:

```bash
npx talonctl add-mcp --skill web-search --name brave-search \
  --transport stdio \
  --command npx \
  --args @modelcontextprotocol/server-brave-search
```

The JSON on disk looks like this:

```json
{
  "name": "brave-search",
  "config": {
    "transport": "stdio",
    "command": "npx",
    "args": ["@modelcontextprotocol/server-brave-search"]
  }
}
```

The config takes `transport` (`stdio`, `sse` or `http`), `command`, `args`, `url`, `headers`, `env`, `auth`, `allowedTools`, `credentialScope`, `rateLimit`, `timeoutMs` and `toolOutputCap`.

`allowedTools` limits which of the server's tools the model sees. Patterns match the bare tool name: `*` matches any characters, `?` matches one character, and a leading `!` excludes. A tool is allowed when it matches no exclusion and either matches an inclusion or the list has only exclusions. An empty list allows nothing. Omit the field to allow every tool. Fewer tools also means a smaller prompt on every model call. Only the `openai-compatible` provider enforces it today. It writes one line to stderr per server with `allowedTools`: how many tools it hides and which patterns matched no tool. The other providers (`claude-code`, `gemini-cli`, `codex-cli`) still offer every tool of such a server. Talon logs a warning that names the server when a run, foreground or background, goes to one of them.

```json
{
  "name": "postgram",
  "config": {
    "transport": "http",
    "url": "http://mcp-server:3100/mcp",
    "allowedTools": ["search", "recall", "store", "update", "task_*", "!task_delete"]
  }
}
```

## HTTP MCP Servers and OAuth

For HTTP / SSE MCP servers that require OAuth (e.g. Glean, GitHub Enterprise),
Talon owns the token lifecycle directly — no `mcp-remote` or other stdio
bridge process at runtime. The auth flow supports Dynamic Client Registration
or a pre-registered OAuth client whose credentials are referenced from the
daemon environment.

The interactive OAuth dance lives in `talonctl auth-mcp`, runs once per
server, and writes a refreshable token bundle into Talon's data dir. The
daemon reads + refreshes that bundle on every agent run and injects the
resulting `Authorization: Bearer <token>` header into the MCP server config
before the provider sees it. Providers never receive the OAuth cache or client
credentials; Talon applies a native-tool restriction for runs that use an
OAuth-authenticated MCP server.

**Add an OAuth-protected server:**

```bash
talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2
```

By default, `talonctl auth-mcp` uses Dynamic Client Registration when the
authorization server advertises it. For a pre-registered client, set the
client credential variable names (not their values) when adding the server:

```bash
talonctl add-mcp --skill work-search --name enterprise-search --transport http \
  --url https://search.example.com/mcp --auth oauth2 \
  --scopes search:read \
  --client-id-env SEARCH_OAUTH_CLIENT_ID \
  --authorization-server-issuer https://identity.example.com \
  --client-secret-env SEARCH_OAUTH_CLIENT_SECRET \
  --token-endpoint-auth-method client_secret_basic
```

`client_secret_post` is also supported. With a client secret, the default is
`client_secret_basic`; if no secret is needed, omit `--client-secret-env` and
the client defaults to the public `none` method. Put
the actual values in `.env`, which Docker Compose injects into the daemon.
Talon requests no OAuth scopes by default; use `--scopes <scope...>` to ask
only for the scopes this persona needs, rather than automatically requesting
every scope advertised by the provider.
Register `http://127.0.0.1:8788/callback` as an allowed redirect URI for a
pre-registered client (and use the matching port if you change it).
If the MCP resource URL or configured scopes change, rerun `auth-mcp`; Talon
rejects a cached token bundle whose authorization context no longer matches.
Talon expands `${ENV_VAR}` references in MCP headers and stdio environment
values once. If the resulting value still contains provider-expandable
environment syntax (for example `$VAR` or `${VAR}`), Talon fails closed before
provider startup because some provider CLIs expand those references in their
MCP configuration.

For an MCP server using a static API token instead, use an environment
placeholder in an HTTP header or stdio environment value. Quote the argument
so your shell does not expand it before Talon writes the skill definition:

```bash
talonctl add-mcp --skill work-search --name internal-search --transport http \
  --url https://search.example.com/mcp \
  --headers 'Authorization=Bearer ${SEARCH_API_TOKEN}'
```

`talonctl env-check` reports missing variables referenced by `talond.yaml` and
by MCP server definitions under `skills/*/mcp/*.json`. It reports names and
status only, never values.

**Skill config shape:**

```json
{
  "name": "glean",
  "config": {
    "name": "glean",
    "transport": "http",
    "url": "https://contentful-be.glean.com/mcp/default",
  "auth": {
    "kind": "oauth2",
    "clientIdEnv": "SEARCH_OAUTH_CLIENT_ID",
    "clientSecretEnv": "SEARCH_OAUTH_CLIENT_SECRET",
    "authorizationServerIssuer": "https://identity.example.com",
    "tokenEndpointAuthMethod": "client_secret_basic"
    }
  }
}
```

The skill loader stamps `auth.tokenStore: "<skillName>/<serverName>"` when
omitted. Token bundles live at `<dataDir>/mcp-auth/<tokenStore>.json` (mode
0600, atomic temp+rename writes).

**One-time authorisation:**

```bash
# Native install (operator's desktop — opens local browser)
talonctl auth-mcp work-search:glean

# Docker starter on the same desktop: open the printed URL in the host browser
talonctl auth-mcp work-search:glean --docker

# Remote native daemon (operator connects over SSH)
talonctl auth-mcp work-search:glean --headless
# Prints the auth URL plus an `ssh -L <port>:localhost:<port> server`
# command. Run the SSH forward from your local machine, then open the URL
# in your local browser — the callback comes back over the forward.
```

The Docker starter publishes the callback on host loopback only
(`127.0.0.1:8788`). `--docker` listens on the container interface only while
the one-time authorization command is running; it does not expose the callback
to the LAN. If you change `--port`, change the Compose port mapping to match.

OAuth MCP resource URLs must use HTTPS. The command performs Dynamic Client
Registration (RFC 7591) when configured without a client id, generates a PKCE
challenge, runs the standard authorisation-code flow, and persists the
resulting access + refresh tokens.
For pre-registered clients, `authorizationServerIssuer` is required and pins
metadata discovery to the configured HTTPS issuer; pre-registered credentials
use environment-variable references and the client secret is not copied into
the token bundle. DCR-issued token
bundles are stored under `<dataDir>/mcp-auth/` with mode `0600`; the daemon
picks up a new bundle on the next agent run, with no restart required.

When a persona uses an OAuth-authenticated HTTP/SSE MCP server, or does not
set `nativeTools: true` (see [Provider-native tools](security.md#provider-native-tools)),
Talon disables the provider's native shell and filesystem tools. Provider web search/fetch,
Talon's capability-gated host tools, and configured MCP servers remain
available. Codex CLI cannot disable its native tools, so those runs fail closed
with a provider-switch message. This limits model-visible tool access; it is
not OS-level isolation from another process running as the daemon's Unix user.

**Refresh:** the daemon automatically refreshes access tokens that fall
within 60 s of expiry, using the cached `refresh_token` and the OAuth
provider's `token_endpoint`. If both access and refresh have expired,
agent runs fail loudly with a "re-run `talonctl auth-mcp`" message.

## MCP Integration

Talon supports the [Model Context Protocol](https://modelcontextprotocol.io)
for connecting external tool servers to personas through skills. Add a server
to a skill that is attached to the persona:

```bash
# Local stdio server
npx talonctl add-mcp --skill web-search --name filesystem \
  --transport stdio --command npx --args -y @modelcontextprotocol/server-filesystem /userdata

# Remote HTTP server with OAuth
npx talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2
npx talonctl auth-mcp work-search:glean
```

For static tokens, use `${ENV_VAR}` in HTTP headers or stdio `--env` values,
and put the real value in `.env`. Do not place credentials literally in the
skill's MCP JSON file. The Docker starter uses
`talonctl auth-mcp <skill>:<server> --docker`; see
[HTTP MCP Servers and OAuth](#http-mcp-servers-and-oauth) for client setup,
refresh, and callback details.

MCP servers are passed through to the provider runtime at execution time. Each
persona receives only the servers supplied by its configured skills.

### Per-server MCP request timeout and tool-output cap

Each MCP server can carry two optional numeric keys in its skill JSON
(`skills/<skill>/mcp/<server>.json`), and `talonctl add-mcp` accepts them as
flags. Both values are Talon runtime metadata: only the Mastra /
OpenAI-compatible provider path (both chat-completions and Responses API
modes) forwards them to the wrapper; native Claude, Gemini, and Codex CLI
runs omit this metadata, so these limits have no effect on those providers.

```bash
npx talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2 \
  --timeout-ms 180000 --tool-output-cap 12000
```

- `timeoutMs` — per-MCP-request timeout in milliseconds (integer ≥ 1000).
  When omitted, Mastra's 60 000 ms default applies. This is Talon runtime
  metadata only — it is never sent to the MCP server as a header or auth
  value. The outer query timeout (`queryTimeoutMinutes`) still wins; the
  per-server timeout only bounds individual `listTools` / `callTool`
  operations.
- `toolOutputCap` — per-server cap, in characters, on a stringified MCP
  tool result before it enters the agent's message history (integer ≥ 0).
  `0` disables excerpting **for that MCP server only**. When omitted, the
  provider-level `toolOutputCap` (see `config/talond.example.yaml`) or the
  4 000-char provider default applies. Precedence: explicit per-server
  value > provider-level fallback > 4 000. Setting the provider-level
  `toolOutputCap` to `0` disables only that fallback — an explicit positive
  per-server cap still applies.

These caps bound MCP model-history injection, not network response bytes or
a full-output memory limit. When any effective MCP cap is positive, MCP tool
results (including those from servers capped at `0`) are stored in a
shared, run-local in-memory store for the current run; the model can
retrieve up to 8 000 content characters at a time (additional framing
apart) via the built-in `fetch_tool_output` tool. If all effective MCP caps
are `0`, no wrapper or recovery is injected and `fetch_tool_output` is
unavailable for MCP results. The built-in workspace file/shell tools and
their behavior are unchanged. Note: if a discovered MCP tool already owns
the reserved `fetch_tool_output` name, Talon does not overwrite it; the
run-local recovery is skipped for that run (delegating to the MCP tool,
with a warning logged).

### Existing Glean installs

The repository's Glean skill definition (`skills/glean/mcp/glean.json`)
carries `timeoutMs: 180000` and `toolOutputCap: 12000` under `config`. That
file is git-ignored and local-only: the Docker image does not package
`skills/` (it bind-mounts `/skills`), and neither starter bundle ships a
Glean skill. Rebuilding the image therefore does **not** update a Glean
JSON a user has already copied into their mounted or local `skills/` tree.

For an existing install, edit the two numeric keys in your actual Glean
skill MCP JSON (wherever it is mounted or copied, e.g.
`skills/glean/mcp/glean.json`): add or replace `"timeoutMs": 180000` and
`"toolOutputCap": 12000` **under `config`**, preserving all existing
`name`, `transport`, `url`, headers, env, and auth fields. Do not replace
the whole file, and do not re-run `add-mcp` on an existing name (duplicate
names are rejected). Example shape (generic URL):

```json
{
  "name": "glean",
  "config": {
    "name": "glean",
    "transport": "http",
    "url": "https://search.example.com/mcp",
    "timeoutMs": 180000,
    "toolOutputCap": 12000
  }
}
```

Because no release artifact or Docker image currently bundles this Glean
definition, any release claiming bundled Glean limit defaults is a release
blocker until packaging delivers the file.
