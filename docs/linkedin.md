# LinkedIn: posting, statistics and ads

LinkedIn is a third platform in the social publisher and a set of
`linkedin_*` tools in the Claude connector (`/api/mcp`). Any client's Claude
seat that already uses the connector gets them; each client connects its own
LinkedIn and only ever sees its own Pages and ad accounts.

## What it does

| Area | How |
| --- | --- |
| Post to a company Page or a personal profile | `schedule_post` with platform `linkedin` (text, link, image, or 2-20 images). Same queue, approval reference, dedupe, cancel and needs_check rules as Instagram and Facebook. |
| Delete a live post | `delete_live_post` with platform `linkedin` |
| Read | `list_recent_media` (Page posts, synced by the daily check), `linkedin_page_stats` (followers, impressions, clicks, engagement; lifetime or daily), `linkedin_post_stats`, `linkedin_list_comments` |
| Ads: read | `linkedin_list_ad_accounts`, `linkedin_list_campaign_groups`, `linkedin_list_campaigns`, `linkedin_list_ads`, `linkedin_ad_report`, `linkedin_ad_change_log` |
| Ads: write | `linkedin_create_campaign_group`, `linkedin_create_campaign`, `linkedin_create_ad_post`, `linkedin_create_ad`, `linkedin_set_ad_status`, `linkedin_update_campaign_budget` |
| Connection | `linkedin_connect`, `linkedin_status`, `linkedin_choose_accounts`, `linkedin_disconnect` |

### Safety rules in the code

- Pages and ad accounts found at sign-in start **switched off**. A client
  switches on only its own (`linkedin_choose_accounts`, needs an approval
  reference). A Page or ad account already used by another client here is
  not added at all.
- Every new campaign group, campaign and ad is created as **DRAFT**. Nothing
  spends until `linkedin_set_ad_status` makes it ACTIVE.
- Every ad write needs `approval_ref` and is logged, success or failure, in
  `linkedin_ad_changes`.
- Optional per-ad-account `daily_budget_cap`: a higher daily budget is
  refused. Set it in SQL only:
  `update linkedin_ad_accounts set daily_budget_cap = 100 where client_slug = '<slug>' and ad_account_id = '<id>';`
- LinkedIn tokens are AES-256-GCM encrypted with `LINKEDIN_TOKEN_KEY`; the
  database never holds them in plain text.

## One-time setup (agency)

### 1. LinkedIn apps

LinkedIn only grants the Community Management API (company Pages) to an app
that has no other product, so there are two apps, both owned by the agency's
LinkedIn Page.

1. Have a LinkedIn company Page for the agency, with a verified domain, and
   be an admin of it.
2. At <https://www.linkedin.com/developers/apps> create **app 1 (main)**:
   name, the agency Page, privacy policy URL, logo. Verify it with the Page
   (a Page admin approves the verification link).
   - Products: **Sign In with LinkedIn using OpenID Connect** and **Share on
     LinkedIn** (both instant), and **Advertising API** (request form;
     Development tier first).
   - Auth tab: add the redirect URL
     `https://<vercel-url>/api/linkedin/callback`.
3. Create **app 2 (pages)** the same way, with only the **Community
   Management API** product (Development tier request: verified business
   email, organisation, website and Page). Same redirect URL.
4. Put the Client ID and Client Secret of each in Vercel (Production) as
   `LINKEDIN_CLIENT_ID` / `LINKEDIN_CLIENT_SECRET` and
   `LINKEDIN_PAGES_CLIENT_ID` / `LINKEDIN_PAGES_CLIENT_SECRET`. Never in git
   or chat.
5. Add `LINKEDIN_TOKEN_KEY` (`openssl rand -base64 32`) in Vercel.
6. While a product is still in review, LinkedIn rejects a sign-in that asks
   for its scopes. Until then set `LINKEDIN_SCOPES` /
   `LINKEDIN_PAGES_SCOPES` to the granted scopes only, e.g.
   `LINKEDIN_SCOPES=openid profile w_member_social`. Clear them once approved.
   If app 2 does not exist yet, leave `LINKEDIN_PAGES_*` empty and app 1 is
   used for everything it has.

### 2. Database

Run `supabase/linkedin.sql` in the Supabase SQL editor (after
`social-publisher.sql` and `social-connector.sql`).

### 3. LinkedIn's access levels

| Product | Development tier | To serve many clients |
| --- | --- | --- |
| Community Management API | Pages the signing-in member admins; LinkedIn reviews the use case first | Standard tier: screen recording of sign-in, posting and comment handling; LinkedIn may ask for test logins |
| Advertising API | Read ad accounts the member can access, edit up to 5 | Standard tier: demo video of creating and managing campaigns |

Approval is at LinkedIn's discretion. A rejected Community Management
request cannot be re-submitted on the same app: make a new app 2.

Member access tokens last 60 days. Apps LinkedIn grants refresh tokens to are
refreshed automatically; otherwise the daily check flags a sign-in a week
before it ends and the client runs `linkedin_connect` again.

## Connect a client

1. In the client's Claude seat (connector already added), ask Claude to run
   `linkedin_connect`. It returns one link per app, valid 15 minutes.
2. A person who is an admin of the client's LinkedIn Page and/or ad accounts
   opens each link and signs in. The page shows what was found.
3. Back in Claude: `linkedin_choose_accounts` to switch on the client's own
   Page(s) and ad account(s), with the approval reference.
4. `refresh_status` runs the check now and syncs recent Page posts.

## Not built yet

- Video and document (PDF carousel) posts, and replying to comments.
- Lead Gen form download, conversion tracking (Conversions API) and
  audiences.
