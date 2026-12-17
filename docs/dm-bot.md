# Instagram DMs and Facebook Messenger

The bot that answers WhatsApp can also answer a client's Instagram DMs and
Facebook Page messages. Same deployment, same `conversations` and
`messages` tables, same "a person replied, so the bot goes quiet" rule.
Each Instagram account or Facebook Page is one row in `dm_channels`.

## Safe by default

Every channel row has a `mode`:

| mode    | what happens to a customer's message |
|---------|--------------------------------------|
| `off`   | Stored. Nothing is generated or sent. This is the default. |
| `draft` | Stored, and the bot writes the reply it *would* send, stored as a `draft` message. Nothing is sent. |
| `test`  | Real replies only to the accounts listed in `test_sender_ids`. Everyone else gets a draft. |
| `live`  | Real replies to everyone. |

The database refuses `test` or `live` without a `system_prompt`, and
refuses `live` without an `approval_ref` (who approved go-live and the
prompt). A channel never uses the WhatsApp prompt: it needs its own.

## How it works

```
Instagram DM / Messenger message
  -> Meta webhook (object "instagram" or "page")
  -> POST /api/webhooks/meta   (same function as /api/webhooks/whatsapp)
  -> dm_channels row by Page id / Instagram account id, signature check with that app's secret
  -> conversations (channel = instagram | messenger), messages
  -> Claude (dm_channels.system_prompt) -> POST /{page-id}/messages with a Page token
```

- **Which client:** the webhook entry id (Page id or Instagram account id)
  picks the `dm_channels` row, like `phone_number_id` does for WhatsApp.
- **Token:** replies go out through the Facebook Page (for Instagram, the
  Page it is linked to) using a Page token derived from the System User
  token already stored in `social_accounts` for that Page. The System User
  token needs the messaging permissions below.
- **A person takes over:** Meta echoes every message the Page or Instagram
  account sends. The bot's own replies are recognised by their message ids
  (and `meta_app_id`). Any other echo is a person replying from the Meta
  Business Suite inbox or the Instagram app: it is stored as a `human`
  message and the conversation is set to `human`, so the bot stops on that
  thread. Set `conversations.status` back to `'bot'` to hand it back.
- **Not answered:** photos, voice notes, stickers, shared posts and story
  mentions are logged as `[image message]` etc. but not answered.
- **Long replies** are split to fit Meta's limits (1000 bytes on Instagram,
  2000 characters on Messenger).
- Replies are always to a message the customer has just sent, so they sit
  inside Meta's 24-hour window. The bot never starts a conversation.

## Meta setup per client

Done in the client's own Meta app (the one the social publisher uses, see
[social-publisher.md](social-publisher.md)), by someone with full control
of the Business Portfolio.

1. **Add the messaging use cases** to the app (App Dashboard > Use cases >
   Add): *Engage with customers on Messenger from Meta*, and confirm
   *Manage messaging & content on Instagram* includes messaging. In each,
   add the permissions `pages_messaging`, `pages_manage_metadata` and
   `instagram_manage_messages`.
2. **Webhooks.** For the Page (Messenger) and Instagram products, set
   - Callback URL: `https://<your-vercel-url>/api/webhooks/meta`
   - Verify token: the deployment's `WHATSAPP_VERIFY_TOKEN`
   - Fields: `messages` and `message_echoes` for Messenger; `messages`
     for Instagram (echoes come on the same field).
3. **Subscribe the Page to the app** (Messenger API settings > Webhooks >
   Add subscriptions > pick the Page > `messages`, `message_echoes`), or
   `POST /{page-id}/subscribed_apps?subscribed_fields=messages,message_echoes`
   with the Page token. This also turns on the Instagram account linked to
   that Page.
4. **New System User token.** Generate a new never-expiring token for the
   same System User and app with the publisher's permissions *plus*
   `pages_messaging`, `pages_manage_metadata`, `instagram_manage_messages`.
   Paste it into `social_accounts.access_token` on the client's Facebook and
   Instagram rows (Supabase dashboard, never chat or git).
   Check it in Meta's Access Token Debugger: if `pages_messaging` is missing
   from its scopes (Meta sometimes leaves it out of System User tokens),
   Messenger replies fail with error #230. Then generate a Page token in the
   app's Messenger API settings > Generate access tokens for that Page and
   put it in `dm_channels.page_access_token` on the messenger row.
5. **Instagram app:** Settings > Messages and story replies > Message
   controls > Connected tools > **Allow access to messages** must be on.
6. **Turn off Meta's own automated replies** (Business Suite > Inbox >
   Automations: instant reply, away message, FAQs) on both channels before
   `test`. Their messages echo like a person's and would make the bot go
   quiet on every new thread.
7. **Access level check.** An app at Standard Access only gets webhooks for
   people with a role on the app on some products. Meta says a Messenger
   app used only for its own Page needs no App Review; Instagram's docs are
   less clear. Prove it before going live: in `draft` mode, have someone
   with **no** role on the app send a DM, and check that a `customer` row
   and a `draft` row appear. If nothing arrives, the app needs Advanced
   Access for `instagram_manage_messages` / `pages_messaging` (App Review
   and Business Verification).

## Database setup per client

Run `supabase/dm-channels.sql` once (before deploying this code). Then, for
each channel, copy `supabase/onboard-dm-channel.example.sql`, fill it in
and run it. It starts in `off`.

Moving through the modes:

```sql
-- See what customers ask, and what the bot would say, without sending anything
update dm_channels set mode = 'draft', system_prompt = '<prompt>' where channel = 'instagram' and account_id = '<ig id>';

-- Real replies to your own test account only (its IGSID / PSID is customer_phone on its conversation row)
update dm_channels set mode = 'test', test_sender_ids = array['<id>'] where ...;

-- Everyone, once the business owner has approved the prompt and go-live
update dm_channels set mode = 'live', approval_ref = '<who approved, where>' where ...;

-- Stop at once
update dm_channels set mode = 'off' where ...;
```

Read `dm_status` for a token-free overview, and the drafts with:

```sql
select v.channel, m.role, m.content, m.created_at
from messages m join conversations v on v.id = m.conversation_id
where v.channel in ('instagram', 'messenger')
order by m.created_at desc limit 50;
```
