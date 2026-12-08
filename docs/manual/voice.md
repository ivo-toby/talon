# Browser voice

Talon can expose an opt-in browser voice session at `/voice/`. The browser
uses WebRTC for the live audio path. Talon keeps authentication, policy, the
session lifecycle, and any delegated backend work on the daemon.

Browser voice is disabled by default. When enabled, Talon binds the configured
`voice.host` HTTP listener (`127.0.0.1` by default) and a reverse proxy can
publish it over HTTPS. The browser exchanges an operator-configured token for
an expiring cookie session; the login page has an unchecked `Keep me signed in
for one year` option. The default omitted/unchecked request uses a fixed
15-minute grant; selecting the option sends `rememberMe: true` for a fixed
365-day grant. The browser stores no bearer credential in Web Storage. The
server stores only hashed session/CSRF verification values and keeps grants
across a normal restart; logout, credential/owner rotation, and configuration
reload revoke the affected authority. `voice.persona` then selects an existing
normal persona, its backend provider/model, ordinary tools, skills, and
configured MCP servers. The selected backend provider must be enabled, and its
normal provider, OAuth, and native-tool restrictions still apply.

## Requirements

- A persona whose configured provider is enabled. Voice backend work uses that
  persona's normal model and queue, including its provider's normal OAuth and
  native-tool restrictions.
- A voice access token and, when the live provider requires one, a live API
  key. Keep both in environment variables referenced by `auth.providers`.
- HTTPS for a browser reached through a network. Local loopback testing can
  use HTTP.
- A reverse proxy that preserves the public `Host` and `Origin` headers and
  sends `X-Forwarded-Proto: https`. Talon uses that header when deciding
  whether to mark the authentication cookies `Secure` and when checking the
  same-origin read path.

## Configuration

Use environment references for both the browser token and live provider key:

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
  model: gpt-live-1
  persona: assistant
  voice: marin
  # usdPerMinute: 0.00  # placeholder only; replace with a current provider rate; omitted means unavailable
  allowedOrigins:
    - https://voice.example.com
  allowedTransportTypes:
    - webrtc
```

`voice.persona` selects an existing normal persona. Its backend model, ordinary
tools, skills, and configured MCP servers run through the same `AgentRunner`
path as text work. The selected persona's configured provider (or the
agent-runner default) is authoritative and must be enabled. The persona's
`model` is the backend model. `voice.model` is the separate live voice model
sent to the live provider. Unproven MCP servers fail closed. Every field is in
the [config reference](config-reference.md#voice).

The old `voice.allowedToolNames` and `voice.allowedMcpServerNames` fields are
deprecated compatibility fields and are ignored. Voice inherits the selected
persona's normal capability and skill/MCP policy. A capability in
`requireApproval` remains unavailable to voice because there is no interactive
approval channel; grant only tools that can run without approval.
The selected persona policy remains authoritative for voice descendants:
approval-gated capability families are removed before child registration and
enforced again at the shared host-tools bridge if denial metadata is omitted.

When `voice.enabled` is true, `browser-voice` is reserved for Talon's internal
voice channel. Startup rejects a conflicting ordinary channel configuration and
does not overwrite an existing non-voice `browser-voice` database row.

`publicHost` adds `https://<publicHost>` to the allowed origins and documents
the external URL. It does not change the listener address. Route `/voice/` to
`voice.host:voice.port`.

The default loopback bind is suitable when the proxy shares the daemon's
network namespace. If the proxy is remote, set `voice.host` to a reachable
interface or `0.0.0.0` and restrict network access; `allowedOrigins`,
authentication, and CSRF checks still apply. The reverse proxy must preserve
the public `Host` and `Origin` and send `X-Forwarded-Proto: https`. Voice uses
one durable owner/persona thread across calls. Prompt history is bounded by
`DEFAULT_VOICE_HISTORY_ROWS` and `DEFAULT_VOICE_HISTORY_CHARACTERS`; durable
voice rows have no automatic TTL cleanup, and old calls or messages from other
channels are not imported. Talon stores bounded prompt fragments, output,
usage, and lifecycle state in local SQLite, not raw audio. Textless running
progress is retained as lifecycle state without creating an empty delivery;
terminal empty results remain delivery failures. Cloud provider
retention is controlled by the provider account. Completed backend results remain
durable after authority expiry or hangup, while expired authority suppresses
speech until claimed work reaches terminal cleanup. See the sections below for limits,
cost status, and validation boundaries.

The daemon selects the browser transport and live engine from trusted
configuration and denies required capabilities that are unsupported or
unknown before creating a provider session. Browser readiness still requires
the real RTC connection and the engine's readiness event; a server-side
connected status alone does not mark the call ready. The production browser
path remains WebRTC.

