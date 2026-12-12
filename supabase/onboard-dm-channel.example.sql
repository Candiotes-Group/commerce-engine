-- Template: add one Instagram account or Facebook Page to the DM bot.
-- Copy, fill in, run in the Supabase SQL editor. Never commit the filled-in
-- version (it holds the app secret).
--
-- Starts in mode 'off': messages are stored, nothing is generated or sent.
-- See docs/dm-bot.md for moving to 'draft', 'test' and 'live'.

insert into dm_channels (client_id, channel, account_id, page_id, meta_app_id, meta_app_secret)
values (
  (select id from clients where slug = '<client-slug>'),
  'instagram',                 -- or 'messenger'
  '<instagram account id>',    -- for 'messenger': the Facebook Page id
  '<facebook page id>',        -- the Page replies are sent through (must be in social_accounts as a facebook row)
  '<meta app id>',
  '<meta app secret>'          -- App Dashboard > App settings > Basic. Null = use clients.meta_app_secret.
);
