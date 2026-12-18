import { getSupabase } from '../supabase';
import { runPublisher } from '../social/runner';
import { runHealthCheck } from '../social/health';
import { contentRoot, MediaError, resolvePath, statFile } from '../social/media';
import { statDriveFile } from '../social/drive';

/**
 * The tools a client's Claude seat sees. Every one is scoped to the client
 * the seat signed in as: there is no parameter that can reach another
 * client's accounts or posts.
 */

export type Json = Record<string, any>;
export interface ToolContext { baseUrl: string }
export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: Json;
  run: (slug: string, args: Json, ctx: ToolContext) => Promise<unknown>;
}

const POST_FIELDS = 'id, kind, caption, media_urls, media_paths, video_url, link, scheduled_at, status, external_id, permalink, last_error, approval_ref, posted_at, deleted_at, account:social_accounts!inner(platform, label, client_slug)';

export class ToolError extends Error {}

async function accounts(slug: string) {
  const { data, error } = await getSupabase()
    .from('social_accounts').select('id, platform, account_id, label, active, last_check_at, last_check_ok, last_check_error, last_check_name, quota_used, quota_total')
    .eq('client_slug', slug);
  if (error) throw new Error(error.message);
  return data ?? [];
}

async function accountFor(slug: string, platform: string, linkedinAccount?: string) {
  const all = (await accounts(slug)).filter((x) => x.platform === platform);
  if (platform === 'linkedin') {
    const on = all.filter((x) => x.active && (!linkedinAccount || x.account_id === linkedinAccount));
    if (on.length === 1) return on[0];
    if (!on.length) throw new ToolError(linkedinAccount
      ? `${linkedinAccount} is not a switched-on LinkedIn Page or profile for this business. See linkedin_status.`
      : 'No LinkedIn Page or profile is switched on for this business. Use linkedin_connect, then linkedin_choose_accounts.');
    throw new ToolError(`This business has several LinkedIn Pages/profiles switched on; pass linkedin_account, one of: ${on.map((x) => `${x.account_id} (${x.label ?? ''})`).join(', ')}`);
  }
  const a = all[0];
  if (!a) throw new ToolError(`No ${platform} account is connected for this business.`);
  if (!a.active) throw new ToolError(`The ${platform} account is switched off (no working Meta token yet).`);
  return a;
}

async function ownPost(slug: string, postId: string) {
  const { data, error } = await getSupabase().from('social_posts').select(POST_FIELDS).eq('id', postId).eq('account.client_slug', slug).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new ToolError('No post with that id for this business.');
  return data as any;
}

const isoWithZone = (s: unknown) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s);
const httpsUrl = (s: unknown) => { try { return new URL(String(s)).protocol === 'https:'; } catch { return false; } };

