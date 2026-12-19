-- Social publisher: videos from Google Drive, weekly plans and the approval page
-- (see docs/social-publisher.md, "Weekly plans and the approval page").
-- Run once in the Supabase SQL editor, after social-media-drive.sql, and
-- BEFORE deploying the code that uses it. Additive: existing posts and
-- the posting run are unchanged.

-- 1. A post can now be a draft (from a weekly plan, waiting for approval).
--    Drafts are never published: the posting run only picks up 'scheduled'.
alter table social_posts drop constraint if exists social_posts_status_check;
alter table social_posts add constraint social_posts_status_check check (status in (
  'draft', 'scheduled', 'processing', 'publishing', 'posted', 'failed', 'needs_check',
  'cancelled', 'delete_requested', 'deleting', 'deleted', 'delete_failed'));

-- 2. Videos from Drive, and where a post came from in a weekly plan.
alter table social_posts
  add column if not exists video_path text,     -- "drive:<file id>" of an approved reel / video story
  add column if not exists video_etag text,     -- that video's Drive MD5 when approved
  add column if not exists plan_id uuid,        -- social_plans.id
  add column if not exists plan_key text,       -- the post's key in the plan (shared by its platforms)
  add column if not exists plan_hash text,      -- fingerprint of what is approved (time, words, file versions)
  add column if not exists review_note text;    -- a line for the person approving

create index if not exists idx_social_posts_plan on social_posts (plan_id);

-- 3. Weekly plan files read from each business's Drive posts folder.
create table if not exists social_plans (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,
  drive_file_id text not null unique,   -- the plan.json file
  drive_folder_id text not null,        -- its week folder
  folder_name text,
  md5 text,                             -- version last read; a new version is read again
  post_count int not null default 0,
  problems jsonb not null default '[]', -- posts that could not be used, with the reason
  imported_at timestamptz not null default now()
);
alter table social_plans enable row level security;
grant all on social_plans to service_role;

-- 4. Approval page links. Only the hash of each link's token is stored.
create table if not exists social_review_links (
  id uuid primary key default gen_random_uuid(),
  client_slug text not null,
  label text,                           -- shown on the page and in approval_ref, e.g. 'Belora'
  token_hash text not null unique,
  expires_at timestamptz,               -- null: no end date
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
alter table social_review_links enable row level security;
grant all on social_review_links to service_role;

-- Makes a link and returns its token ONCE (the page is <app address>/review/<token>).
-- Closes the business's earlier links, so only the newest one works.
create or replace function social_new_review_link(p_slug text, p_label text default null, p_days int default null)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare
  tok text := translate(encode(gen_random_bytes(32), 'base64'), '+/=', '-_');
begin
  if not exists (select 1 from social_accounts where client_slug = p_slug) then
    raise exception 'no social accounts for %', p_slug;
  end if;
  update social_review_links set revoked_at = now() where client_slug = p_slug and revoked_at is null;
  insert into social_review_links (client_slug, label, token_hash, expires_at)
  values (p_slug, p_label, encode(digest(tok, 'sha256'), 'hex'),
          case when p_days is null then null else now() + make_interval(days => p_days) end);
  return tok;
end $$;
revoke all on function social_new_review_link(text, text, int) from public, anon, authenticated;

-- 5. The bucket may also hold a video for a moment (only if Meta refuses a
--    direct video upload; see lib/social/instagram.ts). 50 MB per file.
update storage.buckets
set file_size_limit = 52428800,
    allowed_mime_types = array['image/jpeg', 'image/png', 'video/mp4', 'video/quicktime']
where id = 'social-media';

-- 6. Read new or changed weekly plans every 10 minutes.
select cron.schedule('social-import', '*/10 * * * *', $$
  select social_call('/api/social/import')
  where exists (select 1 from social_media_roots where drive_folder_id is not null);
$$);

-- 7. The status view also counts posts waiting for approval.
create or replace view social_status with (security_invoker = true) as
select a.client_slug, a.platform, a.label, a.last_check_name, a.last_check_at, a.last_check_ok, a.last_check_error,
       (select count(*) from social_posts p where p.account_id = a.id and p.status = 'scheduled') as scheduled,
       (select count(*) from social_posts p where p.account_id = a.id and p.status in ('failed', 'needs_check', 'delete_failed')) as needs_attention,
       (select count(*) from social_posts p where p.account_id = a.id and p.status = 'draft' and p.scheduled_at > now()) as awaiting_approval
from social_accounts a where a.active;
