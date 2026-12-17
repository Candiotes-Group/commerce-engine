-- Instagram DMs and Facebook Messenger for the same bot that answers WhatsApp.
-- Run once in the Supabase SQL editor, BEFORE deploying the code that uses it
-- (the WhatsApp webhook starts filtering conversations by channel).
--
-- Safe by default: a new channel row starts in mode 'off', which only logs
-- incoming messages. Nothing is sent to a customer until a person moves the
-- row to 'test' (replies only to listed test accounts) or 'live'. 'live'
-- refuses to save without an approved prompt and an approval reference.

-- 1. Conversations get a channel. Existing rows are all WhatsApp.
alter table conversations
  add column if not exists channel text not null default 'whatsapp';

do $$ begin
  alter table conversations
    add constraint conversations_channel_check check (channel in ('whatsapp', 'messenger', 'instagram'));
exception when duplicate_object then null; end $$;

-- One thread per customer per client per channel. customer_phone holds the
-- WhatsApp number for WhatsApp, and Meta's page-scoped id (PSID / IGSID) for
-- Messenger and Instagram.
alter table conversations drop constraint if exists conversations_client_id_customer_phone_key;
create unique index if not exists uniq_conversations_client_channel_customer
  on conversations (client_id, channel, customer_phone);

-- 2. Messages can be drafts: a reply the bot would have sent, stored for a
-- person to review, never sent. Drafts are left out of the bot's memory.
alter table messages drop constraint if exists messages_role_check;
alter table messages
  add constraint messages_role_check check (role in ('customer', 'bot', 'human', 'draft'));

-- 3. One row per Instagram account or Facebook Page the bot listens to.
create table if not exists dm_channels (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  channel text not null check (channel in ('messenger', 'instagram')),
  account_id text not null,               -- Facebook Page id (messenger) or Instagram professional account id (instagram)
  page_id text not null,                  -- the Facebook Page replies are sent through (for Instagram: the Page linked to it)
  meta_app_id text,                       -- the Meta app subscribed to this Page; its own echoes are ignored
  meta_app_secret text,                   -- that app's App Secret, verifies webhook signatures. Null = use clients.meta_app_secret.
                                          -- Set in the dashboard, never in git.
  mode text not null default 'off' check (mode in ('off', 'draft', 'test', 'live')),
  test_sender_ids text[] not null default '{}', -- PSIDs / IGSIDs that get real replies in 'test' mode
  system_prompt text,                     -- the approved bot prompt for this channel. No prompt = never replies.
  approval_ref text,                      -- e.g. 'Approvals Log 025' - who approved go-live and the prompt
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (channel, account_id),
  check (mode not in ('test', 'live') or system_prompt is not null),
  check (mode <> 'live' or approval_ref is not null)
);

alter table dm_channels enable row level security;
grant all on dm_channels to service_role;

-- A readable view without secrets, for agents and dashboards.
create or replace view dm_status with (security_invoker = true) as
select c.slug as client_slug, d.channel, d.account_id, d.mode, d.approval_ref,
       cardinality(d.test_sender_ids) as test_accounts,
       d.system_prompt is not null as has_prompt,
       (select count(*) from conversations v where v.client_id = d.client_id and v.channel = d.channel) as conversations,
       (select count(*) from conversations v where v.client_id = d.client_id and v.channel = d.channel and v.status = 'human') as with_human,
       (select max(v.last_message_at) from conversations v where v.client_id = d.client_id and v.channel = d.channel) as last_message_at
from dm_channels d join clients c on c.id = d.client_id;

-- 4. Optional Page token per channel (added after launch). Used for replies
-- instead of deriving one from the System User token, for when Meta leaves
-- pages_messaging out of the System User token. Set in the dashboard, never in git.
alter table dm_channels add column if not exists page_access_token text;
