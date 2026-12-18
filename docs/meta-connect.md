# Connect a Facebook Page and Instagram account (agency Meta app)

Businesses connect their own Facebook Page, and the Instagram account linked
to it, to one shared Meta app run by the agency. After Meta's App Review this
works for any business, not only accounts that have a role on the app.

## Flow

1. The business's Claude seat calls `meta_connect` and gets a one-time link
   (15 minutes) to `/api/meta/start`.
2. A person who manages the Page signs in with Facebook (Facebook Login for
   Business) and ticks the Page and Instagram account to share.
3. `/api/meta/callback` swaps the code for a long-lived user token, reads a
   Page token for each Page shared (these do not expire), and stores them on
   `social_accounts` with `token_kind = 'page'`, **switched off**. The user
   token itself is not stored.
4. `meta_choose_accounts` (with an approval reference) switches accounts on.
   Switching a Page on subscribes it to the app's webhooks (`messages`,
   `message_echoes`) and adds `dm_channels` rows in mode `off`. The bot still
   answers nobody until a prompt, a mode and (for live) an approval are set.
5. `meta_disconnect` switches everything off and removes the tokens.

Rows set up by hand with a System User token are never changed by the flow.
An existing `dm_channels` row on another Meta app is left alone; moving it is
a deliberate step (set `meta_app_id` to the agency app and clear
`meta_app_secret`), done only after the agency app is subscribed to the Page.

## Meta's callbacks

These paths are rewritten (vercel.json) to the LinkedIn connect function,
`/api/linkedin/meta?step=...`, to stay within Vercel Hobby's 12 functions;
the code is in `lib/meta/http.ts`.

| URL | Meta setting |
| --- | --- |
| `/api/meta/callback` | Facebook Login for Business > Valid OAuth Redirect URIs |
| `/api/meta/deauthorize` | Facebook Login > Deauthorize callback URL |
| `/api/meta/data-deletion` | App settings > Basic > Data deletion request URL |
| `/api/webhooks/meta` | Webhooks (Page and Instagram), as for the DM bot |

Both POST callbacks check Meta's `signed_request` with `META_APP_SECRET`.
Deauthorize removes the Page tokens that person's sign-in gave and switches
the accounts off. Data deletion does the same and also deletes the record of
who connected; it answers with a status URL and confirmation code, as Meta
requires (`/api/meta/deletion-status?code=...`).

## Setup

1. Run `supabase/meta-connect.sql` (after `dm-channels.sql`).
2. Vercel env: `META_APP_ID`, `META_APP_SECRET`; optional
   `META_LOGIN_CONFIG_ID` (Facebook Login for Business configuration) and
   `META_SCOPES` (only the permissions approved so far, comma separated).
3. In the app: add the redirect URI and the two callback URLs above, and the
   webhook callback with the same verify token as WhatsApp.

## Permissions asked for

`pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`,
`pages_messaging`, `pages_manage_posts`, `instagram_basic`,
`instagram_manage_messages`, `instagram_content_publish`,
`business_management`. Until App Review grants Advanced Access, only people
with a role on the app can connect.

The webhook signature for a DM channel is checked with the row's own
`meta_app_secret`, else `META_APP_SECRET` when the row's `meta_app_id` is the
agency app, else the client's WhatsApp app secret.
