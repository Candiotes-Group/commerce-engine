# Social publisher

Posts to a client's Instagram professional account and Facebook Page,
deletes posts, and checks every morning that the connection still works.
Built to replace a third-party posting connector that kept losing its
connection. Same model as the WhatsApp bot: one deployment, one database,
each client is rows of config.

## How it works

```
agent / person ──insert row──▶ social_posts (Supabase)
                                    │
pg_cron every 5 min (only if due) ──▶ POST /api/social/run  ──▶ Meta Graph API
pg_cron 06:00 SAST daily ──────────▶ POST /api/social/health ─▶ social_accounts.last_check_*
                                                               social_recent_media
```

- **Posting:** Instagram has no "post later" in its API, so posts wait in
  `social_posts` with a `scheduled_at`, and the run endpoint publishes
  whatever is due. Instagram images, carousels (2-10), Stories and Reels;
  Facebook text/link posts, photos, multi-photo posts and photo Stories.
  Facebook Reels and video Stories are not supported yet.
- **Deleting:** set a posted row to `delete_requested`, or insert a
  `kind = 'existing'` row for a post made elsewhere (ids are in
  `social_recent_media`). Instagram deletes need `instagram_manage_contents`
  and only work through the Facebook Login route, which is what this uses.
- **Never double-posts:** if the publish call's outcome is unknown (timeout,
  network error, the function was killed) the row goes to `needs_check` and
  is never retried automatically. A person looks at the account and either
  records the live post's id or reschedules.
- **Health:** the daily check writes `last_check_ok` / `last_check_error` on
  each account and refreshes the latest 25 posts. Read `social_status`.

## Meta setup per client (about 45 minutes, done by the business owner)

Done in the **client's own** Business Portfolio, so the app only ever
touches that business's accounts. That keeps it at Standard Access: no App
Review and no Business Verification. (A single shared agency app serving
many businesses would need both. Revisit once there is a Candiotes Group
portfolio.)

1. **Create the app.** developers.facebook.com > My Apps > Create App.
   Name it e.g. "<Client> Publisher". Use cases: **Manage messaging & content
   on Instagram** and **Manage everything on your Page**. App type
   **Business**. Link it to the client's Business Portfolio.
2. **Fill in App settings > Basic:** privacy policy URL (the store's
   privacy page), category, contact email, icon. Then switch the app to
   **Live**. Posts made by an app still in Development mode are only
   visible to people with a role on the app.
3. **Create a System User.** business.facebook.com > Settings > Users >
   System users > Add. Name "publisher", role **Admin** (Employee also
   works if Admin is not offered).
4. **Assign assets to it** (Assign assets): the **app** (full control), the
   **Facebook Page** (full control: needed to post and delete), and the
   **Instagram account** (full control). Assign no ad accounts.
5. **Generate the token.** On the System User, Generate token > pick the
   app > Token expiration **Never** > permissions:
   `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`,
   `instagram_basic`, `instagram_content_publish`,
   `instagram_manage_contents`, `business_management`.
   Copy it once; Meta won't show it again.
6. **Paste it** into Supabase > Table Editor > `social_accounts` >
   `access_token` on both of that client's rows. Never into chat, email or
   git.
7. Some Pages ask the admin to complete **Page Publishing Authorization**
   (an ID check) before the API can post. If the first test returns that
   error, do it in the Page's settings.

### What breaks the token (and the morning check will show)

Revoking it, deleting the System User, removing the Page or Instagram
account from the System User, unlinking Instagram from the Page, or the app
being restricted by Meta. A password change on someone's personal Facebook
login does **not** affect it.

## One-time platform setup

1. Run `supabase/social-publisher.sql` (first part: tables and view).
2. Vercel > Environment Variables: `SOCIAL_CRON_SECRET` (random, 32+
   characters). Optional `META_GRAPH_VERSION` (defaults to `v26.0`).
   Redeploy.
3. Supabase Vault: `social_base_url` (the Vercel production URL) and
   `social_cron_secret` (same value as in Vercel). If Vercel Authentication
   protects production, also add a Protection Bypass for Automation secret
   (Vercel > Settings > Deployment Protection) and store it as
   `vercel_bypass_secret`; without it every call gets Vercel's 401 login
   page. Then run the scheduling part of the SQL file.
