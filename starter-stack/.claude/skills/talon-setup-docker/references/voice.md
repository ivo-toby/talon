# Optional browser voice

Read this when the user wants the opt-in browser voice UI.

Ask one question: **"Do you want to enable the opt-in browser voice UI?"**
Leave it disabled unless the user explicitly opts in. Voice currently accepts
authenticated WebRTC only and requires the selected persona's provider to be
enabled. The provider's normal OAuth and native-tool restrictions remain in
force. Use env references, never literal tokens, in `config/talond.yaml`:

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
  publicHost: voice.example.com
  accessTokenRef: voice
  liveApiKeyRef: openai
  # provider: openai-compatible  # deprecated compatibility field; persona provider is authoritative
  persona: assistant
  # usdPerMinute: 0.00  # placeholder only; replace with a current provider rate; omitted means unavailable
  allowedTransportTypes: [webrtc]
  allowedOrigins: [https://voice.example.com]
```

When `voice.enabled` is true, `browser-voice` is reserved for Talon's internal
voice channel. Do not configure an ordinary channel with that name; startup
rejects the conflict and leaves an existing non-voice `browser-voice` database
row untouched. `voice.persona` selects an existing normal persona, including
its backend model, ordinary tools, skills, and configured MCP servers. The
separate `voice.model` is the live audio model. Approval-gated capabilities are
unavailable because voice has no interactive approval channel, and the legacy
`voice.allowedToolNames` / `voice.allowedMcpServerNames` fields are ignored.
The selected persona policy is also enforced for voice descendants at child
registration and again at the shared host-tools bridge. Completed backend
results remain in durable history after authority expiry or hangup, but are not
spoken after the session loses authority.

The starter bundle's published `127.0.0.1:8788` port is for OAuth callbacks;
it does not publish browser voice. The voice listener defaults to loopback. To
serve voice outside the container, put an HTTPS reverse proxy in the same
network namespace as `talond`, or configure `voice.host` with a reachable
container interface or `0.0.0.0` and restrict the published network path.
Preserve `Host` and `Origin` and send `X-Forwarded-Proto: https`. Run
`talonctl doctor` after the config change and open
`https://<publicHost>/voice/`. Physical-phone and paid live-provider
verification remain separate acceptance steps.

The browser login form leaves `Keep me signed in for one year` unchecked. The
default omitted/false `rememberMe` value keeps a fixed 15-minute grant; the
checked option sends `rememberMe: true` for a fixed 365-day grant. Grants use
hashed session/CSRF verification data, survive ordinary restart, and are
revoked by logout, credential/owner rotation, or configuration reload. The
browser stores no access token or raw session bearer in Web Storage.

On page load, the browser checks `GET /voice/auth/session` before an optional
retained-call lookup. A valid cookie reaches the ready state without a
retained call; a retained-call 404 clears only the stale pointer. Transient
failures preserve recoverable pointers and show an English retry message.
Restore never requests a microphone, creates a peer or paid session, connects a
provider, enqueues work, or replays old work. Cookie retention is scoped to the
browser cookie context; Safari home-screen contexts may need a fresh login.
Background/lock-screen audio and physical iPhone retention are not promised.

The delegation offset is a capture boundary, not an utterance cutoff. Only
event-identified native input/output transcript deltas with valid explicit
`start_ms` and `end_ms` can carry atomic chunk timing across that boundary;
missing or legacy timing remains fail-closed at capture.

If the operator supplies a current provider rate, `voice.usdPerMinute` makes
the displayed voice amount a duration estimate. There is no default rate;
final provider usage remains `estimated`, a configured rate with known usage
and an incomplete close is `incomplete`, and an omitted rate is `unavailable`.
Backend cost comes only from AgentRunner run accounting.
