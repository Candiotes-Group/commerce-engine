# New-client onboarding: intake page and status

Before the onboarding interview, the business owner fills in a private
intake page: their business, goals, brand, offers, audience, rules,
competitors, channels, stock and how they want to approve work. The same
page lists the access Candiotes Group needs, each given **by invite**, and
the owner ticks off what they've done. Candiotes Group then sees where every
client stands from its own Claude seat, through the commerce-engine
connector.

The agency-engine onboarding skill reads these answers first, so the
interview only covers what the page didn't, and builds the client's setup
kit from them.

## What's in this repo

```
supabase/onboarding.sql            - run once: onboarding_clients and onboarding_events tables
api/intake.ts                      - the intake page, served at /intake/<link>
lib/onboarding/questions.ts        - the questions and the access steps
lib/onboarding/store.ts            - database reads and writes, stages, intake links
lib/onboarding/page.ts             - the page's HTML (server-rendered, no scripts)
lib/connector/onboarding-tools.ts  - agency-only connector tools (below)
```

`api/intake.ts` is the deployment's 12th serverless function. The Hobby
plan allows 12, so a further function needs Vercel Pro or another merged
route.

## Setup (once)

1. In the Supabase SQL editor, run `supabase/onboarding.sql`. It creates
   two tables with row level security on and no policies, so only the
   service role key (this deployment) can read or write them.
2. Optional Vercel environment variables:
   - `AGENCY_SLUGS`: which connector businesses get the onboarding tools.
     Default `candiotes-group`. Client seats never see them.
   - `AGENCY_ACCESS_EMAIL`: the email clients invite. Default
     `hello@candiotesgroup.com`.
   - `AGENCY_META_BUSINESS_ID`: the Candiotes Group Meta business portfolio
     ID, digits only. Until it's set, the page tells owners that the Meta
     step comes later, and never asks them for anything else instead.
3. Deploy. The intake page is `https://<deployment>/intake/<link>`.

## How a client goes through it

1. In the Candiotes Group seat, Claude calls `onboarding_add_client` with
   the client's short name (the same one their connector sign-in will use)
   and business name. It returns the intake link once. Andrew sends it to
   the business owner only, himself.
2. The owner opens the link, fills in what they can, saves and comes back,
   and presses **Send to Candiotes Group** when done. Answers can still be
   changed after sending, until onboarding moves past the intake.
3. Candiotes Group checks the access really arrived, then marks each step
   verified with `onboarding_update`, and moves the client through the
   stages: invited, intake_started, intake_submitted, access_checked,
   interview_booked, interview_done, setup_built, client_pack_approved,
   live, paused.
4. At handover or if the client leaves, `onboarding_delete_client` removes
   their answers and history.

## How access is granted

No passwords, ever. The page asks the owner to invite Candiotes Group:

- **Meta** (Facebook, Instagram, WhatsApp, ads): add Candiotes Group as a
  partner in their Business Settings, using the portfolio ID shown.
- **Shopify**: accept the collaborator request Candiotes Group sends.
- **WooCommerce**: add the agency email as a Shop Manager user.
- **Google** (Business Profile, Analytics): invite the agency email as
  Manager or Viewer.
- **Brand folder**: share a folder of logos, photos and brand files with the
  agency email.

The server refuses to save an answer that looks like a password, PIN,
login code or API key: the page shows a warning and clears that field.

## Privacy and security

- The intake answers are personal information (POPIA). They live only in
  Supabase, behind RLS, read and written by this deployment's service role.
- A link is 32 random bytes. Only its SHA-256 hash is stored. It expires
  after 30 days and can be replaced (`onboarding_new_intake_link`) or
  closed (`onboarding_update` with `close_link`).
- The page sends no-store, no-referrer, noindex, frame-deny and a strict
  Content-Security-Policy, refuses cross-site form posts, and slows down
  wrong links.
- The onboarding tools exist only for agency businesses (`AGENCY_SLUGS`).

## Connector tools (agency seat only)

| Tool | Does |
| --- | --- |
| `onboarding_status` | Every client's stage and next step, or one client's answers, access and history |
| `onboarding_add_client` | Adds a client and returns their intake link once |
| `onboarding_new_intake_link` | Replaces a lost or expired link; the old one stops working |
| `onboarding_update` | Stage, modules, notes, verified access, close the link |
| `onboarding_delete_client` | Deletes a client's answers and history (asks for the short name again) |
