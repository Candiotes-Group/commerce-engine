-- Social publisher: Instagram and Facebook Page posting, deleting and a daily
-- connection check, for any client. Run once in the Supabase SQL editor.
--
-- Independent of the WhatsApp tables on purpose: a client can use the
-- publisher without a WhatsApp number, so rows key off client_slug, not
-- clients.id.

create table if not exists social_accounts (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,                        -- the client's short name, e.g. 'acme'
  platform text not null check (platform in ('instagram', 'facebook')),
  account_id text not null,                         -- IG professional account id, or Facebook Page id
  label text,
  access_token text not null,                       -- System User token (never-expiring). Set in the dashboard, never in git.
  active boolean not null default true,
  last_check_at timestamptz,
  last_check_ok boolean,
  last_check_error text,
  last_check_name text,                             -- @username or Page name Meta returned
  quota_used int,
  quota_total int,
  created_at timestamptz not null default now(),
  unique (platform, account_id)
);

create table if not exists social_posts (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references social_accounts(id) on delete cascade,
  kind text not null check (kind in ('image', 'carousel', 'story', 'reel', 'text', 'existing')),
  caption text,
  media_urls text[],                                -- public HTTPS URLs; JPEG for Instagram images
  video_url text,
  link text,
  scheduled_at timestamptz not null default now(),
  status text not null default 'scheduled' check (status in (
    'scheduled', 'processing', 'publishing', 'posted', 'failed', 'needs_check',
    'cancelled', 'delete_requested', 'deleting', 'deleted', 'delete_failed')),
  container_id text,                                -- Instagram container while processing
  external_id text,                                 -- live post id (IG media id / FB post id)
  permalink text,
  attempts int not null default 0,
  last_error text,
  approval_ref text,                                -- e.g. 'Approvals Log 013' - who said yes
  dedupe_key text,                                  -- e.g. 'week-2026-12-14/day-02/instagram'; stops double-queueing
  posted_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'scheduled' or kind <> 'existing')
);

create unique index if not exists uniq_social_posts_dedupe on social_posts (dedupe_key) where dedupe_key is not null;
create index if not exists idx_social_posts_due on social_posts (status, scheduled_at);

-- Latest posts per account, refreshed by the daily check. Lets an agent find
-- the id of a post to delete (including ones we didn't create).
create table if not exists social_recent_media (
  account_id uuid not null references social_accounts(id) on delete cascade,
  external_id text not null,
  kind text,
  caption text,
  permalink text,
  published_at timestamptz,
  synced_at timestamptz not null default now(),
  primary key (account_id, external_id)
);

-- Same lockdown as the WhatsApp tables: RLS on, no policies, service role only.
alter table social_accounts enable row level security;
alter table social_posts enable row level security;
alter table social_recent_media enable row level security;
grant all on social_accounts, social_posts, social_recent_media to service_role;

-- A readable status view without tokens, for agents and dashboards.
create or replace view social_status with (security_invoker = true) as
select a.client_slug, a.platform, a.label, a.last_check_name, a.last_check_at, a.last_check_ok, a.last_check_error,
       (select count(*) from social_posts p where p.account_id = a.id and p.status = 'scheduled') as scheduled,
       (select count(*) from social_posts p where p.account_id = a.id and p.status in ('failed', 'needs_check', 'delete_failed')) as needs_attention
from social_accounts a where a.active;

-- ---------------------------------------------------------------------------
-- Scheduling. Instagram's API has no "post later", so pg_cron calls the
-- Vercel endpoint every 5 minutes, but only when something is due.
--
-- Before running this part, store two secrets in Vault (Dashboard > Project
-- Settings > Vault, or the SQL below with real values, NOT committed):
--   select vault.create_secret('https://<vercel-url>', 'social_base_url');
--   select vault.create_secret('<same value as SOCIAL_CRON_SECRET in Vercel>', 'social_cron_secret');
-- If Vercel Deployment Protection (Vercel Authentication) covers production,
-- also create a Protection Bypass for Automation secret in Vercel and store it:
--   select vault.create_secret('<bypass secret>', 'vercel_bypass_secret');
-- ---------------------------------------------------------------------------
create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function social_call(path text) returns bigint
language sql security definer set search_path = public, extensions, vault as $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'social_base_url') || path,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'social_cron_secret'),
      'x-vercel-protection-bypass', coalesce((select decrypted_secret from vault.decrypted_secrets where name = 'vercel_bypass_secret'), '')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000);
$$;
revoke all on function social_call(text) from public, anon, authenticated;

select cron.schedule('social-run', '*/5 * * * *', $$
  select social_call('/api/social/run')
  where exists (
    select 1 from social_posts
    where (status = 'scheduled' and scheduled_at <= now() + interval '1 minute')
       or status in ('processing', 'delete_requested', 'publishing', 'deleting'));
$$);

-- 04:00 UTC = 06:00 SAST, before the day's first post.
select cron.schedule('social-health', '0 4 * * *', $$ select social_call('/api/social/health'); $$);
