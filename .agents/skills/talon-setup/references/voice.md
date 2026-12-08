# Browser voice

Read this file when the user asks about the browser voice UI.

Ask one question: **"Do you want to enable the opt-in browser voice UI?"**
Leave it disabled unless the user explicitly opts in. Browser voice currently
supports authenticated WebRTC only and requires the selected persona's provider
to be enabled. The provider's normal OAuth and native-tool restrictions remain
in force. Its `voice.model` is the live voice model; the persona's `model`
remains the backend model.

The delegation offset is a capture boundary, not an utterance cutoff. Only
event-identified native input/output transcript deltas with valid explicit
`start_ms` and `end_ms` can carry atomic chunk timing across that boundary;
missing or legacy timing remains fail-closed at capture.

The browser login form leaves `Keep me signed in for one year` unchecked. The
default omitted/false `rememberMe` value keeps a fixed 15-minute grant; the
checked option sends `rememberMe: true` for a fixed 365-day grant. Grants use
hashed session/CSRF verification data, survive ordinary restart, and are
revoked by logout, credential/owner rotation, or configuration reload. The
browser stores no access token or raw session bearer in Web Storage.

If enabled, add environment-backed auth slots and the `voice` block to the
config. No `talonctl` command writes these blocks, so this is a narrow manual
YAML exception: make it only after the user agrees. Never ask for or write the
token values:

```yaml
auth:
  providers:
    voice:
      apiKey: ${TALON_VOICE_ACCESS_TOKEN}
    openai:
      apiKey: ${OPENAI_API_KEY}

voice:
  enabled: true
  host: 127.0.0.1
  port: 8787
  accessTokenRef: voice
  liveApiKeyRef: openai
  # provider: openai-compatible  # deprecated compatibility field; persona provider is authoritative
  persona: assistant
  # usdPerMinute: 0.00  # placeholder only; replace with a current provider rate; omitted means unavailable
  allowedTransportTypes: [webrtc]
  allowedOrigins: [https://voice.example.com]
```

When `voice.enabled` is true, `browser-voice` is reserved for Talon's internal
voice channel. Do not configure an ordinary channel with that name; a
conflicting channel is rejected during startup.

`voice.persona` selects an existing normal persona. Its backend model,
capabilities, skills, and configured MCP servers are reused by voice. The
separate `voice.model` is the live audio model. Approval-gated capabilities are
unavailable because voice has no interactive approval channel, and the legacy
`voice.allowedToolNames` / `voice.allowedMcpServerNames` fields are ignored.
The selected persona policy is also enforced for voice descendants at child
registration and again at the shared host-tools bridge. Completed backend
results remain in durable history after authority expiry or hangup, but are not
spoken after the session loses authority.

The listener defaults to loopback. For a non-local browser, put HTTPS in front
of it. If the reverse proxy runs in another VM, container, or network
namespace, set `voice.host` to a reachable interface address or `0.0.0.0` and
restrict network access. Preserve `Host` and `Origin`, send
`X-Forwarded-Proto: https`, set `publicHost` to the public hostname, then run
`npx talonctl doctor --config talond.yaml` and open
`https://<publicHost>/voice/`. Physical-phone and live paid-provider
verification are separate acceptance steps.

Use the deployment's actual config path; the CLI default is `talond.yaml` (or
`TALOND_CONFIG_PATH`), while `config/talond.example.yaml` is only a repository
example.

Voice backend failures keep the user-facing error generic. For troubleshooting,
inspect the failed run’s `error` field: when available it includes only allowlisted
category, code, HTTP status and stage metadata. Provider messages, response bodies,
headers and URLs are excluded. An `unknown` category or elapsed duration alone
does not establish a timeout or root cause.

If the operator supplies a current provider rate, `voice.usdPerMinute` makes
the UI's voice amount a duration estimate. There is no default rate. Final
provider usage remains `estimated`; a configured rate with known usage and an
incomplete close is `incomplete`, and an omitted rate is `unavailable`. Backend
cost comes only from AgentRunner run accounting.

On page load, the browser checks `GET /voice/auth/session` before an optional
retained-call lookup. A valid cookie reaches the ready state without a
retained call; a retained-call 404 clears only the stale pointer. Transient
failures preserve recoverable pointers and show an English retry message.
Restore never requests a microphone, creates a peer or paid session, connects a
provider, enqueues work, or replays old work. Cookie retention is scoped to the
browser cookie context; Safari home-screen contexts may need a fresh login.
Background/lock-screen audio and physical iPhone retention are not promised.

