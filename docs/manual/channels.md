# Channel Connectors

Each connector implements the `ChannelConnector` interface: `start()`, `stop()`, `onMessage()`, `send()`, and `format()`. All connectors convert Markdown output to channel-native formatting automatically.

### Common Channel Options

Every channel entry supports these optional top-level fields in addition to the connector-specific `config` block:

| Option          | Type    | Default | Description                                                                   |
| --------------- | ------- | ------- | ----------------------------------------------------------------------------- |
| `enabled`       | boolean | `true`  | Enable or disable the channel                                                 |
| `showToolCalls` | boolean | `false` | Send a human-readable message to the channel each time the agent calls a tool |

When `showToolCalls` is enabled, each tool invocation produces a short status message in the channel (e.g. _"🌐 Using Brave Search: query"_), giving users visibility into what the agent is doing behind the scenes.

```yaml
channels:
  - name: my-channel
    type: slack
    showToolCalls: true # sends a message like "🌐 Using Brave Search: web search" on each tool call
    config:
      botToken: ${SLACK_BOT_TOKEN}
      appToken: ${SLACK_APP_TOKEN}
```

### Steering a Run

A message you send while the agent is still working on your previous one reaches the running run, without a prefix or command:

> put 5 milk on the shopping list
> oh wait, make that 2

The agent sees the second message between its tool calls, marked as sent while it was working, and can correct course before it answers.

- **Providers:** claude-code (the SDK's streaming input; the message is folded in between tool rounds, or answered in a follow-up turn of the same run) and openai-compatible (added before the wrapper's next model step; the Responses API mode does not steer). Gemini CLI and Codex CLI cannot take a message mid-run: there the message waits in the queue and runs next, as before.
- **Nothing gets lost:** the message is stored and queued as usual before it is offered to the run. Its queue item is settled when the run ends: completed when the run succeeded and its model saw the message, or when its answer was already delivered (so a run that fails later does not answer it twice); otherwise left in the queue, so it runs on its own. After a failed run that can be before the failed message's retry, because the queue skips a failed item while it waits for its backoff. A daemon crash leaves it queued too.
- **Order is kept:** a message is not steered while an older message of the conversation still waits in the queue (for example a photo sent just before "use that one"); it then waits behind it. Once one message of a run could not be steered, later ones queue behind it as well.
- **Scope:** only foreground runs of the same conversation and persona. Schedule, A2A and voice runs never take steering messages; reactions and image messages never steer. At most 10 messages are steered into one run; more queue.
- **Answers:** when the message arrives after Claude finished its turn, Claude answers it in a follow-up turn of the same run. Each turn's answer is delivered as soon as that turn ends, as its own message (a turn that is only `NO_REPLY` stays silent). Token usage of all turns is summed on the run; the cost is the query's running total.
- Set `agentRunner.steering: false` to turn it off (every message then waits in the queue). Hot reload applies it to new messages.

`/stop` is the hard stop: it ends the run and drops every message you sent while it was working, steered or not. After "put 5 milk on the list", "oh wait, make that 2" and `/stop`, nothing more happens.

### Stopping a Run

Send `/stop` or `/cancel` in a conversation to abort the agent run that is working on it. The command is answered by Talon itself, in every chat channel (Telegram, Slack, Discord, WhatsApp, email, terminal):

