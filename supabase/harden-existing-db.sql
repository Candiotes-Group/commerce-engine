-- One-off migration for a database that was created from the OLD schema.sql
-- (RLS off, no explicit service_role grants, no duplicate-message guard).
-- Fresh installs get all of this from schema.sql. Safe to re-run.

-- 1. Duplicate-delivery guard. If this fails with "could not create unique
--    index", there are already duplicate Meta message ids; find them with:
--    select meta_message_id, count(*) from messages
--    where meta_message_id is not null group by 1 having count(*) > 1;
create unique index if not exists uniq_messages_meta_message_id
  on messages (meta_message_id) where meta_message_id is not null;

-- 2. RLS on for every table that exists (core + Ops Hub), no policies.
do $$
declare t text;
begin
  foreach t in array array['clients','conversations','messages','orders',
                           'integrations','metrics_daily','sync_runs']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
    end if;
  end loop;
end $$;

-- 3. Service-role access.
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
