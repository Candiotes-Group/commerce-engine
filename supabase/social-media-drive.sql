-- Social publisher: pictures from Google Drive (see docs/social-publisher.md,
-- "Pictures from Google Drive"). Run once in the Supabase SQL editor, after
-- social-media-nextcloud.sql. Additive only: nothing existing changes.

-- Which Drive folder each business's post pictures may come from (the folder
-- id from its Drive link). Files outside it, or in no subfolder of it, are refused.
alter table social_media_roots
  add column if not exists drive_folder_id text;

-- A business may now have a Drive folder and no Nextcloud folder.
alter table social_media_roots
  alter column root drop not null;

-- Per business (example for Belora; use the id of the shared posts folder):
--   insert into social_media_roots (client_slug, drive_folder_id) values ('belora', '<folder id>')
--   on conflict (client_slug) do update set drive_folder_id = excluded.drive_folder_id;
