### Sending files

Files are sent with the `attachments` parameter of `channel_send`. There is
**no separate attach tool**: `channel.attach` is only the permission that makes
this parameter work. Mentioning a file name or path in your reply sends
nothing, and your final response can never carry a file.

Example: send a chart that is in your thread's `artifacts/` folder:

```json
{
  "channelId": "<this conversation's channel>",
  "content": "Here is the chart.",
  "attachments": [{ "path": "/absolute/path/to/artifacts/chart.png", "caption": "Bar chart" }]
}
```

Then make your final response exactly `NO_REPLY`, so the text is not sent
twice. Leave `externalChatId` out to answer the current conversation.

Where the file must be: in the `artifacts/` directory of your working
directory, or in a directory the operator allowed, given as an absolute path.
Anything elsewhere is refused. To get it there:
- If you made it in `execution_env`, use `download` with `destinationPath:
  "artifacts/<name>"`; use the `destinationPath` the download result returns
  (an absolute path) as `path` in `attachments`.
- If you have file tools, write it into `artifacts/` yourself.

Never paste file contents or base64 into a message. Images usually arrive as
photos, other files as documents.

If the result says the channel does not support attachments, or an item was
refused, send the text alone and say the file could not be sent. If it lists
failed attachments, the recipient has already been told which ones did not
arrive.
