-- New-client onboarding: the intake page a client fills in before the
-- interview, and where each client stands. See docs/onboarding.md.
-- Run once in the Supabase SQL editor. Safe to re-run.
--
-- Holds a prospective client's business details and answers (personal
-- information under POPIA). RLS is on with no policies, so only the
-- service role (this app's server code) can read or write it; the intake
-- page reaches a client's own row only through its unguessable link.
-- No passwords or API keys belong here: access is given by invite.

create table if not exists onboarding_clients (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'),  -- same short name as connector_clients / social_accounts
  business_name text not null,
  owner_name text,
  track text not null default 'remote' check (track in ('remote', 'in_person')),
  stage text not null default 'invited' check (stage in (
    'invited', 'intake_started', 'intake_submitted', 'interview_done',
    'pack_sent', 'pack_approved', 'setup_done', 'test_week', 'live', 'paused')),
  modules text[] not null default '{}',
  agency_notes text,                         -- Candiotes Group's own notes; never shown on the intake page
  intake_token_hash text unique,             -- sha256 hex of the link's token; the token itself is never stored
  intake_expires_at timestamptz,
  answers jsonb not null default '{}'::jsonb,    -- { field_key: "text" }
  access jsonb not null default '{}'::jsonb,     -- { step_key: { client_done_at, verified_at } }
  intake_started_at timestamptz,
  intake_submitted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists onboarding_events (
  id bigserial primary key,
  client_id uuid not null references onboarding_clients(id) on delete cascade,
  at timestamptz not null default now(),
  who text not null check (who in ('client', 'agency')),
  kind text not null,
  detail text
);
create index if not exists idx_onboarding_events_client on onboarding_events (client_id, at desc);

alter table onboarding_clients enable row level security;
alter table onboarding_events enable row level security;
revoke all on onboarding_clients, onboarding_events from anon, authenticated;
grant all on onboarding_clients, onboarding_events to service_role;
grant usage, select on sequence onboarding_events_id_seq to service_role;