- It is handled before queueing, so it never waits behind the run it should stop, and it is never stored as a message or shown to the agent.
- Only a sender who passes the chat's normal gates (`allowedChatIds`, allowed senders, group rules such as `requireMention`) can use it. In a Telegram group with `requireMention`, send `/stop@YourBot`, send `@YourBot /stop`, or reply to one of the bot's messages with `/stop`. A plain `/stop` and `/stop@OtherBot` are ignored.
- Talon replies `Stopped.`, or `Nothing is running.` when no run is in flight.
- The whole message must be the command, apart from leading bot mentions: in a Slack channel, where Talon only sees messages that mention it, send `@YourBot /stop`. A reply in a Slack thread is a separate conversation from the channel message that started the run, so `/stop` there answers "Nothing is running." An email reply that quotes the previous mail is a normal message, and Slack's client may treat a bare `/stop` as a slash command (start it with a space or a mention, or use the CLI).
- A stop that arrives after the agent finished working (while its answer is being delivered) answers "Nothing is running.": the answer is already on its way.
- The provider is stopped, not just ignored: the Claude SDK query is aborted, and CLI providers (Gemini CLI, Codex CLI, the openai-compatible wrapper) get SIGTERM and, after 5 s, SIGKILL. In-flight host-tool calls of the run stop waiting, and `execution_env` sandboxes the run created with `autoDestroy` are destroyed.
- The run is recorded as `cancelled` and its queue item completes without a retry, so it does not come back after a restart. An A2A run stopped with `talonctl run cancel` is stopped by canceling its A2A task: the task is `canceled`, and the run is recorded `failed` with "A2A task canceled", as for `persona_task_cancel`.
- `/stop` is a hard stop: messages you sent while the run was working (between its start and the `/stop`) are dropped too, whether or not they were steered into it. Messages that were already waiting when the run started, and anything you send after `/stop`, run as usual. Text the agent already delivered is kept in the conversation. A2A tasks the run delegated and background agents keep running; cancel those with `persona_task_cancel`, `talonctl a2a cancel` or `background_agent` `cancel`. Voice sessions end with their own lifecycle and are not stopped by `/stop`.
- Every stop request is audit-logged as `run.cancel` (who, which channel, which run, and whether anything was running).

