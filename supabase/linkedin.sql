-- LinkedIn for the social publisher and the Claude connector: company Page
-- (or member) posting through the same social_posts queue, plus LinkedIn ads.
-- Run once in the Supabase SQL editor, after social-publisher.sql and
-- social-connector.sql.

-- 1. LinkedIn accounts live in social_accounts next to Instagram and
--    Facebook. Their token is not on the row: it belongs to the LinkedIn
--    member who connected, kept (encrypted) in linkedin_connections.
alter table social_accounts drop constraint if exists social_accounts_platform_check;
alter table social_accounts add constraint social_accounts_platform_check
  check (platform in ('instagram', 'facebook', 'linkedin'));
alter table social_accounts alter column access_token drop not null;
alter table social_accounts add column if not exists linkedin_connection_id uuid;
alter table social_accounts drop constraint if exists social_accounts_token_check;
alter table social_accounts add constraint social_accounts_token_check
  check (access_token is not null or (platform = 'linkedin' and linkedin_connection_id is not null));

-- 2. One row per LinkedIn member (per LinkedIn app) a business has connected.
--    app: 'main' (sign-in, member posting, ads) or 'pages' (Community
--    Management API, which LinkedIn requires on an app of its own). Tokens are
--    AES-256-GCM encrypted by the app (LINKEDIN_TOKEN_KEY in Vercel), so this
--    table alone is no use to anyone who reads it.
create table if not exists linkedin_connections (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,
  app text not null default 'main' check (app in ('main', 'pages')),
  member_sub text not null,                         -- LinkedIn member id
  member_name text,
  access_token_enc text not null,
  refresh_token_enc text,                           -- only apps LinkedIn grants refresh tokens to get one
  expires_at timestamptz not null,
  refresh_expires_at timestamptz,
  scopes text[] not null default '{}',
  active boolean not null default true,
  last_check_at timestamptz,
  last_check_ok boolean,
  last_check_error text,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (client_slug, member_sub, app)
);
alter table social_accounts drop constraint if exists social_accounts_linkedin_connection_fk;
alter table social_accounts add constraint social_accounts_linkedin_connection_fk
  foreign key (linkedin_connection_id) references linkedin_connections(id) on delete set null;

-- 3. One-time links that start "Connect LinkedIn" for one business. Only the
--    hash is kept; the link dies after 15 minutes or one use.
create table if not exists linkedin_link_requests (
  state_hash text primary key,
  client_slug text not null,
  app text not null default 'main' check (app in ('main', 'pages')),
  expires_at timestamptz not null,
  used_at timestamptz
);

-- 4. Ad accounts a business may work on. Found when the member connects,
--    switched on one by one (active) by the business. daily_budget_cap stops
--    the app setting a daily budget above it (in the account's currency).
create table if not exists linkedin_ad_accounts (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,
  linkedin_connection_id uuid not null references linkedin_connections(id) on delete cascade,
  ad_account_id text not null,                      -- numeric id of urn:li:sponsoredAccount:<id>
  name text,
  currency text,
  role text,                                        -- the member's role on the account
  active boolean not null default false,
  daily_budget_cap numeric,
  created_at timestamptz not null default now(),
  unique (client_slug, ad_account_id)
);

-- 5. Every ad change the app makes, with the approval it was made under.
create table if not exists linkedin_ad_changes (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,
  ad_account_id text not null,
  action text not null,
  target text,
  request jsonb,
  result jsonb,
  ok boolean,
  approval_ref text not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_linkedin_ad_changes on linkedin_ad_changes (client_slug, created_at desc);

alter table linkedin_connections enable row level security;
alter table linkedin_link_requests enable row level security;
alter table linkedin_ad_accounts enable row level security;
alter table linkedin_ad_changes enable row level security;
grant all on linkedin_connections, linkedin_link_requests, linkedin_ad_accounts, linkedin_ad_changes to service_role;

-- Housekeeping: drop old connect links daily.
select cron.schedule('linkedin-cleanup', '40 3 * * *', $$
  delete from linkedin_link_requests where expires_at < now() - interval '1 day';
$$);