export const TOOLS: Tool[] = [
  {
    name: 'get_status',
    title: 'Connection status',
    description: 'Shows this business\'s connected Instagram, Facebook and LinkedIn accounts, whether the last daily connection check passed (and the error if not), Instagram posting quota, and how many posts are scheduled or need attention.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(slug) {
      const accts = await accounts(slug);
      const { data: posts } = await getSupabase().from('social_posts')
        .select('status, account:social_accounts!inner(client_slug)').eq('account.client_slug', slug)
        .in('status', ['scheduled', 'processing', 'failed', 'needs_check', 'delete_failed']);
      const counts: Record<string, number> = {};
      for (const p of posts ?? []) counts[p.status] = (counts[p.status] ?? 0) + 1;
      return { business: slug, accounts: accts, post_counts: counts };
    },
  },
  {
    name: 'list_posts',
    title: 'List posts',
    description: 'Lists this business\'s posts in the posting queue and history, newest scheduled time first. Filter by status (scheduled, processing, posted, failed, needs_check, cancelled, delete_requested, deleted, delete_failed) and/or a time window.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        from: { type: 'string', description: 'ISO 8601 date-time with timezone' },
        to: { type: 'string', description: 'ISO 8601 date-time with timezone' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(slug, a) {
      let q = getSupabase().from('social_posts').select(POST_FIELDS).eq('account.client_slug', slug);
      if (a.status) q = q.eq('status', a.status);
      if (a.from) q = q.gte('scheduled_at', a.from);
      if (a.to) q = q.lte('scheduled_at', a.to);
      const { data, error } = await q.order('scheduled_at', { ascending: false }).limit(Math.min(a.limit ?? 30, 100));
      if (error) throw new Error(error.message);
      return data;
    },
  },
  {
    name: 'check_post_pictures',
    title: 'Check post pictures',
    description: 'Checks pictures before a post is queued, without posting or changing anything: that the app can read each one, that it is in this business\'s Google Drive posts folder or Nextcloud content folder, and its type, size and current version. Pass drive_file_ids or nextcloud_paths.',
    inputSchema: {
      type: 'object',
      properties: {
        drive_file_ids: { type: 'array', items: { type: 'string' }, maxItems: 20 },
        nextcloud_paths: { type: 'array', items: { type: 'string' }, maxItems: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(slug, a) {
      const driveIds: string[] = a.drive_file_ids ?? [];
      const ncPaths: string[] = a.nextcloud_paths ?? [];
      if (!driveIds.length && !ncPaths.length) throw new ToolError('Pass drive_file_ids or nextcloud_paths.');
      const results = [];
      const root = ncPaths.length ? await contentRoot(slug).catch((err) => err as Error) : null;
      for (const id of driveIds) {
        try {
          const f = await statDriveFile(slug, id);
          results.push({ input: id, ok: true, name: f.name, type: f.type, size: f.size, version: f.etag, instagram_ok: f.type === 'image/jpeg' });
        } catch (err) {
          if (!(err instanceof MediaError)) throw err;
          results.push({ input: id, ok: false, error: err.message });
        }
      }
      for (const p of ncPaths) {
        try {
          if (root instanceof Error) throw root;
          const f = await statFile(resolvePath(root as string, p));
          results.push({ input: p, ok: true, path: f.path, type: f.type, size: f.size, version: f.etag, instagram_ok: f.type === 'image/jpeg' });
        } catch (err) {
          if (!(err instanceof MediaError)) throw err;
          results.push({ input: p, ok: false, error: err.message });
        }
      }
      return { all_ok: results.every((r) => r.ok), pictures: results };
    },
  },
  {
    name: 'schedule_post',
    title: 'Schedule a post',
    description: 'Queues an APPROVED post to publish at a set time on Instagram, Facebook, LinkedIn or several. It goes public automatically at scheduled_at (checked every 5 minutes), so only call this after the business owner approved this exact content, and pass where that approval is recorded in approval_ref. Kinds: image (1 media URL), carousel (2-10 media URLs; LinkedIn up to 20, shown as a multi-image post), story (1 image URL or a video_url; not LinkedIn), reel (video_url, Instagram only), text (Facebook or LinkedIn: caption and/or link). Pictures come from one of: drive_file_ids (preferred: approved files in this business\'s Google Drive posts folder, by file id or Drive link), nextcloud_paths (approved files in this business\'s Nextcloud content folder, e.g. "week-2026-12-14/images/day-02.jpg") or media_urls (public HTTPS links). Only one of the three. With Drive or Nextcloud no public upload is needed, and the post is refused if a file changes after it was queued. Instagram images must be JPEG; LinkedIn takes JPEG, PNG or GIF up to 8 MB. Videos (reels, video stories) still need video_url. On LinkedIn, #words become hashtags. If the business has more than one LinkedIn Page/profile switched on, pass linkedin_account.',
    inputSchema: {
      type: 'object',
      properties: {
        platforms: { type: 'array', items: { type: 'string', enum: ['instagram', 'facebook', 'linkedin'] }, minItems: 1 },
        linkedin_account: { type: 'string', description: 'LinkedIn author URN, e.g. urn:li:organization:123 (see linkedin_status). Needed only when several are switched on.' },
        kind: { type: 'string', enum: ['image', 'carousel', 'story', 'reel', 'text'] },
        caption: { type: 'string' },
        media_urls: { type: 'array', items: { type: 'string' }, maxItems: 20 },
        nextcloud_paths: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Pictures in this business\'s Nextcloud content folder, relative to it. Use instead of media_urls.' },
        drive_file_ids: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Pictures in this business\'s Google Drive posts folder, as Drive file ids or links, in post order. Use instead of media_urls.' },
        video_url: { type: 'string' },
        link: { type: 'string' },
        scheduled_at: { type: 'string', description: 'ISO 8601 with timezone offset, e.g. 2026-12-15T12:30:00+02:00' },
        approval_ref: { type: 'string', description: 'Where the owner\'s approval is recorded, e.g. "Approvals Log 014"' },
        dedupe_key: { type: 'string', description: 'Stable id for this slot, e.g. "week-2026-12-14/day-02". Stops the same slot being queued twice; the platform is appended.' },
      },
      required: ['platforms', 'kind', 'scheduled_at', 'approval_ref'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(slug, a) {
      if (!a.approval_ref?.trim()) throw new ToolError('approval_ref is required: queue only approved posts.');
      if (!isoWithZone(a.scheduled_at)) throw new ToolError('scheduled_at must be ISO 8601 with a timezone offset, e.g. 2026-12-15T12:30:00+02:00');
      const when = new Date(a.scheduled_at);
      if (when.getTime() < Date.now() - 10 * 60_000) throw new ToolError('scheduled_at is in the past. Use the current time to post now.');
      const ncPaths: string[] = a.nextcloud_paths ?? [];
      const driveIds: string[] = a.drive_file_ids ?? [];
      if ([ncPaths.length, driveIds.length, a.media_urls?.length ?? 0].filter(Boolean).length > 1) throw new ToolError('Pass pictures as drive_file_ids, nextcloud_paths or media_urls: only one of them.');
      const media: string[] = a.media_urls ?? [];
      if (![...media, ...(a.video_url ? [a.video_url] : []), ...(a.link ? [a.link] : [])].every(httpsUrl)) throw new ToolError('All URLs must be public https:// links.');
      const n = media.length || ncPaths.length || driveIds.length;
      if (a.kind === 'image' && n !== 1) throw new ToolError('image needs exactly 1 media URL');
      const onlyLinkedIn = a.platforms.every((p: string) => p === 'linkedin');
      if (a.kind === 'carousel' && (n < 2 || n > (onlyLinkedIn ? 20 : 10))) throw new ToolError(`carousel needs 2 to ${onlyLinkedIn ? 20 : 10} media URLs`);
      if (a.platforms.includes('linkedin') && !['text', 'image', 'carousel'].includes(a.kind)) throw new ToolError('LinkedIn takes text, image and carousel posts only.');
      if (a.platforms.includes('linkedin') && a.kind !== 'text' && a.link) throw new ToolError('On LinkedIn a link goes on a text post (shown as a link card), not with pictures; put the link in the caption instead.');
      if (a.kind === 'story' && !n && !a.video_url) throw new ToolError('story needs a media URL or video_url');
      if (a.kind === 'reel' && !a.video_url) throw new ToolError('reel needs a video_url');
      if (a.kind === 'reel' && a.platforms.includes('facebook')) throw new ToolError('Reels are Instagram only for now; post the Facebook version by hand.');
      if (a.kind === 'text' && a.platforms.includes('instagram')) throw new ToolError('Instagram has no text-only posts.');
      if (a.kind === 'text' && !a.caption && !a.link) throw new ToolError('text post needs a caption or link');
      if ((ncPaths.length || driveIds.length) && a.kind === 'text') throw new ToolError('A text post takes no pictures.');

      // Record the exact version of each Nextcloud or Drive picture: the one that was approved.
      let paths: string[] | null = null;
      let etags: string[] | null = null;
      if (ncPaths.length || driveIds.length) {
        try {
          const files = [];
          if (driveIds.length) {
            for (const id of driveIds) files.push(await statDriveFile(slug, id));
          } else {
            const root = await contentRoot(slug);
            for (const p of ncPaths) files.push(await statFile(resolvePath(root, p)));
          }
          if (a.platforms.includes('instagram')) {
            const notJpeg = files.filter((f) => f.type !== 'image/jpeg');
            if (notJpeg.length) throw new ToolError(`Instagram takes JPEG only: ${notJpeg.map((f) => f.name ?? f.path).join(', ')}`);
          }
          paths = files.map((f) => f.path);
          etags = files.map((f) => f.etag);
        } catch (err) {
          if (err instanceof MediaError) throw new ToolError(err.message);
          throw err;
        }
      }

      const rows = [];
      for (const platform of [...new Set<string>(a.platforms)]) {
        const acct = await accountFor(slug, platform, a.linkedin_account);
        rows.push({
          account_id: acct.id, kind: a.kind, caption: a.caption ?? null, media_urls: media.length ? media : null,
          ...(paths ? { media_paths: paths, media_etags: etags } : {}),
          video_url: a.video_url ?? null, link: a.link ?? null, scheduled_at: when.toISOString(),
          approval_ref: a.approval_ref.trim(), dedupe_key: a.dedupe_key ? `${slug}/${a.dedupe_key}/${platform}` : null,
        });
      }
      const { data, error } = await getSupabase().from('social_posts').insert(rows).select('id, scheduled_at, status, account:social_accounts(platform)');
      if (error) {
        if (error.code === '23505') throw new ToolError('This slot (dedupe_key) is already queued. Use list_posts to find it, or reschedule_post to change it.');
        throw new Error(error.message);
      }
      return { queued: data };
    },
  },
  {
    name: 'reschedule_post',
    title: 'Reschedule a post',
    description: 'Moves a scheduled, failed or cancelled post to a new time (and back into the queue). Not for posted posts.',
    inputSchema: {
      type: 'object',
      properties: { post_id: { type: 'string' }, scheduled_at: { type: 'string' } },
      required: ['post_id', 'scheduled_at'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(slug, a) {
      if (!isoWithZone(a.scheduled_at)) throw new ToolError('scheduled_at must be ISO 8601 with a timezone offset');
      const p = await ownPost(slug, a.post_id);
      if (!['scheduled', 'failed', 'cancelled'].includes(p.status)) throw new ToolError(`A ${p.status} post can't be rescheduled.`);
      const { error } = await getSupabase().from('social_posts')
        .update({ status: 'scheduled', scheduled_at: new Date(a.scheduled_at).toISOString(), attempts: 0, container_id: null, last_error: null, updated_at: new Date().toISOString() })
        .eq('id', p.id).in('status', ['scheduled', 'failed', 'cancelled']);
      if (error) throw new Error(error.message);
      return { id: p.id, status: 'scheduled', scheduled_at: a.scheduled_at };
    },
  },
  {
    name: 'cancel_post',
    title: 'Cancel a scheduled post',
    description: 'Takes a post out of the queue before it goes out. Only works on scheduled or failed posts; a live post needs delete_live_post.',
    inputSchema: { type: 'object', properties: { post_id: { type: 'string' } }, required: ['post_id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(slug, a) {
      const p = await ownPost(slug, a.post_id);
      if (!['scheduled', 'failed'].includes(p.status)) throw new ToolError(`A ${p.status} post can't be cancelled.`);
      const { data } = await getSupabase().from('social_posts').update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('id', p.id).in('status', ['scheduled', 'failed']).select('id');
      if (!data?.length) throw new ToolError('Too late: the post was picked up for publishing. Check list_posts.');
      return { id: p.id, status: 'cancelled' };
    },
  },
  {
    name: 'delete_live_post',
    title: 'Delete a live post',
    description: 'Deletes a post that is live on Instagram, Facebook or LinkedIn. This cannot be undone, so only call it after the business owner asked for this specific post to be removed, and pass where that is recorded in approval_ref. Identify the post by post_id (one we published) or by platform + external_id from list_recent_media (one posted elsewhere). Carousels are deleted whole.',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: { type: 'string' },
        platform: { type: 'string', enum: ['instagram', 'facebook', 'linkedin'] },
        external_id: { type: 'string' },
        linkedin_account: { type: 'string', description: 'LinkedIn author URN, when several are switched on' },
        approval_ref: { type: 'string' },
      },
      required: ['approval_ref'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async run(slug, a) {
      if (!a.approval_ref?.trim()) throw new ToolError('approval_ref is required for deletes.');
      const db = getSupabase();
      if (a.post_id) {
        const p = await ownPost(slug, a.post_id);
        if (p.status !== 'posted' && p.status !== 'delete_failed') throw new ToolError(`Only posted posts can be deleted (this one is ${p.status}).`);
        await db.from('social_posts').update({ status: 'delete_requested', attempts: 0, approval_ref: `${p.approval_ref ?? ''}; delete: ${a.approval_ref}`, updated_at: new Date().toISOString() }).eq('id', p.id);
        return { id: p.id, status: 'delete_requested', note: 'Deleted within about 5 minutes. Check with list_posts.' };
      }
      if (!a.platform || !a.external_id) throw new ToolError('Give post_id, or platform and external_id.');
      const acct = await accountFor(slug, a.platform, a.platform === 'linkedin' ? a.linkedin_account : undefined);
      // Only ids seen on this business's own account, so a wrong id can't touch anything else.
      const { data: seen } = await db.from('social_recent_media').select('external_id, permalink').eq('account_id', acct.id).eq('external_id', a.external_id).maybeSingle();
      if (!seen) throw new ToolError('That post id was not found among this account\'s recent posts. Run refresh_status first, then list_recent_media.');
      const { data, error } = await db.from('social_posts').insert({
        account_id: acct.id, kind: 'existing', external_id: a.external_id, permalink: seen.permalink, status: 'delete_requested', approval_ref: a.approval_ref.trim(),
      }).select('id').single();
      if (error) throw new Error(error.message);
      return { id: data.id, status: 'delete_requested', permalink: seen.permalink, note: 'Deleted within about 5 minutes. Check with list_posts.' };
    },
  },
  {
    name: 'list_recent_media',
    title: 'Recent live posts',
    description: 'The latest posts live on this business\'s Instagram, Facebook Page and LinkedIn Pages (including ones not made through this app), as of the last connection check. Use refresh_status to update it first.',
    inputSchema: {
      type: 'object',
      properties: { platform: { type: 'string', enum: ['instagram', 'facebook', 'linkedin'] }, limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(slug, a) {
      const accts = (await accounts(slug)).filter((x) => !a.platform || x.platform === a.platform);
      const out: Json[] = [];
      for (const acct of accts) {
        const { data } = await getSupabase().from('social_recent_media').select('external_id, kind, caption, permalink, published_at, synced_at')
          .eq('account_id', acct.id).order('published_at', { ascending: false }).limit(Math.min(a.limit ?? 25, 50));
        out.push({ platform: acct.platform, posts: data ?? [] });
      }
      return out;
    },
  },
  {
    name: 'refresh_status',
    title: 'Run the connection check now',
    description: 'Runs the connection check for this business right away (instead of waiting for 06:00) and refreshes the recent-posts list. Returns whether each account works.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: (slug) => runHealthCheck(slug),
  },
  {
    name: 'process_queue_now',
    title: 'Process the queue now',
    description: 'Publishes anything already due and carries out requested deletes right away, instead of waiting up to 5 minutes. Does not change what is scheduled.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(slug) {
      const results = await runPublisher();
      const ids = new Set(((await getSupabase().from('social_posts').select('id, account:social_accounts!inner(client_slug)').eq('account.client_slug', slug).in('id', results.map((r) => r.id))).data ?? []).map((r: any) => r.id));
      return results.filter((r) => ids.has(r.id));
    },
  },
  {
    name: 'resolve_needs_check',
    title: 'Resolve a post that needs checking',
    description: 'For a post in needs_check (we could not tell whether it went live). After a person looked at the account: outcome "live" records it as posted (give external_id or permalink if known); outcome "not_live" marks it failed so it can be rescheduled.',
    inputSchema: {
      type: 'object',
      properties: { post_id: { type: 'string' }, outcome: { type: 'string', enum: ['live', 'not_live'] }, external_id: { type: 'string' }, permalink: { type: 'string' } },
      required: ['post_id', 'outcome'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(slug, a) {
      const p = await ownPost(slug, a.post_id);
      if (p.status !== 'needs_check') throw new ToolError(`This post is ${p.status}, not needs_check.`);
      const fields = a.outcome === 'live'
        ? { status: 'posted', external_id: a.external_id ?? null, permalink: a.permalink ?? null, posted_at: new Date().toISOString(), last_error: null }
        : { status: 'failed', container_id: null, last_error: 'checked by a person: not live' };
      await getSupabase().from('social_posts').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', p.id).eq('status', 'needs_check');
      return { id: p.id, ...fields };
    },
  },
];
