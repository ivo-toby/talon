# Observability with Langfuse

[Langfuse](https://langfuse.com) is an open-source LLM observability platform. When enabled, Talon exports structured traces for every agent run so you can inspect latency, token usage, tool calls, and model inputs/outputs from a single dashboard.

## Why it matters

Running autonomous agents across multiple channels means you lose visibility fast. Langfuse gives you:

- **Trace-level debugging** — See the full chain of events for any message: which persona handled it, what tools were called, what the model saw and produced
- **Cost tracking** — Token counts and cost breakdowns per trace when the provider reports them
- **Latency profiling** — Spot slow tool calls or bloated prompts before they become user-facing problems
- **Environment tagging** — Separate production, staging, and development traces cleanly

## How it works

Talon uses the `@langfuse/otel` span processor to emit OpenTelemetry spans directly to Langfuse. Each agent run creates a trace with nested spans for generations, tool invocations, and retriever calls. When Langfuse is disabled (the default), a noop service replaces it — no Langfuse libraries are initialized and no network calls are made. If initialization fails when enabled, Talon logs a warning and falls back to the noop service rather than crashing, so `enabled: true` does not guarantee traces will be exported.

Voice backend failures keep the user-facing error generic. For troubleshooting,
inspect the failed run’s `error` field: when available it includes only allowlisted
category, code, HTTP status and stage metadata. Provider messages, response bodies,
headers and URLs are excluded. An `unknown` category or elapsed duration alone
does not establish a timeout or root cause.

Browser voice observations are content-free across the AgentRunner, provider tool
events, host-tools bridge, and nested sub-agent spans. Server-owned correlation
identifiers are bounded to 256 characters and allowlisted metadata to 4096
UTF-8 bytes; transcripts, prompts, tool arguments/results, and free-form errors are
not sent to Langfuse. Browser connection and playback observations use a separate
authenticated, CSRF-protected endpoint and remain proxies: browser-local
`performance.now()` values never combine with server clocks, and `audio.play()`
success never claims that a person heard a complete output. Native AI SDK telemetry
is disabled for voice descendants,
and observation setup/update/export failures preserve the real operation result
or error without retrying the work. The server lifecycle facade records bounded
call, provider setup, adapter receipt, publication, queue admission/claim,
backend start, durable result, output offer, provider acknowledgement, and
closure transitions with a monotonic process clock. Receipt and publication are
separate stages; missing or restarted context is unknown, while late and
unassociated timing is excluded from duration denominators without changing a
known observed outcome. The facade is
no-op by default and never waits for export or changes queue, provider, delivery,
or billing behavior. Its fixed bounds are 64 call handles, 256 milestones, 128
delegations, 256 outputs, and 60 seconds of completed-call correlation retention.

## Setup

**1. Get Langfuse credentials**

Sign up at [cloud.langfuse.com](https://cloud.langfuse.com) or deploy a [self-hosted instance](https://langfuse.com/docs/deployment/self-host). Create a project and grab the public and secret keys.

**2. Set environment variables**

```bash
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
```

**3. Add the config block to `talond.yaml`**

```yaml
langfuse:
  enabled: true
  publicKey: ${LANGFUSE_PUBLIC_KEY}
  secretKey: ${LANGFUSE_SECRET_KEY}
  baseUrl: https://cloud.langfuse.com # or your self-hosted URL
  environment: production # tags traces by environment
  # release: v1.2.3                      # optional version tag
  # exportMode: batched                  # batched (default) or immediate
  # flushAt: 20                          # spans buffered before flush
  # flushIntervalSeconds: 5              # max seconds between flushes
```

All fields except `enabled`, `publicKey`, and `secretKey` have sensible defaults. If `enabled` is `false` (or the section is omitted entirely), no Langfuse dependencies are loaded and no network calls are made.

## Configuration reference

| Field                  | Default                      | Description                                           |
| ---------------------- | ---------------------------- | ----------------------------------------------------- |
| `enabled`              | `false`                      | Master switch for Langfuse integration                |
| `publicKey`            | `''`                         | Langfuse project public key (required when enabled)   |
| `secretKey`            | `''`                         | Langfuse project secret key (required when enabled)   |
| `baseUrl`              | `https://cloud.langfuse.com` | Langfuse API endpoint                                 |
| `environment`          | `production`                 | Environment tag attached to all traces                |
| `release`              | —                            | Optional release/version tag                          |
| `exportMode`           | `batched`                    | `batched` buffers spans; `immediate` sends one by one |
| `flushAt`              | `20`                         | Number of spans buffered before a flush               |
| `flushIntervalSeconds` | `5`                          | Maximum seconds between flushes                       |

## Token Usage Tracking

When using Anthropic API keys, Talon records token usage from Claude runtime results in the `runs` table:

- Input tokens, output tokens, cache read/write tokens per run
- `total_cost_usd` from Claude runtime results

Per-persona budget limits and a `talonctl usage` report command are planned (TASK-047).

## Observability (Langfuse)

- **Trace every agent run** — Each message-to-response cycle becomes a Langfuse trace with spans for agent execution, tool calls, and LLM generations
- **OpenTelemetry-native** — Built on the `@langfuse/otel` span processor and the standard `NodeTracerProvider`
- **No overhead when disabled** — A noop service replaces the real one; no Langfuse initialization or network traffic
- **Self-hosted or cloud** — Point `baseUrl` at your own Langfuse instance or use Langfuse Cloud
