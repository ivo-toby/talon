# Providers

Choose the model runtime that fits your deployment. Talon keeps personas, channels, scheduling, and host-tool policy in its own layer while provider adapters execute the model call.

Under the hood, the provider layer separates the daemon from the model runtime, so changing or adding a provider does not require changes to the runner, queue, or context management. Each provider prepares an execution invocation, parses output, estimates context usage, and creates a runtime strategy. The daemon resolves providers separately for foreground and background agents.

The current provider matrix is deliberately implementation detail: you choose Claude Code, Codex CLI, Gemini CLI or the Mastra-backed OpenAI-compatible provider, which can use Ollama, vLLM, Groq, and other compatible endpoints. When no default is set, Talon uses an enabled OpenAI-compatible provider (the one named `openai-compatible` wins over a match by `type`), else an enabled `claude-code`, else the first enabled provider. The same rule applies to `backgroundAgent.defaultProvider`. An explicit value is kept as it is. Provider entries can set `type` to reuse an implementation under another name, such as `ollama-mac` alongside an Ollama Cloud entry.

**Prefix caching with a local server.** For `openai-compatible`, the system message is the same for every thread of a persona: the channel context and the workspace directory go to the end of the last user message. `options.splitHistoryMessages: true` (default `false`) goes further and sends the replayed history of a fresh session as separate user messages (Observation Log, Recent Messages, new message), so a server that checkpoints at each user message (llama.cpp) resumes at the first changed one. Warning: chat templates that need strict user/assistant alternation (Gemma, older Mistral) reject consecutive user messages and fail the run, so leave it off for those. With `apiMode: responses` the option has no effect. See [context management](../context-management.md).

> **Upgrading:** `agentRunner.defaultProvider` used to be `claude-code` when unset. It now follows the rule above, so a config with no `defaultProvider` can change in two ways when it has an enabled OpenAI-compatible provider or has `claude-code` disabled. New threads run on the resolved provider, while existing threads stay on theirs. And some configs fail at load, because persona checks (such as `reasoningEffort` and `nativeTools`) now run against the resolved provider. An example is a config where only `codex-cli` is enabled: it now fails at load unless the persona sets `nativeTools: true`. To keep the old behavior, add one line: `defaultProvider: claude-code`. The daemon logs the resolved default at startup.

This matters because it means you can:

- Run different providers for foreground vs background work (e.g., Claude for interactive, a local model for batch tasks)
- Add new providers without touching core pipeline code — implement the interface, register in config, done
- Configure provider-specific context windows and context-management policy per agent-runner provider
- Keep provider defaults simple while failing fast on removed legacy `context` config that now requires migration

```yaml
agentRunner:
  # defaultProvider is not set: claude-code is the only enabled provider here.
  providers:
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 200000
      contextManagement:
        enabled: true
        triggerMetric: cache_read_input_tokens
        thresholdRatio: 0.5
        recentMessageCount: 10
        summarizer: session-summarizer
    codex-cli:
      enabled: false
      command: codex
      contextWindowTokens: 400000
      contextManagement:
        enabled: true
        triggerMetric: cache_read_input_tokens
        thresholdRatio: 0.8
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        defaultModel: gpt-5.4
    openai-compatible:
      enabled: false
      command: node
      contextWindowTokens: 256000
      contextManagement:
        enabled: true
        triggerMetric: input_tokens
        thresholdRatio: 0.75
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        baseUrl: http://127.0.0.1:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama
    ollama-mac: # alias using the same implementation
      enabled: false
      type: openai-compatible
      command: node
      contextWindowTokens: 128000
      contextManagement:
        enabled: true
        triggerMetric: input_tokens
        thresholdRatio: 0.75
        recentMessageCount: 10
        summarizer: session-summarizer
      options:
        baseUrl: http://mac.local:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama-mac
        providerOptions:
          chat_template_kwargs:
            enable_thinking: false

backgroundAgent:
  enabled: true
  maxConcurrent: 3
  defaultProvider: openai-compatible
  providers:
    openai-compatible:
      enabled: true
      command: node
      contextWindowTokens: 256000
      options:
        baseUrl: http://mac.local:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama-mac
    claude-code:
      enabled: true
      command: claude
      contextWindowTokens: 200000
    codex-cli:
      enabled: false
      command: codex
      contextWindowTokens: 400000
      options:
        defaultModel: gpt-5.4
    openai-compatible:
      enabled: false
      command: node
      contextWindowTokens: 256000
      options:
        baseUrl: http://127.0.0.1:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama
    ollama-mac:
      enabled: false
      type: openai-compatible
      command: node
      contextWindowTokens: 128000
      options:
        baseUrl: http://mac.local:11434/v1
        defaultModel: qwen3-coder:30b
        providerId: ollama-mac
        providerOptions:
          chat_template_kwargs:
            enable_thinking: false
```
