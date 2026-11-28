-- Candiotes Group Commerce Engine — database schema
-- Multi-tenant from day one: every table keys off clients.id, so Belora and
-- every future client share one deployment without their data ever mixing.
--
-- Run this once in the Supabase SQL editor (Dashboard > SQL Editor > New query).

create extension if not exists pgcrypto; -- for gen_random_uuid()

create table if not exists clients (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  active boolean not null default true,

  -- WhatsApp / Meta. One row here = one business's WhatsApp number.
  whatsapp_phone_number_id text not null unique,
  whatsapp_waba_id text,
  whatsapp_access_token text not null,   -- permanent System User token
  meta_app_secret text not null,         -- verifies this client's webhook signature

  -- Shopify (optional — a client without Shopify just leaves these null)
  shopify_domain text,
  shopify_access_token text,
  shopify_webhook_secret text,           -- signing secret for THIS client's webhook subscriptions

  -- Message templates, pre-approved in Meta Business Manager for this client's WABA
  order_confirmation_template text,
  shipping_update_template text,

  -- Bot behaviour: brand voice, product knowledge, rules — the system prompt
  -- Claude is given for every message on this client's number.
  system_prompt text not null default 'You are a helpful, friendly assistant for an online store.',

  created_at timestamptz not null default now()
);

create table if not exists conversations (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  customer_phone text not null,          -- normalised, digits + leading + only
  status text not null default 'bot' check (status in ('bot', 'human', 'closed')),
  last_message_at timestamptz,
  created_at timestamptz not null default now(),
  unique (client_id, customer_phone)     -- one thread per customer per client
);

create table if not exists messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  role text not null check (role in ('customer', 'bot', 'human')),
  content text not null,
  meta_message_id text,                  -- Meta's own message id, for dedup/debugging
  created_at timestamptz not null default now()
);

create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  shopify_order_id text not null,
  customer_phone text,
  status text not null default 'confirmed' check (status in ('confirmed', 'shipped', 'delivered', 'cancelled')),
  tracking_number text,
  created_at timestamptz not null default now(),
  unique (client_id, shopify_order_id)
);

create index if not exists idx_messages_conversation on messages (conversation_id, created_at);
create index if not exists idx_conversations_client_phone on conversations (client_id, customer_phone);
create index if not exists idx_orders_client_shopify_id on orders (client_id, shopify_order_id);

-- A given Meta message id can only be stored once. Meta redelivers webhooks
-- it thinks failed, and this lets the webhook detect a redelivery and skip it
-- instead of replying twice. Partial: bot/human rows have no Meta id.
create unique index if not exists uniq_messages_meta_message_id
  on messages (meta_message_id) where meta_message_id is not null;

-- Row Level Security ON, with no policies: the anon and authenticated roles
-- get nothing. Every read/write goes through the server-side service-role key,
-- which bypasses RLS. `clients` holds access tokens and app secrets, so it
-- must never be reachable with the public anon key.
alter table clients enable row level security;
alter table conversations enable row level security;
alter table messages enable row level security;
alter table orders enable row level security;

-- Make sure the service role can use the tables (without this the API returns
-- 42501 "permission denied for table ...").
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
