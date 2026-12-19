-- Alerts: every time something goes wrong that a person at Candiotes Group
-- should know about (a customer got no reply, a post needs checking, a
-- connection check failed, an intake was sent in), lib/alerts.ts writes a
-- row here and sends it on (Nextcloud Talk and/or email, whichever is set
-- up in the Vercel environment variables).
--
-- The same problem is sent at most once per 6 hours (dedupe_key); repeats
-- only add to `repeats`. Rows hold no customer message text and no full
-- phone numbers. Run once in the Supabase SQL editor.

create table if not exists alerts (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  client_slug  text,
  kind         text not null,
  severity     text not null default 'urgent' check (severity in ('urgent', 'info')),
  title        text not null,
  detail       text,
  dedupe_key   text not null,
  repeats      integer not null default 0,
  sent_at      timestamptz,
  sent_via     text[] not null default '{}',
  send_error   text,
  resolved_at  timestamptz
);

create index if not exists alerts_dedupe_recent on alerts (dedupe_key, created_at desc);
create index if not exists alerts_open on alerts (created_at desc) where resolved_at is null;

alter table alerts enable row level security;
revoke all on alerts from anon, authenticated;

-- Alerts older than 90 days are removed (they hold no customer data, but
-- there is no reason to keep them).
select cron.schedule('alerts-cleanup', '50 3 * * *', $$
  delete from alerts where created_at < now() - interval '90 days';
$$);
