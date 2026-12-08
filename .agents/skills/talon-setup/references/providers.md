# Provider configuration

Read this file for step 3 of the setup flow, or when the user adds or changes a provider.

This step configures which AI providers Talon uses for interactive conversations and background tasks.

Ask: **"Which AI providers do you want to use?"**

```
a) OpenAI-compatible endpoint (hosted API, Ollama, vLLM; needs a base URL, and a key only if the endpoint wants one)
b) Claude Code
c) Gemini CLI
d) Codex CLI
e) More than one of these

There is no fixed default. When no default is set, Talon uses an enabled openai-compatible provider (by name or type), else an enabled claude-code, else the first enabled provider. Set one with `talonctl set-default-provider` if the user wants a different choice.
```

For each selected provider, run `add-provider`:

```bash
# Claude (if selected)
npx talonctl add-provider --name claude-code \
  --command claude \
  --context both \
  --context-window 200000 \
  --threshold-ratio 0.5 \
  --enabled

# Gemini (if selected)
npx talonctl add-provider --name gemini-cli \
  --command <path-to-gemini> \
  --context both \
  --context-window 1000000 \
  --threshold-ratio 0.8 \
  --enabled
```

For Gemini, ask: **"Which Gemini model? (default: gemini-2.5-pro)"**

Available models: gemini-3.1-pro-preview, gemini-3-flash-preview, gemini-2.5-pro, gemini-2.5-flash, gemini-2.5-flash-lite.

If a model is specified, add `--default-model <model>` to the add-provider command.

For an OpenAI-compatible endpoint such as local Ollama, Ollama Cloud, vLLM, or
Groq, use a unique provider name when multiple endpoints should coexist. Use
`type: openai-compatible` via the CLI flag so the provider name remains
distinct for persona routing and run history:

```bash
npx talonctl add-provider --name <provider-name> \
  --type openai-compatible \
  --command node \
  --context both \
  --context-window <tokens> \
  --default-model <model> \
  --base-url <https-or-http-base-url-ending-in-/v1> \
  --provider-id <auth-provider-id> \
  --enabled
```

If the foreground endpoint exposes `/v1/responses`, add `--api-mode responses`.
If it also supports stateful `previous_response_id` chaining, add
`--session-mode previous_response_id`. That makes Talon resume conversations
with `previous_response_id` so oMLX-style endpoints can reuse their
response-state chain and prefix/KV cache. Talon scopes those stored response
ids by provider and model, so testing a different model on the same provider
starts a fresh session and receives assembled prior-conversation state. Do not
use `previous_response_id` session mode for background-only providers, Ollama,
vLLM, Groq, or ordinary chat-completions-only endpoints.

Examples:
- Existing Ollama Cloud can remain named `openai-compatible` with
  `providerId: ollama`.
- A separate local Mac endpoint can be named `ollama-mac` with
  `--type openai-compatible --base-url http://<mac-host>:11434/v1
  --provider-id ollama-mac`.
- A local oMLX endpoint can be named `omlx-local` with
  `--type openai-compatible --base-url http://<mac-host>:8000/v1
  --provider-id omlx-local --context agent-runner --api-mode responses
  --session-mode previous_response_id`.

Add matching credentials under `auth.providers.<provider-id>` if the endpoint
requires them. Local Ollama usually does not require an API key.

If both providers are configured, ask: **"Which should be the default for conversations?"**

```bash
npx talonctl set-default-provider --name <choice> --context agent-runner
```

Then: **"And for background tasks?"** (explain: background tasks run async, cheaper/faster models work well here. The built-in `researcher` and `script-writer` profiles run only on `openai-compatible`, so choose it when it is configured.)

```bash
npx talonctl set-default-provider --name <choice> --context background
```

Test each configured provider:

```bash
npx talonctl test-provider --name claude-code
npx talonctl test-provider --name gemini-cli
npx talonctl test-provider --name <openai-compatible-alias>
```

If a test fails, troubleshoot:
- Binary not found → check the command path, `which claude` or `which gemini`
- Auth failure → Claude: `claude auth login`. Gemini: run `gemini` interactively once for OAuth.
- JSON parse failure → Gemini CLI version too old, see https://github.com/google-gemini/gemini-cli for upgrade instructions

## Optional: subscription-backed sub-agents

Only discuss this when the user specifically wants small, bounded sub-agent
tasks to use an existing Claude Code or Codex subscription instead of API
credentials. It is not a foreground or background provider configuration and
does not use `add-provider`. Do not offer direct Codex CLI as a sub-agent model:
its agentic mode cannot yet enforce Talon's filesystem-read boundary.

First confirm that the selected CLI is installed and already authenticated as
the same OS user that runs `talond`, or that the official
`CLAUDE_CODE_OAUTH_TOKEN` is supplied for a headless subscription setup. For
Codex, first ensure Docker or rootless Podman is available on Linux/macOS, then
follow the managed runner login and container commands in `docs/manual/sub-agents.md` (Codex runner deployment) using a dedicated
Codex account; never add the user's host `~/.codex` directory as a Talon mount
or start `node dist/codex-runner/index.js` on the Talon host. For a Linux
systemd deployment, use `deploy/install-service.sh --codex-runner`; it starts
the contained runner before Talon automatically on future boots. On macOS, use
the documented `--restart unless-stopped` container and a container runtime that
starts at login. Show the user the `subagentCli`, `subagentSandbox`, and
`subagents` example from the **Subscription-backed sub-agents** section of `docs/manual/sub-agents.md`. Explain the limits before
they enable it: one isolated generation per task, no Talon tools/MCP/persona
tool access, no persistent session, and no estimated API-dollar cost. Claude
Code has tools disabled. Codex runs only in the `codex-runner` container with
no Talon data/config mounts or Docker socket, uses ChatGPT auth only, and fails
closed on built-in tool activity. The configured sub-agent timeout aborts the
runner request before failover; `maxTokens` is advisory. When the Codex runner
is enabled, Talon waits for its authenticated readiness endpoint at startup and
does not start channels or dequeue work until it is ready.

There is no `talonctl` configuration command for `subagentCli` or
`subagentSandbox` yet, so make this narrowly-scoped manual YAML exception only
after user confirmation. Run
`npx talonctl doctor --config talond.yaml` after the edit, then restart the
daemon because hot reload does not rebuild the sub-agent resolver. Do not run a
live sub-agent merely to test it: that would consume the user's subscription quota.