The delegation offset is a capture boundary, not an utterance cutoff. Only
event-identified native input/output transcript deltas with valid explicit
`start_ms` and `end_ms` can carry atomic chunk timing across that boundary;
missing or legacy timing remains fail-closed at capture.

Browser login retention and the live-call lifetime are separate controls. The login grant is fixed at 15 minutes by default or 365 days when the remember
option is selected. `voice.maxSessionLifetimeMs` is the live-call limit (15
minutes by default).

On page load, the browser first checks the cookie with the read-only
`GET /voice/auth/session` endpoint and only then attempts to read the optional
retained-call pointer. A valid cookie reaches the ready screen even when the
pointer is missing or stale; a retained-call 404 clears only that pointer.
Transient auth or retained-call failures keep recoverable pointers and show a
retry message instead of claiming that the login expired. Restore opens only
read-only status/history streams: it never requests microphone access, creates
a peer or paid audio session, connects a provider, enqueues backend work, or
replays old work automatically. Cookie retention still depends on the browser
cookie context; a separate Safari home-screen context or cleared browser data
may require a fresh login. Background/lock-screen audio and physical iPhone
retention are not promised by this setup.

The browser also sends bounded connection and playback proxies to
`POST /voice/sessions/:id/telemetry`. The route uses the current origin,
cookie login, CSRF token, and exact original session grant revision; output IDs
are accepted only when they belong to that session. Browser-local
`performance.now()` durations, RTC states, audio `play()` promise outcomes,
visibility, and interruptions remain separate from semantic `/playback` state.
A resolved promise is only a playback proxy, and a generic stream cannot mark a
specific output as played. Requests are content-free, limited to 16 samples per
batch and 256 per call, capped at 16 KiB and six batches per minute per exact
grant/call, use one in-flight request with a two-second abort, and discard
pending samples during cleanup. Telemetry failures do not change call controls,
cleanup, retries, provider actions, or backend execution.

When a live delegation arrives, the first notice remains provisional until a
1,000 ms quiet interval has passed after the latest meaningful captured USER
signature or safety classification change. A fixed 5,000 ms collection
deadline starts when that notice is received and never extends. An initial safe
snapshot still waits for quiet; an unsafe snapshot remains pending at quiet
expiry so a valid late transcript can settle before the absolute deadline. At
absolute expiry, a safe but unsettled snapshot is invalidated and follows the
clarification path. These timers are local policy, not a completeness proof,
and do not depend on an undocumented response-completion event.

Later notices require a fresh user turn and never reuse an earlier utterance.
Late assistant progress, completion timing, and notification speech do not
rewrite an admitted request; user corrections, ambiguous timing, truncation,
and provider replay conflicts remain unsafe. If the provider's missing
transcript arrives after first publication or expiry, it is treated as a late
change and fails closed. Optional diagnostics contain only local opaque
correlation IDs, fixed event/reason values, bounded durations, counts, and an
observation-scope marker; close summaries also report fixed availability,
opened, finalized, close-requested, and observation-duration fields. They
exclude transcript, prompt, provider ID, payload, error, hash, and credential
data. A zero observed-delegation count only describes the observed window and
does not prove that no provider event happened before observation began. The
provider offset is not treated as proof that a user turn was complete. Offline
checks cover transcript ordering, not provider-specific live audio timing or
causal attribution.

## Login and session flow

Open `https://voice.example.com/voice/` after the daemon and proxy are ready.
The browser submits the access token once to `POST /voice/login`. Talon
exchanges it for an expiring, opaque `HttpOnly` session cookie and a CSRF
cookie. There is no sliding refresh. The access token and raw session bearer
are not returned to browser APIs, written to Web Storage, included in session
status, or written to logs. The server persists only hashed session/CSRF
verification values and bounded technical metadata; credential or owner
rotation rotates the verification boundary. Mutating requests use the CSRF
cookie and the `X-CSRF-Token` header. An unauthenticated request cannot create
a session or reach the queue or provider path.

The HTTP boundary exposes these routes:

| Route                                | Purpose                                                     |
| ------------------------------------ | ----------------------------------------------------------- |
| `GET /voice/healthz`                 | Unauthenticated health check                                |
| `POST /voice/login`                  | Exchange the configured token for browser cookies           |
| `GET /voice/auth/session`            | Read-only cookie auth status (`authenticated`, `expiresAt`) |
| `POST /voice/logout`                 | Revoke the browser login and close its active sessions      |
| `POST /voice/sessions`               | Create an authenticated WebRTC session                      |
| `GET /voice/sessions/:id`            | Read retained session, delegation, output, and usage state  |
| `GET /voice/sessions/:id/events`     | Subscribe to authenticated status events with SSE           |
| `POST /voice/sessions/:id/close`     | Hang up or close a session                                  |
| `POST /voice/sessions/:id/playback`  | Report output playback state                                |
| `POST /voice/sessions/:id/telemetry` | Submit bounded browser connection/playback proxies          |

