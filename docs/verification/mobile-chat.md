# Connect a mobile chat

An admin can link one Telegram bot and one WhatsApp Business number to this
workspace. Each supports up to 32 private contacts. Each contact goes to one
room. Several contacts can share a room.

**Only link people you trust with the room and the actions its bots can take.**
A contact can ask the team to act with the connecting admin's access. Their
messages appear in the room. Bot replies may include information from the
room or its connected tools. The provider receives the forwarded text.
Use separate rooms when contacts should have separate context.

## Prepare the receiver

1. Finish creating a group chat and choose **Auto** for who replies. Make
   sure a bot in the room can respond. Keep Advance Grok running.
2. Set `OMB_WEBHOOK_PUBLIC_URL` to your public HTTPS origin, for example
   `https://hooks.example.org`, then restart the server. The two paths are
   `/hooks/mobile/telegram` and `/hooks/mobile/whatsapp`.
3. Forward those paths to the webhook receiver on loopback. Its port is
   `OMB_WEBHOOK_PORT`, by default the app port plus one (usually 8800).
   The deployment Caddy configuration already routes `/hooks/*` there.
   Leave the application API private. Preserve the original JSON bytes,
   headers and query parameters. Omit query strings, credentials and
   request bodies from proxy logs.
4. Open **Settings → Devices → Mobile chat** as an admin on the host. The
   setting is hidden when managed policy blocks remote access. Confirm the
   displayed address is the one you intend to share.

## Telegram

1. Create a dedicated bot with **@BotFather**. Ask the person to start a
   private conversation with it. Before a webhook is registered you can use
   the [Telegram Bot API getUpdates method](https://core.telegram.org/bots/api#getupdates)
   from a trusted client to find their numeric `message.chat.id`. Confirm the
   person's identity separately. Group IDs and bot senders are ignored.
2. Expand **Telegram** and enter the bot token, private chat ID and Auto room.
   Leave **Webhook secret** empty to generate a random secret, or enter 16–256
   letters, digits, hyphens or underscores. Choose **Save**.
3. Choose **Register Telegram** to set the bot's webhook. This replaces any
   existing webhook for that bot. Telegram will send messages and button taps
   with the secret header. Register again after changing the bot token, secret
   or public address.
4. Send a short question to the bot. Verify the question reaches the room
   and the named bot's reply arrives in that private chat.

## WhatsApp

1. In your Meta developer app with WhatsApp Cloud API enabled, obtain the
   sending phone number ID, app secret and an access token with messaging
   permission for that number. Choose your own random verification token
   of at least 16 characters. Keep it separate from the app secret.
2. Expand **WhatsApp**, enter these values and add the person's phone number
   with country code, for example `+12025550123`. Select an Auto room and save.
3. In Meta's WhatsApp webhook configuration, use the displayed callback address
   and the same verification token. Subscribe to the **messages** field and
   ensure the app is subscribed to the right WhatsApp Business account.
   The receiver checks the challenge token and verifies each POST using the
   app secret and the original request bytes.
4. Have that person send the business number a text message. Check both the
   room and the private reply. WhatsApp's customer service window applies to
   replies. Delivery receipts and media do not initiate turns.

## Approvals, access and recovery

- **Allow one-time approvals** starts off for every contact. Turn it on only
  for contacts who may decide permission requests from their own messages.
  Choose **Allow once** or **Deny**, or reply with the corresponding word and
  the code shown. A code belongs to the originating contact, connection,
  thread, bot and pending request. It expires after 15 minutes. Long prompts
  and local computer permissions require review in Advance Grok.
- Saving settings, disconnecting or restarting invalidates outstanding mobile
  codes. Review any open requests in the room. A remote admin session must
  remain valid. If it ends, an admin can review and save the connection again.
  Losing access to the room or changing it away from Auto pauses its route.
- Credentials are write-only in Settings. Leave existing password fields
  blank to keep them. They are encrypted on disk. Neither the encrypted file
  nor its local key goes into a workspace backup. Reconnect on a new host.
- **Disconnect** removes the local credentials and all routes for that
  provider. Remove the webhook in Meta or use Telegram's `deleteWebhook`
  separately when retiring the provider. Rotate credentials there if exposed.
- The server remembers the latest 2,048 accepted delivery IDs as hashes.
  Acknowledgement means the message was accepted for processing. The queue
  is in memory. After interruption or a delivery failure, check the room
  before resending a request that could repeat an action.

## Verify offline

Run from the repository root with dependencies installed.

```sh
pnpm exec vitest run server/mobile-chat.test.ts server/mobile-chat.e2e.test.ts src/components/settings/pages/DevicesPage.dom.test.ts
```

The end-to-end test launches an isolated server with two Auto rooms, a fake
model and intercepted provider requests. It sends a signed WhatsApp message
and a Telegram update, checks the selected rooms and recipients, exercises
both approval decisions, and tries a duplicate delivery, another contact's tap
and a replay. No provider account, public listener or live workspace is needed.
