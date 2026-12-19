-- Plans: which Candiotes Group plan each client is on, and which features
-- that plan switches on in this app. Names and prices come from the website
-- (candiotesgroup.com) and the "Candiotes Group pricing and quote builder"
-- as of 19 Dec 2026; the same plans are described for the agents in
-- agency-engine/core/plans.md. Change a price here and there together.
--
-- Feature codes (one per service in the cost builder):
--   core                 research, Monday report, monthly strategy call (every plan)
--   ads                  Meta, Google and LinkedIn ads managed (Growth, Scale)
--   customer_assistant   AI assistant on WhatsApp, Messenger and Instagram, and
--                        the WhatsApp order messages (Growth, Scale)
--   content              weekly posts and reels, and the social publisher (Growth, Scale)
--   stock_supply_chain   stock alerts, reorders, sourcing (Scale, or add-on)
--   workflow_automation  ongoing automations (Scale, or add-on)
--   extra_strategy_call  a strategy call every two weeks (Scale)
--
-- What the app enforces (lib/plans.ts): the bot and the order messages need
-- customer_assistant; the connector's posting tools need content; the
-- LinkedIn ad tools need ads. A client with no row in client_plans is
-- refused those features, so every client must be given a plan here.
-- Plan 'internal' (Candiotes Group itself, and Belora) has everything.
--
-- Run once in the Supabase SQL editor.

create table if not exists plans (
  code                 text primary key,
  name                 text not null,
  monthly_price_zar    numeric(10,2),          -- null for 'internal'
  price_is_from        boolean not null default false,
  competitors_tracked  integer,
  posts_per_week       integer not null default 0,
  reels_per_week       integer not null default 0,
  strategy_calls       text,
  features             text[] not null,
  sort_order           integer not null default 0
);

create table if not exists plan_addons (
  code               text primary key,
  name               text not null,
  monthly_price_zar  numeric(10,2),
  price_is_from      boolean not null default false,
  features           text[] not null default '{}'
);

create table if not exists client_plans (
  client_slug        text primary key,
  plan_code          text not null references plans(code),
  addons             text[] not null default '{}',
  price_type         text not null default 'full' check (price_type in ('full', 'founding')),
  monthly_price_zar  numeric(10,2),            -- what this client actually pays, if not the list price
  started_on         date,
  notes              text,
  updated_at         timestamptz not null default now()
);

alter table plans enable row level security;
alter table plan_addons enable row level security;
alter table client_plans enable row level security;
revoke all on plans, plan_addons, client_plans from anon, authenticated;

insert into plans (code, name, monthly_price_zar, price_is_from, competitors_tracked, posts_per_week, reels_per_week, strategy_calls, features, sort_order) values
  ('essentials', 'Essentials', 2450, false, 3,  0,  0,  'One 30-minute call a month',
     array['core'], 1),
  ('growth',     'Growth',     5700, false, 5,  10, 5,  'One 30-minute call a month',
     array['core','ads','customer_assistant','content'], 2),
  ('scale',      'Scale',      8450, true,  10, 20, 10, 'A call every two weeks, dedicated account manager',
     array['core','ads','customer_assistant','content','stock_supply_chain','workflow_automation','extra_strategy_call'], 3),
  ('internal',   'Internal',   null, false, null, 0, 0, null,
     array['core','ads','customer_assistant','content','stock_supply_chain','workflow_automation','extra_strategy_call'], 9)
on conflict (code) do update set
  name = excluded.name, monthly_price_zar = excluded.monthly_price_zar, price_is_from = excluded.price_is_from,
  competitors_tracked = excluded.competitors_tracked, posts_per_week = excluded.posts_per_week,
  reels_per_week = excluded.reels_per_week, strategy_calls = excluded.strategy_calls,
  features = excluded.features, sort_order = excluded.sort_order;

insert into plan_addons (code, name, monthly_price_zar, price_is_from, features) values
  ('stock_supply_chain',  'Stock and supply chain', 550, false, array['stock_supply_chain']),
  ('workflow_automation', 'Workflow automation',    350, false, array['workflow_automation']),
  ('extra_content',       'Extra content',          750, true,  array['content']),
  ('voiceover',           'Voiceover for videos',   0,   false, array[]::text[])
on conflict (code) do update set
  name = excluded.name, monthly_price_zar = excluded.monthly_price_zar,
  price_is_from = excluded.price_is_from, features = excluded.features;

-- The two businesses already running on this app keep everything they have today.
insert into client_plans (client_slug, plan_code, notes) values
  ('candiotes-group', 'internal', 'Candiotes Group itself'),
  ('belora',          'internal', 'Andrew''s own business; first client on the system')
on conflict (client_slug) do nothing;
