-- "Connect your Facebook Page" through the shared agency Meta app.
-- Run once, after social-publisher.sql, linkedin.sql and dm-channels.sql.
-- Safe to run again.

-- One-time links (15 minutes) a business opens to sign in with Facebook.
create table if not exists meta_link_requests (
  state_hash text primary key,                -- sha256 of the state in the link; the state itself is never stored
  client_slug text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- Who connected which business. No user token is kept: only the Page tokens
-- (on social_accounts) that Meta derives from the sign-in.
create table if not exists meta_connections (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,
  fb_user_id text not null,                   -- app-scoped Facebook user id of the person who signed in
  fb_user_name text,
  scopes text[] not null default '{}',        -- permissions the person granted
  active boolean not null default true,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (client_slug, fb_user_id)
);

-- social_accounts: a row can now hold a Page token (from the connect flow)
-- instead of a System User token. Page tokens work for the Page and for the
-- Instagram account linked to it.
alter table social_accounts add column if not exists token_kind text not null default 'system_user';
alter table social_accounts drop constraint if exists social_accounts_token_kind_check;
alter table social_accounts add constraint social_accounts_token_kind_check
  check (token_kind in ('system_user', 'page'));
alter table social_accounts add column if not exists meta_connection_id uuid;
alter table social_accounts drop constraint if exists social_accounts_meta_connection_fk;
alter table social_accounts add constraint social_accounts_meta_connection_fk
  foreign key (meta_connection_id) references meta_connections(id) on delete set null;
-- A connected row whose person removed the app keeps its history but loses its token.
alter table social_accounts drop constraint if exists social_accounts_token_check;
alter table social_accounts add constraint social_accounts_token_check
  check (access_token is not null
         or (platform = 'linkedin' and linkedin_connection_id is not null)
         or (token_kind = 'page' and active = false));

-- Data deletion requests from Meta (the app's Data Deletion Request callback).
create table if not exists meta_data_deletions (
  confirmation_code text primary key,
  fb_user_id text not null,
  requested_at timestamptz not null default now(),
  completed_at timestamptz,
  summary text
);

alter table meta_link_requests enable row level security;
alter table meta_connections enable row level security;
alter table meta_data_deletions enable row level security;
-- No policies: only the service role (the server) reads or writes these.
