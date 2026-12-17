-- Social publisher: pictures straight from Nextcloud (see docs/social-publisher.md,
-- "Pictures from Nextcloud"). Run once in the Supabase SQL editor, after
-- social-publisher.sql, and BEFORE deploying the code that uses it.

-- Which Nextcloud folder each business's pictures may come from, as seen by
-- the publisher's Nextcloud user (NEXTCLOUD_USER). Paths outside it are refused.
create table if not exists social_media_roots (
  client_slug text primary key,        -- matches social_accounts.client_slug
  root text not null,                  -- e.g. 'belora/content'
  created_at timestamptz not null default now()
);
alter table social_media_roots enable row level security;
grant all on social_media_roots to service_role;

-- A post can name Nextcloud pictures instead of public links.
alter table social_posts
  add column if not exists media_paths text[],   -- files in the business's content folder
  add column if not exists media_etags text[],   -- each file's version when the post was queued (approved)
  add column if not exists staged_paths text[];  -- private bucket copies for this post; removed when it is done

-- Private bucket for the short-lived copies Meta and LinkedIn fetch through
-- one-hour signed links. Not public; only the service role reads or writes it.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('social-media', 'social-media', false, 8388608, array['image/jpeg', 'image/png'])
on conflict (id) do nothing;

-- Per business (example for Belora; adjust the folder to how the share
-- appears in the publisher user's files):
--   insert into social_media_roots (client_slug, root) values ('belora', 'belora/content')
--   on conflict (client_slug) do update set root = excluded.root;
