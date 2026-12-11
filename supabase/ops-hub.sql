-- Ops Hub: reporting layer on top of the existing multi-tenant `clients` table.
-- Run once in the Supabase SQL editor, after schema.sql.
--
-- Clients never log in to anything. Data is pulled in through Windsor.ai
-- (one Windsor account, many client ad accounts) and read by operators/agents
-- through the MCP endpoint at /api/mcp.

create table if not exists integrations (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,

  -- Windsor connector id, e.g. 'facebook', 'google_ads', 'tiktok', 'googleanalytics4'
  platform text not null,
  -- The platform's own account id, exactly as Windsor reports it in `account_id`.
  -- This is what keeps one client's data apart from another's inside Windsor.
  account_id text not null,
  label text,
  active boolean not null default true,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (client_id, platform, account_id)
);

create table if not exists metrics_daily (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  platform text not null,
  account_id text not null,
  campaign_id text not null default '',
  campaign_name text,
  date date not null,
  spend numeric,
  impressions bigint,
  clicks bigint,
  conversions numeric,
  revenue numeric,
  raw jsonb,
  updated_at timestamptz not null default now(),
  unique (client_id, platform, account_id, campaign_id, date)
);

create table if not exists sync_runs (
  id uuid primary key default gen_random_uuid(),
  integration_id uuid not null references integrations(id) on delete cascade,
  status text not null check (status in ('ok', 'error')),
  rows_written integer not null default 0,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists idx_metrics_client_date on metrics_daily (client_id, date);
create index if not exists idx_sync_runs_integration on sync_runs (integration_id, started_at desc);

-- RLS ON with no policies, same as schema.sql: the anon and authenticated roles
-- can read nothing; only the server-side service role gets in.
alter table integrations enable row level security;
alter table metrics_daily enable row level security;
alter table sync_runs enable row level security;

grant all on integrations, metrics_daily, sync_runs to service_role;