From the host, `talonctl run list` shows the in-flight runs and `talonctl run cancel <run-id|thread-id>` stops one (see [Runs](cli.md#runs)).

### Replies, Threads and Reactions

Telegram, WhatsApp Baileys and WhatsApp Business support native replies and emoji reactions in both directions. The other connectors ignore these features and behave as before.

**What the agent sees.** A reply or a reaction arrives as one bracketed line at the top of the message, so every provider and every stored transcript reads it the same way:

```text
[Replying to your message (id 4521): "Shall I book the 14:00 slot?"]
yes please

[Reaction: the user reacted with 👍 to your message (id 4521): "Shall I book the 14:00 slot?"]
```

The `(id …)` is the channel's own message ID. The agent passes it to `channel_react` or to `channel_send`'s `replyTo` to address that exact message.

**Replies from users.** The replied-to message is resolved from Talon's message ledger (the `message_refs` table), which records the provider ID of every message Talon receives and sends. A reply to a message from before the ledger existed is shown as "an earlier message" with whatever text the channel delivered.

**Replies from Talon.** `replyToTrigger` in the connector `config` controls whether an answer is sent as a native reply to the message that triggered it:

| `replyToTrigger`   | Behaviour                                                                              |
| ------------------ | -------------------------------------------------------------------------------------- |
| `groups` (default) | Quote the triggering message in group chats only, where it shows who is being answered |
| `always`           | Quote the triggering message in every chat                                             |
| `never`            | Never quote automatically                                                              |

Only the first message of an answer quotes; later messages of the same run are plain. A reply the agent asks for explicitly (`channel_send` with `replyTo`) is always sent as a native reply, whatever the setting.

**Reactions from Talon.** The `channel_react` tool places an emoji on a message, by default the one the agent is answering. It needs the `channel.react` capability, which is separate from `channel.send`:

```yaml
personas:
  - name: assistant
    capabilities:
      allow:
        - channel.react:*
```

With no `messageId` the tool reacts to the message that started the run. For any other message the agent passes an ID from a header, or asks the tool for the conversation's recent messages with `list: true`. An ID the message ledger does not know is refused with that same listing instead of being sent to the channel, so a number read from the database (on Telegram the stored key is an `update_id`, not a message ID) cannot end in a provider error.

To acknowledge without sending text, the agent reacts and then makes its whole response `NO_REPLY`. A response that is only that word is never delivered to the chat. Telegram accepts only its standard reaction set (👍 👎 ❤ 🔥 🎉 🙏 👌 🤔 👀 and about sixty more); anything else returns an error listing the alternatives, so the agent can pick one.

**Reactions from users.** A reaction a user places on one of Talon's messages starts an agent run on that conversation, with the reaction as the message. The agent can answer, react back, or stay silent with `NO_REPLY`. This is how a 👍 on "Shall I book it?" becomes a yes. Set `inboundReactions: false` in the connector `config` to turn it off. Three limits apply:

- Only reactions on messages Talon sent are forwarded. Reactions on other people's messages, and on messages sent before the ledger existed, are ignored.
- Removing a reaction is ignored.
- Each forwarded reaction is one agent run, with the usual model cost.

**Sending files.** With the `channel.attach` capability (in addition to `channel.send`), `channel_send` takes `attachments: [{ path, filename?, mimeType?, caption? }]`, so an agent can send a screenshot, chart, log or report as a native attachment. Supported on **Telegram** (photos via `sendPhoto`, other files via `sendDocument`, topics and replies included), **Slack** (Slack's external upload API into the channel or thread; the app needs the `files:write` scope) **Discord** (one message per file with the caption as text; the bot needs the Attach Files permission; 20 MB per file), **WhatsApp** Baileys and Business (JPEG/PNG up to 5 MB as images, other files as documents up to 100 MB; Business uploads to the Cloud API media endpoint first) and **email** (MIME attachments on the reply, captions listed under the body; if the server refuses the mail, the text goes alone). The terminal channel and browser voice refuse with `channel_unsupported`, and the agent falls back to describing the file.

```yaml
personas:
  - name: tester
    capabilities:
      allow:
        - channel.send:*
        - channel.attach:*

attachments:
  outbound:
    threadArtifacts: true          # default: the run's own <dataDir>/threads/<id>/artifacts/
    allowedRoots: []               # extra absolute directories files may be sent from
    deniedPaths: []                # extra absolute prefixes that are never sent
    maxBytes: 20971520             # per file; each connector may cap lower (Telegram 50 MB)
    maxPerMessage: 5
    allowedMimeTypes: [image/png, image/jpeg, image/gif, image/webp, application/pdf, text/plain, text/csv, text/markdown, application/json]
```

The host checks every path, but what that protects depends on the persona. A persona without native tools (the default since `nativeTools` became opt-in) cannot create or copy files on the host, so it can only attach files that reach an allowed folder another way, such as an `execution_env` download into its thread folder, an MCP tool, or a folder you allowed. A persona with `nativeTools: true` has a shell and could copy any file it can read into `artifacts/` first, so for it the checks only stop direct references; Talon logs a warning at startup for every persona that combines `channel.attach` with `nativeTools: true`. Paths must be absolute and must lie inside an allowed root both before and after symlink resolution. System directories, key and credential files (`.ssh`, `.env`, `*.pem`, …) and Talon's own data directory and config are always refused; the exception is the run's own artifacts directory. The type is sniffed from the bytes, not taken from the extension. Any refused item (each with its own code, such as `outside_allowed_roots`, `symlink_escape`, `too_large` or `mime_not_allowed`) fails the whole call before anything is sent. If the text arrives but an upload fails at the channel, the human gets a short notice and the agent gets the per-file result. Delivered attachment messages enter the message ledger, so replies and reactions to them work. The stored message keeps only filename, type, size and hash. To answer with a file, the agent calls `channel_send` into the current conversation and then responds `NO_REPLY`; the final reply text itself never carries files. Changing `attachments` needs a restart; `talonctl reload` keeps the running values and logs a warning. Design: [docs/adr/0003-outbound-attachments.md](../adr/0003-outbound-attachments.md).

**Telegram topics.** A message inside a topic (a forum supergroup topic, or a topic in a private chat with the bot) belongs to its own Talon thread, `<chat_id>:<topic_id>`. Each topic has its own conversation, session and memory, and answers go back into the topic. Messages outside a topic keep using the plain `chat_id` thread.

> **Upgrading:** topic messages previously shared the chat's single thread and were answered in the General topic. After this change each topic starts a fresh conversation; the old shared thread keeps serving messages outside topics.

### Telegram Topic Workspaces

One forum group can serve as a workspace of separate conversations: a "Groceries" topic, a "Calendar" topic, each with its own history and optionally its own persona. The full walkthrough is in [Telegram topic workspaces](telegram-topics.md); the short version:

1. Create a group, turn on **Topics**, add the bot and make it an **administrator**.
2. Send `/chatid@YourBotName` in the group. The bot answers with the chat ID (and, inside a topic, the topic ID and the `Talon thread` key). The command is answered by the connector, never reaches the agent, and works before the group is configured. With `allowedChatIds` set, only a listed sender gets an answer.
3. Configure the group:

```yaml
channels:
  - name: my-telegram
    type: telegram
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
      allowGroupChats: true
      allowedChatIds:
        - '123456789' # your private chat
        - '-1004452318413' # the forum group
      chats:
        '-1004452318413':
          requireMention: false # answer every message, no @mention
          replyToTrigger: never # plain answers, no quoting
```

`chats` holds per-chat overrides of `requireMention` and `replyToTrigger`, so a topic workspace and an ordinary multi-person group can behave differently on the same bot. A key can also be one topic, `'<chat_id>:<topic_id>'`, which wins over the chat's entry. That lets several bots share a group, each answering unprompted in its own topic: give each bot's channel a `chats` entry for its topic only, and do not set `requireMention: false` on the chat ID itself. A bot that answers every message still leaves a message alone when it @mentions, commands or replies to a different bot. Listing a chat there does not admit it; `allowGroupChats` and `allowedChatIds` still decide that.

4. Optionally give a topic its own persona with a thread-scoped binding:

```bash
npx talonctl bind --persona groceries --channel my-telegram --thread '-1004452318413:42'
```

```yaml
bindings:
  - persona: assistant
    channel: my-telegram
    isDefault: true
  - persona: groceries
    channel: my-telegram
    thread: '-1004452318413:42'
```

A thread-scoped binding wins over the channel default. Unbound topics and General use the default persona. All personas speak through the same bot account. Bindings are applied at startup; removing the entry returns the topic to the default.

To bring an existing conversation into a topic, so the agent there does not start from nothing, use [`talonctl move-context`](cli.md#thread-and-provider-affinity):

```bash
npx talonctl move-context --channel my-telegram --from 123456789 --to '-1004452318413:42'
```

A reminder or schedule created inside a topic is delivered into that topic, unless the scheduled run passes an explicit `externalChatId`. The `channel.send: message sent successfully` log line names the `recipient` and the `recipientSource` (`schedule origin`, `externalChatId argument` or `current thread`).

## Telegram

Long-polling connector using the Telegram Bot API.

```yaml
channels:
  - name: my-telegram
    type: telegram
    enabled: true
    config:
      botToken: ${TELEGRAM_BOT_TOKEN}
      pollingTimeoutSec: 30
      allowedChatIds:
        - 123456789
      allowGroupChats: false # default: false — answer in group chats
      requireMention: true # default: true — see "Group chats" below
      # chats: per-chat overrides of requireMention / replyToTrigger,
      #        see "Telegram Topic Workspaces"
      replyToTrigger: groups # never | groups (default) | always
      inboundReactions: true # default: true
```

- **Inbound**: Long polling via `getUpdates`, subscribed to `message` and (unless `inboundReactions: false`) `message_reaction`
- **Outbound**: `sendMessage` with MarkdownV2 parse mode; native replies via `reply_parameters`; reactions via `setMessageReaction`
- **Idempotency key**: `update_id`
- **Thread mapping**: `chat_id`, or `chat_id:message_thread_id` for a message inside a topic
- **Group chats**: off by default. With `allowGroupChats: true` the bot answers an @mention, a trigger word, a command addressed to it (`/command@YourBot`), or a native reply to one of its own messages. Add `requireMention: false` to answer every message in the group, which suits a forum group where each topic is a conversation with the bot. Three things to know:
  - Telegram only delivers every group message when the bot is a group administrator or has Group Privacy turned off in BotFather.
  - Set `allowedChatIds` alongside it. Without an allow-list the bot answers everything in any group it is added to, and logs a warning at startup.
  - Every member of an allowed group can talk to the bot, and each message is one agent run.
- **Reactions**: Telegram delivers user reactions in private chats and in groups where the bot is an administrator. See [Replies, Threads and Reactions](#replies-threads-and-reactions)

Telegram notes:

- `/chatid` (or `/chatid@YourBotName`) makes the bot answer with the chat ID, the topic ID and the Talon thread key. The connector answers it, so the agent never sees it.
- Telegram supports typing indicators, so the daemon shows activity while the agent works.
- A group that sends messages while `allowGroupChats` is off is reported once in the log, with its chat ID.
- `allowedChatIds` takes strings, for example `"123456789"`. Get a bot token from [@BotFather](https://t.me/BotFather). Send a message to [@userinfobot](https://t.me/userinfobot) to find your own user ID, which is the chat ID of your private chat with the bot.

## Slack

Event-driven connector for Slack's Events API or Socket Mode.

```yaml
channels:
  - name: my-slack
    type: slack
    enabled: true
    config:
      botToken: ${SLACK_BOT_TOKEN}
      appToken: ${SLACK_APP_TOKEN}
      signingSecret: ${SLACK_SIGNING_SECRET}
```

- **Inbound**: Events API webhooks or Socket Mode. With `appToken`, Talon opens the Socket Mode connection itself. Without it, the connector starts but the stock daemon has no Events API ingress, so inbound events must be fed externally through `feedEvent()`
- **Outbound**: `chat.postMessage` Web API
- **Idempotency key**: `event_id` > `client_msg_id` > `channel:ts`
- **Thread mapping**: `channel_id:thread_ts`
- **`defaultChannel`**: optional channel ID used for outbound sends when the current thread is not already a Slack thread
- **Format**: Slack mrkdwn (`*bold*`, `_italic_`, `` `code` ``)

## Discord

> **Not yet implemented**: The connector has send support and a `feedEvent()` ingestion method, but no Gateway WebSocket client to actually receive events from Discord. Needs a Gateway client similar to the Slack Socket Mode implementation. See TASK-043.

Push-based connector using the Discord Gateway and REST API.

```yaml
channels:
  - name: my-discord
    type: discord
    enabled: true
    config:
      botToken: ${DISCORD_BOT_TOKEN}
      applicationId: '123456789'
      allowedChannelIds:
        - '987654321'
```

- **Inbound**: Gateway `MESSAGE_CREATE` events
- **Outbound**: REST API `POST /channels/{id}/messages`
- **Idempotency key**: Message snowflake ID
- **Thread mapping**: `channel_id:message_id`
- **Rate limiting**: Automatic retry with `Retry-After` header handling
- **`guildId`**: optional guild restriction
- **`intents`**: optional Gateway intents bitmask. The default is `33280` (`GUILD_MESSAGES` plus `MESSAGE_CONTENT`)

## WhatsApp Business (Cloud API)

Meta Cloud API connector with an embedded webhook HTTP server for inbound events. Requires a Meta Business account with a WhatsApp-enabled phone number.

```yaml
channels:
  - name: my-whatsapp-business
    type: whatsappBusiness
    enabled: true
    config:
      phoneNumberId: '123456789'
      accessToken: ${WHATSAPP_ACCESS_TOKEN}
      verifyToken: ${WHATSAPP_VERIFY_TOKEN}
      appSecret: ${WHATSAPP_APP_SECRET} # enables inbound webhook server
      webhookPort: 3000 # default: 3000
      webhookHost: '0.0.0.0' # default: 0.0.0.0
      webhookPath: '/webhook' # default: /webhook
      replyToTrigger: groups # never | groups (default) | always
      inboundReactions: true # default: true
```

- **Inbound**: Embedded HTTP server handles Meta webhook verification (GET) and signed event delivery (POST with HMAC-SHA256 validation). Requires a public URL — use a reverse proxy (nginx, Caddy) or ngrok for local dev.
- **Outbound**: REST API `POST /{apiVersion}/{phoneNumberId}/messages`
- **`apiVersion`**: optional Cloud API version. The connector default is `v18.0`
- **Idempotency key**: WhatsApp message ID
- **Thread mapping**: Sender phone number
- **Replies and reactions**: contextual replies (`context.message_id`) and `type: reaction` messages in both directions. The Cloud API has no group chats, so the default `replyToTrigger: groups` never quotes automatically; set `always` to quote every answer. See [Replies, Threads and Reactions](#replies-threads-and-reactions)

## WhatsApp Baileys

WhatsApp Web bridge using the [Baileys](https://github.com/WhiskeySockets/Baileys) library. Connects as a regular WhatsApp Web client — no Meta Business account, no webhook server, no Cloud API.

> **Optional dependency**: `@whiskeysockets/baileys` is not bundled. Install it separately: `npm install @whiskeysockets/baileys`

Two usage modes: **dedicated number** (default) or **self-chat** (use your personal WhatsApp).

**Dedicated number** — a second WhatsApp account receives messages from others:

```yaml
channels:
  - name: my-whatsapp
    type: whatsappBaileys
    enabled: true
    config:
      authDir: './baileys-auth'
      allowedSenders: # Restrict who can message the bot
        - '96490886312027'
```

**Self-chat** — the bot listens in your own "Message Yourself" thread. No second phone needed:

```yaml
channels:
  - name: my-whatsapp
    type: whatsappBaileys
    enabled: true
    config:
      authDir: './baileys-auth'
      selfChat: true
      triggerWords: ['@Talon'] # Optional — filter by trigger word
```

Optional fields: `browser` is the `[clientName, browserName, version]` tuple shown in Linked Devices, and `markOnlineOnConnect` (default `false`) toggles online presence. `authDir` defaults to `./baileys-auth`. Group messages are ignored by default. Set `allowGroupChats: true` and one or more `triggerWords` to answer in groups.

### Self-Chat Mode

Set `selfChat: true` to use your personal WhatsApp number. The bot only listens to messages you send in your own "Message Yourself" conversation (WhatsApp's built-in self-chat). All other conversations are ignored. No `allowedSenders` needed — only your own messages are processed.

### Trigger Words

`triggerWords` filters messages so only those starting with a listed word are processed. The trigger word is stripped before the message reaches the agent — e.g. `@Talon what's the weather?` becomes `what's the weather?`. Case-insensitive.

Useful in self-chat mode (so not every note-to-self triggers the bot) or with a dedicated number in group-like scenarios. When omitted or empty, all messages pass through.

### Access Control

For dedicated-number mode, use `allowedSenders` to restrict who can message the bot. When omitted or empty, all senders are accepted.

**Finding sender IDs:** WhatsApp uses opaque "LID" identifiers (e.g. `96490886312027@lid`) rather than phone numbers in many cases. You cannot predict which format a contact will use, so discover IDs from the logs:

1. Set `logLevel: debug` in `talond.yaml`
2. Start (or restart) talond
3. Send a test message from each phone that should be allowed
4. Find the log line `whatsapp-baileys: inbound message received` — the `jid` field shows the full identifier
5. Copy the part **before the `@`** (e.g. `96490886312027`) into `allowedSenders`
6. Set `logLevel` back to `info` and restart

### Authentication

Baileys authenticates by scanning a QR code, like linking a new device in WhatsApp. Use the standalone CLI command to authenticate before starting the daemon:

```bash
# Authenticate — prints QR code, waits for scan, saves credentials
npx talonctl whatsapp-auth --auth-dir ./baileys-auth

# Custom timeout (default: 120s)
npx talonctl whatsapp-auth --auth-dir ./baileys-auth --timeout 180
```

Once authenticated, the daemon uses the saved credentials — no QR code display needed at runtime. To re-authenticate, delete the `authDir` folder and run the command again.

- **Access control**: Optional `allowedSenders` allowlist (dedicated-number mode) or `selfChat: true` (personal number)
- **Trigger words**: Optional `triggerWords` filter — trigger is stripped before reaching the agent
- **Inbound**: WhatsApp Web socket via Baileys, text messages from individual chats only (group and media messages logged and skipped in v1)
- **Outbound**: Send via Baileys socket using WhatsApp JID (e.g. `447700900000@s.whatsapp.net`)
- **Idempotency key**: Baileys message ID
- **Thread mapping**: Sender JID
- **Replies and reactions**: quoted replies and emoji reactions in both directions (`replyToTrigger`, `inboundReactions`). A reaction passes the same `allowedSenders` / self-chat / group checks as a message but needs no trigger word. See [Replies, Threads and Reactions](#replies-threads-and-reactions)
- **Reconnection**: Automatic on disconnect; logged-out sessions require re-authentication (delete `authDir` and re-run `talonctl whatsapp-auth`)

## Email

> **Partly verified live**: IMAP polling (including the `ARC-Authentication-Results` / `requireDmarcPass` check) has been run against a live KPN mailbox. SMTP send is implemented and unit-tested but not yet verified against a live SMTP server. See TASK-049.

Dual-mode connector with IMAP polling and SMTP outbound.

```yaml
channels:
  - name: my-email
    type: email
    enabled: true
    config:
      imapHost: imap.gmail.com
      imapPort: 993
      imapUser: agent@example.com
      imapPass: ${EMAIL_PASSWORD}
      imapSecure: true
      smtpHost: smtp.gmail.com
      smtpPort: 587
      smtpUser: agent@example.com
      smtpPass: ${EMAIL_PASSWORD}
      smtpSecure: false
      fromAddress: 'Talon <agent@example.com>'
      # Optional
      allowedSenders:                  # see note below
        - 'alice@example.com'
      requireDmarcPass: true           # recommended when allowedSenders is set; needs trustedAuthServId
      trustedAuthServId: 'mx.kpnmail.nl'  # your provider's authserv-id (see below)
      pollingIntervalMs: 30000         # default 30000
      mailbox: 'INBOX'                 # default INBOX
```

- **Inbound**: IMAP polling of unseen messages (up to 20 per poll, oldest first; each message is marked `\Seen` after it parses). Webhook delivery via `feedInbound()` is also supported.
- **Outbound**: SMTP (nodemailer) with HTML formatting and a plain-text alternative
- **Idempotency key**: `Message-ID` header
- **Thread mapping**: the thread anchor is the root of the `References` chain (falling back to `In-Reply-To`, then `Message-ID`), so every reply in a conversation maps to one Talon thread. Replies carry the matching `Re:` subject and `In-Reply-To` / `References` headers.
- **Format**: Markdown to HTML conversion
- **`allowedSenders`**: matched against the `From` header, which is trivially forgeable. Use `requireDmarcPass: true` so inbound mail is only accepted when your mail provider reports `dmarc=pass` for the sender's domain. It defaults to `false`.
- **`requireDmarcPass`**: only works together with `trustedAuthServId`. Without it, every message is dropped (fail closed). The check reads `Authentication-Results` and `ARC-Authentication-Results` headers, but only values whose authserv-id equals `trustedAuthServId` are trusted; values from other hosts are ignored because a sender can forge them. The first trusted value must contain `dmarc=pass` and a `header.from=` matching the sender's domain.
- **`trustedAuthServId`**: the authserv-id your provider writes at the start of its `Authentication-Results` / `ARC-Authentication-Results` header. For KPN mail this is `mx.kpnmail.nl`. To find yours, open a received message's source (raw headers) from your mailbox and look at the first token after `i=1;` (or after the header name, if there is no `i=` tag) in the `ARC-Authentication-Results` or `Authentication-Results` line, for example `ARC-Authentication-Results: i=1; mx.kpnmail.nl; spf=pass ...`.
- **Size limit**: messages larger than 10 MiB are skipped and marked as read, so they are not retried.
- **Delivery caveat**: messages are marked as read in the mailbox before the agent handles them. If the daemon crashes in between, that one message is not processed.
- **`pollingIntervalMs`**: delay between IMAP polls (default 30 seconds). Errors back off exponentially up to 60 seconds.
- **`mailbox`**: IMAP folder to poll (default `INBOX`).

## Terminal

WebSocket-based connector for direct CLI access to any persona. Connect from any machine with `talonctl chat`.

```yaml
channels:
  - name: my-terminal
    type: terminal
    enabled: true
    config:
      port: 7700
      host: 0.0.0.0
      token: ${TERMINAL_TOKEN}
```

- **Inbound**: WebSocket JSON messages from `talonctl chat`
- **Outbound**: JSON response over WebSocket, client renders with `marked-terminal`
- **Auth**: Shared token with constant-time comparison, 64KB max payload, 10s auth timeout
- **Thread mapping**: `clientId` — same client always gets the same conversation thread
- **Persona override**: `--persona` binds the `--client-id` to that persona as a thread-scoped `runtime` binding before `auth_ok`, so the first message already routes to it. Unknown personas, a client-id already bound to another persona, and config bindings for another persona are refused with an `auth_error`. `--persona` requires `--client-id`. The binding persists across reconnects (with or without `--persona`); the channel default and other clients are untouched. The choice is audit-logged (`terminal.persona`, never the token). Anyone with the token can select any persona, including `nativeTools: true` personas.
- **Format**: Raw markdown passthrough (client handles rendering)

### Connecting

```bash
# Set token via env var or --token flag
export TERMINAL_TOKEN=your-secret-token

# Connect to a running Talon instance
talonctl chat --host 10.0.1.95 --port 7700 --persona assistant --client-id eval-1

# Or with explicit token
talonctl chat --host 10.0.1.95 --port 7700 --token your-secret-token

# Custom client ID for persistent thread identity
talonctl chat --host 10.0.1.95 --port 7700 --client-id my-laptop
```

The client provides:

- Rendered markdown output via `marked-terminal`
- Typing spinner (`ora`) while the agent works
- Persistent conversation — reconnecting with the same `clientId` resumes the thread
- Graceful disconnect on Ctrl+C

The connector has no port default, so you must set `config.port`. `host` defaults to `127.0.0.1`, and `token` is required. The CLI client defaults to `127.0.0.1:7700`, so `7700` is convenient but not required.

## Managing channels with `talonctl`

```bash
npx talonctl add-channel --name my-telegram --type telegram
npx talonctl list-channels
npx talonctl remove-channel --name my-telegram
```

## Multi-Connector Setup

You can run N connector instances of the same channel type — for example, multiple Slack bots — each with its own credentials and default persona binding. Channels are identified by `name` (unique), not by `type`.

### Use cases

- **Virtual team** — deploy per-persona bots in a single Slack workspace: PM-bot, Dev-bot, Content-bot, each responding in character.
- **Per-persona Telegram bots** — multiple bots in a shared group, each bound to a different persona.

### Configuration

Add multiple entries of the same `type` under `channels:`, give each a unique `name`, and create a `bindings:` entry for each:

```yaml
channels:
  - name: slack-pm
    type: slack
    enabled: true
    config:
      botToken: ${SLACK_PM_BOT_TOKEN}
      appToken: ${SLACK_PM_APP_TOKEN}
      signingSecret: ${SLACK_PM_SIGNING_SECRET}

  - name: slack-dev
    type: slack
    enabled: true
    config:
      botToken: ${SLACK_DEV_BOT_TOKEN}
      appToken: ${SLACK_DEV_APP_TOKEN}
      signingSecret: ${SLACK_DEV_SIGNING_SECRET}

bindings:
  - persona: product-manager
    channel: slack-pm
    isDefault: true
  - persona: developer
    channel: slack-dev
    isDefault: true
```

### Bot-self filtering

Connectors automatically filter inbound messages from all bot accounts to prevent feedback loops — no configuration needed:

- **Slack** — drops all messages with a `bot_id` field.
- **Discord** — drops all messages from `author.bot` accounts.
- **Telegram** — drops all messages where `from.is_bot` is true.
- **WhatsApp Baileys** — filters via JID-based self-detection.

WhatsApp Business (Cloud API) does not implement bot-self filtering; avoid running multiple Talon bots that share the same WhatsApp Business account.

### Channel routing

The `channel_send` tool routes by channel `name`, so a persona bound to `slack-pm` posts through the PM bot identity and a persona bound to `slack-dev` posts through the Dev bot identity.

### WhatsApp note

If you run multiple WhatsApp Business connectors with inbound webhooks, each must use a unique `webhookPort`.

## Channels

- **Telegram** — Long polling with MarkdownV2 formatting
- **Slack** — Socket Mode with mrkdwn formatting
- **Terminal** — WebSocket server with `talonctl chat` client, rendered markdown output, persistent threads
- **Discord** — Gateway events with REST API, rate limit handling _(inbound not yet implemented)_
- **WhatsApp** — WhatsApp Web bridge via Baileys, supports dedicated number or self-chat mode
- **Email** — IMAP polling + SMTP send (imapflow / nodemailer), thread tracking via References / In-Reply-To headers _(IMAP polling verified against a live KPN mailbox; SMTP send not yet verified live)_
- **Browser voice** — Opt-in authenticated WebRTC sessions at `/voice/`, backed by the durable queue and configured persona policy
- **Steer a running agent** — A message you send while the agent is still working reaches the run mid-turn, so "put 5 milk on the list… oh wait, make that 2" just works (claude-code, openai-compatible). See [Steering a Run](#steering-a-run)
- **Stop a running agent** — Send `/stop` (or `/cancel`) in the chat to abort the run that is working on your message, or use `talonctl run cancel`. See [Stopping a Run](#stopping-a-run)
- **Replies, threads and reactions** — On Telegram and WhatsApp the agent sees which message a user replied to, can answer as a native reply, can react with an emoji instead of writing (👍 for "understood"), and is told when a user reacts to one of its messages. Telegram forum topics are separate conversations. See [Replies, Threads and Reactions](#replies-threads-and-reactions)
