# Commerce Engine

Candiotes Group's multi-tenant WhatsApp commerce bot. One deployment, one
database, every client (Belora first) added as a row of config — not as a
new deployment or a new codebase.

**This repo is to be private.** It is public only until the Vercel team
moves to Pro: on Vercel's free Hobby plan a private repo owned by a GitHub
organisation stops auto-deploying, and Hobby allows only 12 functions.
Either way, no real credential ever belongs in this repo: `.env.example`
holds only empty placeholders, and every actual secret (WhatsApp tokens,
the Meta app secret, Supabase keys, Shopify webhook secrets) lives in
Vercel environment variables and the Supabase tables, set directly in
their dashboards, never committed and never pasted into a file here. The
SQL templates in `supabase/` are examples for the same reason, and no real
customer phone number or client detail belongs in code comments or docs.

## What it does

- Answers customer WhatsApp messages using Claude, in that client's brand
  voice (their `system_prompt`), remembering the conversation per customer.
- Can answer Instagram DMs and Facebook Messenger the same way, per channel,
  off until switched on: see [docs/dm-bot.md](docs/dm-bot.md).
- Sends an order confirmation and a shipping update automatically, via
  Shopify webhooks, as pre-approved WhatsApp template messages.
- Sends an "order completed" WhatsApp once The Courier Guy marks the parcel
  delivered (checked every 3 hours by pg_cron). Needs the courier waybill as
  the Shopify fulfillment's tracking number, a Courier Guy API key in
  `TCG_API_KEY_<SLUG>` and an approved `order_completed_template`.
- Stays out of the way the moment a human takes a conversation over — set
  `conversations.status = 'human'` for that thread and the bot goes quiet
  on it, permanently, until you set it back.