4. Onboard the client's accounts with
   `supabase/onboard-social-account.example.sql`, then
   `select social_call('/api/social/health');` and check `social_status`.

## Pictures from Nextcloud

A post can name pictures in the business's Nextcloud content folder
(`nextcloud_paths` on `schedule_post`) instead of public links, so nothing
has to be uploaded to Shopify Files or shared publicly first.

- **When queued:** each path must be inside the business's folder
  (`social_media_roots`), a JPEG or PNG (JPEG for Instagram) and 8 MB or
  less. Its version (ETag) is saved: that is the approved picture.
- **When due:** the app reads the file from Nextcloud. If it changed since it
  was queued, the post fails ("changed after it was approved") and nothing is
  posted. Otherwise it copies it into the private `social-media` bucket and
  gives Meta or LinkedIn a signed link that works for one hour.
- **Afterwards:** the copies are removed once the post is posted or has failed
  for good (a sweep on every run catches any left behind).
- If Nextcloud is down at post time, nothing has gone public yet, so the
  post is retried like any other safe failure.
- Videos (reels, video Stories) still need a public `video_url` for now.

Setup, once:
1. In Nextcloud, make a user (e.g. `publisher`) and share each client's
   content folder with it **read-only**. Create an app password for that
   user (Personal settings > Security).
2. Run `supabase/social-media-nextcloud.sql`, then add a
   `social_media_roots` row per business (the folder as it appears in the
   `publisher` user's files).
3. Vercel > Environment Variables: `NEXTCLOUD_URL`, `NEXTCLOUD_USER`,
   `NEXTCLOUD_APP_PASSWORD`. Redeploy.

## Pictures from Google Drive

Pictures can also come from a business's Google Drive posts folder
(`drive_file_ids` on `schedule_post`, file ids or Drive links). This is the
route for content made in Claude's cloud workspace, which can save to Drive
but can't reach Nextcloud or this app.

- **When queued:** each file must be in the business's Drive posts folder
  (`social_media_roots.drive_folder_id`) or a subfolder of it, a JPEG or PNG
  (JPEG for Instagram) and 8 MB or less. Its MD5 checksum is saved as the
  approved version (stored as `drive:<id>` in `media_paths`).
- **When due:** the folder check runs again, the file is downloaded and its
  bytes must still match the approved checksum, or the post fails ("changed
  after it was approved") and nothing is posted. This also protects a post
  that was put in the queue without `schedule_post`. Staging, the one-hour
  signed link and clean-up are the same as for Nextcloud.
- `check_post_pictures` checks pictures before queueing, without posting.

Setup, once. Preferred: **keyless sign-in** (no key file exists, so none can
leak, and it works where the Google organisation blocks service account keys,
`iam.managed.disableServiceAccountKeyCreation`). The app swaps the Vercel
OIDC token of each request for a short-lived token of a view-only service
account (`lib/social/google-auth.ts`).

1. Vercel > project > Settings > Security: switch on **Secure backend access
   with OIDC federation**, issuer mode **Team**.
2. Google Cloud (one project, e.g. "Belora posting app"): enable the **Google
   Drive API**, **IAM Service Account Credentials API** and **Security Token
   Service API**. Create a **service account** with no roles (no key).
3. IAM & Admin > Workload Identity Federation > **Create pool** (id `vercel`)
   with an **OpenID Connect (OIDC)** provider (id `vercel`):
   - Issuer URL `https://oidc.vercel.com/<team slug>`
   - Allowed audiences: `https://vercel.com/<team slug>`
   - Attribute mapping: `google.subject` = `assertion.sub`
4. Service account > Permissions > **Grant access**: principal
   `principal://iam.googleapis.com/projects/<project number>/locations/global/workloadIdentityPools/vercel/subject/owner:<team slug>:project:<vercel project>:environment:production`,
   role **Workload Identity User**.
5. Vercel > Environment Variables (Production): `GCP_PROJECT_NUMBER`,
   `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID`,
   `GCP_SERVICE_ACCOUNT_EMAIL`. Redeploy.
6. Drive: share each business's posts folder with the service account's
   email as **Viewer**.
7. Run `supabase/social-media-drive.sql`, then set
   `social_media_roots.drive_folder_id` per business.

Fallback: a JSON key instead of steps 1, 3, 4 and 5: put the whole key file in
`GOOGLE_SERVICE_ACCOUNT_JSON`. It is used only when no `GCP_*` setting is set.

## Videos from Google Drive

Reels and video stories can use an MP4 or MOV (up to 50 MB) saved in the
business's Drive posts folder, like pictures: `schedule_post` takes
`drive_video_id`, and a weekly plan names the file in `"video"`. The video's
MD5 is recorded when it is approved and checked again at post time.

- **Instagram** reels and video stories: the app opens a resumable upload
  session and sends the video's bytes to Meta's upload host, so no public link
  is needed. If Meta refuses that kind of upload for the account, the app puts
  the video in the private `social-media` bucket for one hour and gives Meta
  that link instead.
- **Facebook** Page reels (`/{page}/video_reels`) and video stories
  (`/{page}/video_stories`): start, upload the bytes, finish. Only the finish
  call publishes. Facebook reels are 3 to 90 seconds, 9:16; video stories at
  most 60 seconds and a video can't be reused for a second story.
- A posting run only starts a Drive video with 40 seconds of its minute left;
  otherwise the post waits for the next run (5 minutes).

## Weekly plans and the approval page

The content workflow saves each week's pictures and videos into a folder
inside the business's Drive posts folder (e.g. `week-2026-12-21`, with
`images/` and `videos/` subfolders if wanted) and a `plan.json`:

```json
{
  "version": 1,
  "posts": [
    { "key": "mon-reel", "when": "2026-12-21T18:00:00+02:00",
      "platforms": ["instagram", "facebook"], "kind": "reel",
      "caption": "...", "video": "led-mirror.mp4",
      "note": "optional line for the person approving" },
    { "key": "tue-carousel", "when": "2026-12-22T12:30:00+02:00",
      "platforms": ["instagram", "facebook"], "kind": "carousel",
      "caption": "...", "pictures": ["mirror-1.jpg", "mirror-2.jpg"] }
  ]
}
```

- Every 10 minutes (`social-import` cron, `/api/social/import`) the app reads
  new or changed plans and makes one **draft** per post and platform. Drafts
  are never published. Posts it can't use (missing file, PNG for Instagram,
  bad time) are listed on the approval page with the reason.