The telemetry route is separate from semantic playback reporting. It accepts
only fixed RTC, audio play-promise, visibility, and interruption categories,
finite browser-local durations and counts, and output IDs that already belong
to the session. Missing, dropped, late, or unassociated observations remain
unknown.

The browser sends a transport offer. The server chooses the configured persona,
provider, live model, output voice, tools, and MCP policy from the current
login. Provider events become bounded context snapshots, then durable voice
delegations on the ordinary queue and `AgentRunner` path.

A remembered login is browser authentication only. It is not a remembered live
audio connection.

## Lifecycle and limits

Talon stores session, delegation, bounded prompt fragments, policy, usage, and
finalization state in SQLite. A restart recovers the prompt history without
replaying completed queue work. A transcript correction supersedes the earlier
context before queue claim; it must not replay an already claimed delegation.
Policy is checked again before execution, so a revoked login or changed
generation/policy prevents new backend work. A hangup skips unclaimed work and
retains the result of work that was already claimed or running. Output state
records execution, delivery, provider acknowledgement, and browser playback
separately, so a late result remains inspectable after the call is closed.

The live-call lifetime, concurrent-session limit, and session-creation rate
limit come from the `voice` settings. Retained voice rows do not contain raw
audio. Include the SQLite voice tables in your local data retention and backup
policy.

## Cost and privacy

The live provider receives the audio and live transcript data required for the
call. Provider-side cloud retention and deletion are controlled by that
provider's account and API settings, not by Talon.

Set `voice.usdPerMinute` only when you have a current provider rate; it is
optional and has no default. With a configured rate, Talon estimates voice cost
from cumulative provider-reported seconds. Final provider usage does not
confirm billing, so the estimate stays `estimated`. When the rate is set and
usage is known but the close is incomplete, the status is `incomplete`. With no
configured rate, the status is `unavailable`. Talon never fabricates a voice
dollar amount from token totals. Backend cost comes only from the AgentRunner
run accounting and is kept separate.

Voice observations across AgentRunner, provider tool events, the host-tools
bridge, and nested sub-agents use a server-owned redaction context:
transcripts, prompts, tool arguments/results, and free-form errors are excluded
from Langfuse. Correlation identifiers are bounded to 256 characters and
allowlisted metadata to 4096 UTF-8 bytes. Native AI SDK telemetry is disabled
for voice descendants, and observation setup, update, and export failures are
best effort without retrying the underlying work. Local database and
operational logs may still contain sensitive bounded text.

While voice is enabled, the server also keeps a bounded, content-free
lifecycle view. It correlates the existing thread, call, delegation, queue,
run, and output IDs from call creation and provider setup through adapter
receipt, context-settled publication, admission, enqueue and claim,
backend-provider start, durable result, output offer, provider acknowledgement,
and closure. Receipt and publication are separate stages, and each duration
uses the server's monotonic clock. Browser playback and cross-clock latency are
not inferred. The view does nothing when observability is disabled. It keeps at
most 64 call handles, 256 milestones, 128 delegations, and 256 outputs per
call, and keeps completed call correlation for 60 seconds. Exporter failures
or saturation drop telemetry only. Missing or restarted context is unknown; late
and unassociated timing is excluded from duration denominators without
rewriting a known observed outcome. This instrumentation never waits for export
or changes queue execution, provider actions, delivery, retries, or
cost/billing status. p50 and p95 values come only from known same-process
durations, with their known-sample count.

## Validation boundaries

The repository includes an offline integration harness that uses the actual
daemon bootstrap, `BrowserVoiceServer`, cookie/CSRF authentication, SQLite
voice migrations, `VoiceSessionService`, the durable bridge, queue, channel
connector, OAuth resolver, and `AgentRunner`. Only the live provider and the
external backend command are fake. It covers normal persona/provider
selection, permitted `channel_send`, approval denial including a direct bridge
attempt, shared-thread recovery across restart, and no old-work replay. Browser
UI checks cover login, denied microphone handling, mute/hangup/restart,
retained closed sessions, a 390px viewport, and console errors against
integrated build assets.

Those checks do not establish a physical iPhone/Safari call, a paid live
provider call, or provider-specific transcript timing in a live audio session.
Run those separately before you treat external-provider or mobile acceptance as
complete.
