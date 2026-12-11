-- Copy, fill in, run in the Supabase SQL editor. NEVER commit the filled-in copy.
-- Or paste the token straight into the access_token cell in Table Editor.
insert into social_accounts (client_slug, platform, account_id, label, access_token) values
  ('<client-slug>', 'instagram', '<ig-professional-account-id>', '<client> Instagram', '<system-user-token>'),
  ('<client-slug>', 'facebook',  '<facebook-page-id>',            '<client> Facebook Page', '<system-user-token>');

-- Then check it straight away instead of waiting for 06:00:
--   select social_call('/api/social/health');
--   select * from social_status;     -- a few seconds later

-- Queue a post (times are UTC in the database; 12:30 SAST = 10:30 UTC):
--   insert into social_posts (account_id, kind, caption, media_urls, scheduled_at, approval_ref, dedupe_key)
--   select id, 'carousel', 'Caption here', array['https://cdn.shopify.com/.../1.jpg','https://cdn.shopify.com/.../2.jpg'],
--          '2026-12-15 12:30+02', 'Approvals Log 014', 'week-2026-12-14/day-02/instagram'
--   from social_accounts where client_slug = '<client-slug>' and platform = 'instagram';

-- Delete a live post (find its id in social_recent_media, or a posted row's external_id):
--   update social_posts set status = 'delete_requested' where id = '<row id>';           -- one we posted
--   insert into social_posts (account_id, kind, external_id, status, approval_ref)        -- one we didn't
--   select account_id, 'existing', external_id, 'delete_requested', 'Approvals Log 013'
--   from social_recent_media where permalink = '<permalink>';
