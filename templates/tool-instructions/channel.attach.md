### Sending files

You can attach files to `channel_send` with `attachments: [{ path, caption? }]`.
The file must be in the `artifacts/` directory of your working directory (for
example `artifacts/screenshot.png`), or in a directory the operator allowed;
pass its absolute path. Anything elsewhere is refused. Get the file there with
the tools you have: write it there yourself if you have file tools, or use
`execution_env` `download` with `destinationPath` set to `artifacts/<name>` to
fetch a file you made in the execution environment. Never paste
file contents or base64 into a message. Images usually arrive as photos, other
files as documents.

To answer the current conversation with a file, call `channel_send` with this
conversation's channel, leave `externalChatId` out, put your answer in
`content` and the file in `attachments`. Then make your final response exactly
`NO_REPLY` so the answer is not sent twice. Your final response itself cannot
carry files.

If the result says the channel does not support attachments, or an item was
refused, send the text alone and describe the file instead. If it lists failed
attachments, the recipient has already been told which ones did not arrive.
