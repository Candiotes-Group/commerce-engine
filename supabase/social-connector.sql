-- Claude connector for the social publisher: per-client sign-in (OAuth 2.1)
-- so each client's Claude seat only ever sees that client's accounts.
-- Run once in the Supabase SQL editor, after social-publisher.sql.

create table if not exists connector_clients (
  client_slug text primary key,                 -- matches social_accounts.client_slug
  display_name text not null,
  access_code_hash text,                        -- sha256 hex of the access code; the code itself is never stored
  active boolean not null default true,         -- false locks out every seat for this client at once
  created_at timestamptz not null default now()
);

create table if not exists connector_oauth_clients (   -- one row per Claude registration (DCR)
  client_id text primary key,
  client_name text,
  redirect_uris text[] not null,
  created_at timestamptz not null default now()
);

create table if not exists connector_auth_codes (
  code_hash text primary key,
  client_id text not null references connector_oauth_clients(client_id) on delete cascade,
  client_slug text not null references connector_clients(client_slug) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  expires_at timestamptz not null
);

create table if not exists connector_tokens (
  token_hash text primary key,
  kind text not null check (kind in ('access', 'refresh')),
  client_id text not null references connector_oauth_clients(client_id) on delete cascade,
  client_slug text not null references connector_clients(client_slug) on delete cascade,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_connector_tokens_slug on connector_tokens (client_slug);

alter table connector_clients enable row level security;
alter table connector_oauth_clients enable row level security;
alter table connector_auth_codes enable row level security;
alter table connector_tokens enable row level security;
grant all on connector_clients, connector_oauth_clients, connector_auth_codes, connector_tokens to service_role;

-- Create or replace a client's access code. Run it yourself in the SQL
-- editor and copy the code it returns: it is shown once and only its hash
-- is kept. Giving a new code does not sign out seats already connected;
-- use connector_sign_out_all for that.
--   select connector_new_code('belora', 'Belora');
create or replace function connector_new_code(p_slug text, p_name text default null) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_code text := encode(gen_random_bytes(24), 'base64');
begin
  v_code := translate(v_code, '+/=', 'xyz');
  insert into connector_clients (client_slug, display_name, access_code_hash)
  values (lower(p_slug), coalesce(p_name, p_slug), encode(digest(v_code, 'sha256'), 'hex'))
  on conflict (client_slug) do update set access_code_hash = excluded.access_code_hash,
    display_name = coalesce(p_name, connector_clients.display_name);
  return v_code;
end $$;

-- Sign every Claude seat out of one client (they must sign in again).
--   select connector_sign_out_all('belora');
create or replace function connector_sign_out_all(p_slug text) returns int
language sql security definer set search_path = public as $$
  with r as (update connector_tokens set revoked_at = now() where client_slug = lower(p_slug) and revoked_at is null returning 1)
  select count(*)::int from r;
$$;

revoke all on function connector_new_code(text, text) from public, anon, authenticated;
revoke all on function connector_sign_out_all(text) from public, anon, authenticated;

-- Housekeeping: drop expired codes and long-dead tokens daily.
select cron.schedule('connector-cleanup', '30 3 * * *', $$
  delete from connector_auth_codes where expires_at < now();
  delete from connector_tokens where expires_at < now() - interval '7 days';
$$);
