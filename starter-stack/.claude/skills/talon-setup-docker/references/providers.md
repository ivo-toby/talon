# Providers (step 1 and step 3 edits)

Read this for the provider menu, the persona and provider YAML edits, and adding or changing a provider.

### Step 1: Pick an AI provider

Ask: **"Which AI provider do you want to use?"**

```
a) Claude (Anthropic API)            — smartest, costs $; the starter config ships with it
b) OpenAI-compatible endpoint        — local Ollama, vLLM, Groq, Together, custom
c) Gemini CLI                        — Google's CLI, preinstalled in the image
d) Codex CLI                         — OpenAI's CLI, preinstalled in the image
```

All four work out of the box. `claude` (native binary shipped with the Agent SDK),
`codex`, and `gemini` ship in the container image; `openai-compatible`
runs in-process.

For (a) ask for nothing else here — defaults work.

For (b) ask four things, **one at a time**:
- "What should this provider be called? (default: `openai-compatible`; use a
  distinct name like `ollama-mac` when keeping another OpenAI-compatible
  endpoint too)"
- "What's the base URL? (e.g. `https://api.groq.com/openai/v1`,
  `http://host.docker.internal:11434/v1` for local Ollama, etc.)"
- "What model name does the endpoint serve?
  (e.g. `qwen3-coder:30b`, `llama-3.3-70b-versatile`)"
- "Does this foreground provider expose `/v1/responses`, and does it support
  stateful `previous_response_id` chaining?" → if yes to both, remember to add
  `--api-mode responses --session-mode previous_response_id` or
  `agentRunner.providers.*.options.apiMode: responses` plus
  `agentRunner.providers.*.options.sessionMode: previous_response_id`
- "Does the endpoint need an API key?" → if yes, ask the env var name
  to use (default: `OPENAI_COMPATIBLE_API_KEY`)

For (c)/(d), note one caveat: Gemini CLI and Codex CLI store auth/config
under `~/.gemini` / `~/.codex` inside the container, which is wiped on
container recreation. Recommend API-key auth (`GOOGLE_AI_API_KEY` /
`OPENAI_API_KEY` in `.env`, read fresh each run). OAuth state needs a
`/home/talond` bind-mount to persist — see `starter/docs/providers.md`.

#### Edit the persona

Find:
```yaml
personas:
  - name: assistant
    model: claude-sonnet-5-5
    provider: claude-code
```

If provider is OpenAI-compatible:
```yaml
    model: <model from step 1>
    provider: <provider name from step 1>
```

If Gemini CLI:
```yaml
    model: gemini-2.5-pro
    provider: gemini-cli
```

#### Replace the `agentRunner.providers` block

For Claude, no change (the starter config ships with it).

For OpenAI-compatible — replace the `claude-code:` block under
`agentRunner.providers:` with:

```yaml
    <provider name from step 1>:
      enabled: true
      type: openai-compatible       # omit only when the provider name itself is openai-compatible
      command: node
      contextWindowTokens: 32000
      options:
        baseUrl: <base URL from step 1>
        defaultModel: <model from step 1>
        providerId: <a short slot name, e.g. "groq" or "ollama">
        # OpenAI-compatible /v1/responses endpoints only.
        # Add sessionMode only for stateful previous_response_id chaining.
        # Stored response ids are scoped by provider + model, so model swaps start fresh.
        # Omit sessionMode for Ollama, vLLM, Groq, Together, and chat-completions-only endpoints.
        # apiMode: responses
        # sessionMode: previous_response_id
        toolOutputCap: 4000
        # slow local models: silence limit for a request (s, 0 = no limit)
        # and default execute_command timeout (s)
        requestIdleTimeoutSeconds: 1800
        commandTimeoutSeconds: 30
```

Apply the same change to `backgroundAgent.providers` (or set
`backgroundAgent.enabled: false` if you don't need background work).

For post-boot changes, prefer talonctl instead of editing YAML:

```bash
talonctl add-provider --name <provider name> \
  --type openai-compatible \
  --command node \
  --context both \
  --context-window 32000 \
  --default-model <model from step 1> \
  --base-url <base URL from step 1> \
  --provider-id <slot name> \
  --enabled
```

For foreground endpoints that expose `/v1/responses`, append
`--api-mode responses`. Add `--session-mode previous_response_id` only when the
endpoint supports stateful response-id chaining. Talon scopes stored response
ids by provider and model, so changing the model on the same provider starts a
fresh session and replays assembled prior-conversation state.

#### Replace `auth.providers`

For Claude, the block in the starter config is fine.

For OpenAI-compatible:
```yaml
auth:
  mode: api_key
  providers:
    <slot name from above>:
      baseURL: <base URL from step 1>
      # apiKey: ${YOUR_ENV_VAR}   # uncomment if the endpoint needs one
```

#### Provider notes

Context rotation (observer and reflector) runs on the OpenAI-compatible
provider's own `defaultModel` when no dedicated summarizer model is configured,
so no extra API key is needed. To use a cheaper model for it, add
`subagents.session-observer` and `subagents.session-reflector` overrides. Keep
`defaultModel` set: without it there is no fallback and rotation stays off.

The openai-compatible wrapper does not inherit the container's environment. If
the agent's workspace shell needs a variable (for example `GH_TOKEN`), add
`envPassthrough: [GH_TOKEN]` under `options`. For personas that talk to
untrusted users, keep `nativeTools` off (the default) on the persona instead.