- All on the *same* WhatsApp number a business already uses for its human
  inbox (e.g. Belora's Ledgerly inbox) — customers never see a seam between
  bot and human.

## Architecture in one paragraph

Every webhook Meta or Shopify calls hits this one Vercel deployment.
Meta's payload carries the `phone_number_id` it was sent to; Shopify's
webhook URL carries a `?client=<slug>` query param. Either way, the first
thing every handler does is look up *which client* this event belongs to
in Supabase, then does everything else (verifying the signature, calling
Claude, sending the WhatsApp reply, logging to the database) using that
client's own credentials. Onboarding client #2 is a SQL insert, not a
redeploy.

## Repo layout

```
api/webhooks/whatsapp.ts            - incoming WhatsApp messages (GET = Meta verification, POST = messages);
                                      also Instagram DMs and Messenger (served as /api/webhooks/meta too)
api/webhooks/shopify-order.ts       - Shopify "orders/create" -> WhatsApp order confirmation
api/webhooks/shopify-fulfillment.ts - Shopify "fulfillments/create" or "orders/fulfilled" -> WhatsApp shipping update
api/orders/check-delivered.ts       - pg_cron: courier says delivered -> WhatsApp "order completed"
api/track/[client]/[orderId].ts     - the "Track my order" button's destination (302 redirect)
api/health.ts                       - GET /api/health sanity check
api/social/[action].ts              - pg_cron: run (publish due posts, carry out deletes), health (daily
                                      connection check + recent-post sync), import (weekly plans from Drive)
api/review.ts                       - approval page /review/<token> for weekly plan drafts, and its previews
api/mcp.ts                          - Claude connector (MCP) for the social publisher, one sign-in per client
api/oauth/[action].ts               - OAuth sign-in for that connector (one function: Hobby plan allows 12)
api/linkedin/[action].ts            - "Connect LinkedIn" for a client: LinkedIn sign-in start and callback
api/intake.ts                       - new-client intake page at /intake/<link> (the 12th function: Hobby's limit)
lib/                                 - shared code every webhook calls into
supabase/schema.sql                  - run once in the Supabase SQL editor
supabase/add-tracking-columns.sql    - run once, adds the columns the track button needs
supabase/order-delivered.sql         - run once: "order completed" columns and its pg_cron check
supabase/onboard-client.example.sql  - copy, fill in, run per new client
supabase/harden-existing-db.sql      - one-off: RLS, grants and dedup index for a DB built from the old schema.sql
supabase/social-publisher.sql        - social publisher tables, view and pg_cron jobs
supabase/onboard-social-account.example.sql - copy, fill in, run per client for the social publisher
supabase/social-connector.sql        - tables and functions for the Claude connector's sign-in
supabase/linkedin.sql                - LinkedIn sign-ins, ad accounts and ad change log; adds 'linkedin' to social_accounts
supabase/dm-channels.sql             - Instagram DM / Messenger channels; adds conversations.channel and draft messages
supabase/onboard-dm-channel.example.sql - copy, fill in, run per Instagram account or Facebook Page
supabase/onboarding.sql              - new-client intake answers and onboarding stages
supabase/social-media-nextcloud.sql  - pictures for the publisher from Nextcloud
supabase/social-media-drive.sql      - pictures for the publisher from Google Drive
supabase/alerts.sql                  - alerts to Candiotes Group (lib/alerts.ts)
supabase/plans.sql                   - plans, add-ons and each client's plan (lib/plans.ts)
docs/dm-bot.md                       - Instagram DMs and Messenger: modes, Meta setup, go-live
docs/social-publisher.md             - social publisher: how it works and per-client Meta setup
docs/linkedin.md                     - LinkedIn posting, statistics and ads: LinkedIn app setup and per-client connect
docs/onboarding.md                   - new-client intake page, access by invite, and the agency's onboarding tools
```

## One-time setup

### 1. Supabase

- Open your Supabase project > SQL Editor > New query
- Paste and run `supabase/schema.sql`
- That creates `clients`, `conversations`, `messages`, `orders`
- Then run, in this order: `add-tracking-columns.sql`, `order-delivered.sql`,
  `dm-channels.sql`, `social-publisher.sql`, `social-connector.sql`,
  `social-media-nextcloud.sql`, `social-media-drive.sql`, `linkedin.sql`,
  `onboarding.sql`, `alerts.sql`, `plans.sql`. Each feature's doc in `docs/`
  says what its file needs first (for example Vault secrets for pg_cron).

### 2. Vercel

- Import this repo into Vercel (New Project > pick `Candiotes-Group/commerce-engine`)
- Under Project Settings > Environment Variables, set (see `.env.example`):
  - `ANTHROPIC_API_KEY`
  - `ANTHROPIC_MODEL` (optional, defaults to `claude-sonnet-5-5`)
  - `SUPABASE_URL`
  - `SUPABASE_SERVICE_ROLE_KEY` (the **service role** key, not `anon` — Settings > API in Supabase)
  - `WHATSAPP_VERIFY_TOKEN` (make one up — any random string; every client's
    Meta app will be told to use this same value)
- Deploy. Note the resulting URL, e.g. `https://commerce-engine.vercel.app`

### 3. Onboard a client (e.g. Belora)

1. Copy `supabase/onboard-client.example.sql`, fill in the real values, run
   it in the Supabase SQL editor. **Never commit the filled-in version** —
   it holds real access tokens.
2. In that client's Meta app (WhatsApp > Configuration > Webhook):
   - Callback URL: `https://<your-vercel-url>/api/webhooks/whatsapp`
   - Verify token: the same `WHATSAPP_VERIFY_TOKEN` you set in Vercel
   - Click Verify and save, then subscribe to the `messages` field
3. In Shopify admin (Settings > Notifications > Webhooks, or via the
   Shopify Admin API):
   - `orders/create` → `https://<your-vercel-url>/api/webhooks/shopify-order?client=<slug>`
   - `fulfillments/create` → `https://<your-vercel-url>/api/webhooks/shopify-fulfillment?client=<slug>`
   - Copy that webhook subscription's signing secret into the client's
     `shopify_webhook_secret` column
4. In Meta Business Manager, create and get approval for two message
   templates (names must match what you put in `order_confirmation_template`
   and `shipping_update_template`), category **Utility**:
   - `order_confirmation`: three body variables, in this order —
     `{{1}}` order number, `{{2}}` total, `{{3}}` customer first name
     (falls back to the shipping/billing address name, then "there", for a
     guest checkout with no name on the order).
   - `shipping_update`: three body variables — `{{1}}` tracking number,
     `{{2}}` tracking link, `{{3}}` customer first name (from the
     fulfillment's shipping address, "there" if it has none).
   - A template's variables are matched by *number*, not by where they sit
     in the body text — if you reorder the wording (e.g. put `{{3}}` before
     `{{1}}`), the webhook code still needs to send its parameters array in
     `{{1}}, {{2}}, {{3}}` order, so tell me if you change the variable
     count or meaning on either template rather than just the wording
     around them.
5. Give each template a **URL button** ("Track my order" or similar), type
   **Dynamic**, base URL `https://<your-vercel-url>/api/track/<slug>/` with
   the variable as the suffix. WhatsApp template buttons only support a
   variable *suffix* on a fixed base — not Shopify's own order-status or
   courier tracking links, which vary in their whole path — so the button
   always points at `/api/track/<slug>/<shopify-order-id>`, which looks up
   and 302-redirects to whichever real link applies right now (the courier
   tracking URL once shipped, otherwise the Shopify order-status page).
   Changing a template's buttons after submission means resubmitting for
   Meta review, so get this right before you submit.

### 4. Handing a conversation to a human

The bot checks `conversations.status` before replying. To take a thread
over by hand (e.g. from inside Ledgerly, or any other inbox watching the
same number), update that one row:

```sql
update conversations set status = 'human'
where client_id = (select id from clients where slug = 'belora')
  and customer_phone = '+27821234567';
```

Set it back to `'bot'` to hand it back.

## Alerts

When something needs a person (a customer got no reply or was told "a
member of our team will follow up", an order message failed, a post may or
may not have gone live, a daily connection check failed, a webhook
signature didn't match, a new client sent their intake page),
`lib/alerts.ts` records it in the `alerts` table and sends it to Nextcloud
Talk and/or email, whichever is set up in Vercel (see `.env.example`). The
same problem is sent at most once every 6 hours. Run `supabase/alerts.sql`
once. Alerts never carry customer message text or whole phone numbers.

## Plans

Each client is on Essentials, Growth or Scale (prices and contents as on
the website and in the pricing and quote builder), plus add-ons, in the
`client_plans` table (`supabase/plans.sql`). The app enforces it: the
WhatsApp, Instagram and Messenger assistant and the WhatsApp order messages
need Growth or Scale; the connector's posting tools need content; the
LinkedIn ad tools need ads. A client with no plan gets none of those, so
give every new client a plan (the agency's `onboarding_add_client` and
`onboarding_update` tools take one). Candiotes Group and Belora are on the
`internal` plan, which has everything. The agents' side of the same plans
is `agency-engine/core/plans.md`.

## Social publisher

The same deployment also posts to clients' Instagram and Facebook Pages,
deletes posts, and checks the connection daily. See
[docs/social-publisher.md](docs/social-publisher.md). Each client's Claude
seat uses it through a custom connector with its own sign-in: see
[docs/social-connector.md](docs/social-connector.md).

## New-client onboarding

New clients fill in a private intake page before their onboarding
interview, and Candiotes Group tracks where each one stands from its own
Claude seat. See [docs/onboarding.md](docs/onboarding.md).

## Local development

```
npm install
vercel dev
```

Needs a `.env.local` with the same variables as `.env.example`. Meta and
Shopify can't reach `localhost` directly — use `vercel dev` with a tunnel,
or just test against a deployed preview URL.

<!-- trigger initial Vercel deployment -->