- The owner opens the **approval page** (`/review/<token>`), sees each post
  with its pictures and video, and taps **Approve** (or **Approve all**) or
  **Not this one**. Approving moves the post to `scheduled` with
  `approval_ref` "Approval page (<label>) <time>". **Undo** works until
  shortly before the post's time.
- If a file changed in Drive after the page opened, approving refuses that
  post once and shows the new version.
- When a plan changes: unchanged posts keep their state; a changed post goes
  back to draft (an earlier approval no longer counts); a removed post is
  dropped (draft) or cancelled (approved). Posts already posting or posted
  are never touched.

Setup (once, after `supabase/social-review.sql` has run):

```sql
select social_new_review_link('belora', 'Belora');  -- returns the token once
```

The page is `https://<app address>/review/<token>`. Making a new link closes
the business's earlier one. To close a link:
`update social_review_links set revoked_at = now() where client_slug = 'belora';`

Optional: `SOCIAL_TIMEZONE` (default `Africa/Johannesburg`) for the times
shown on the page.

## Limits worth knowing

- Instagram: 50-100 API posts per account per rolling 24 hours (Meta's
  docs give both); `social_accounts.quota_used` shows usage.
- Images must be public HTTPS URLs, Nextcloud paths or Drive files (see above); Instagram takes JPEG only.
- Facebook Pages: 30 API-published reels per rolling 24 hours.
- Meta retires Graph API versions about two years after release. Bump
  `META_GRAPH_VERSION` when Meta's changelog says so.
