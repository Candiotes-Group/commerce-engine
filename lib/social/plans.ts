import { createHash } from 'node:crypto';
import { getSupabase } from '../supabase';
import { DRIVE_PREFIX, isFolder, listChildren, readDriveText, type DriveEntry, type DriveUse } from './drive';
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MediaError, VIDEO_TYPES } from './media';
import { shapeProblem } from './rules';

/**
 * Weekly plans from Google Drive.
 *
 * The content workflow saves each week's pictures and videos into a folder
 * inside the client's Drive posts folder (e.g. "week-2026-12-21"), with a
 * plan.json that says what goes out where and when. Every few minutes the app
 * reads new or changed plans and turns each post into DRAFT rows (one per
 * platform). Drafts are never published: the owner approves them on the
 * approval page (review.ts), which moves them to 'scheduled'.
 *
 * plan.json:
 * {
 *   "version": 1,
 *   "posts": [
 *     { "key": "mon-reel", "when": "2026-12-21T18:00:00+02:00",
 *       "platforms": ["instagram", "facebook"], "kind": "reel",
 *       "caption": "...", "video": "belora-1-led-makeup-mirror.mp4",
 *       "note": "optional line for the person approving" },
 *     { "key": "tue-carousel", "when": "...", "platforms": ["instagram", "facebook"],
 *       "kind": "carousel", "caption": "...", "pictures": ["a-1.jpg", "a-2.jpg"] }
 *   ]
 * }
 * File names are looked up in the plan's folder and one level of subfolders
 * (e.g. images/, videos/); a name must be unique there. A Drive file id works too.
 *
 * When a plan changes: posts whose content is unchanged keep their state;
 * a changed post goes back to draft (an earlier approval no longer counts);
 * a post removed from the plan is dropped (draft) or cancelled (approved, not
 * yet posted). Anything already posting or posted is never touched.
 */

export const PLAN_FILE = 'plan.json';
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;
const ISO_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export interface PlanPost {
  key: string;
  when: string;
  platforms: string[];
  kind: string;
  caption?: string;
  pictures?: string[];
  video?: string;
  link?: string;
  note?: string;
}

export interface PlanProblem { key: string; error: string }

/** Parses and checks a plan file. Posts with a problem are left out and listed. */
export function parsePlan(text: string): { posts: PlanPost[]; problems: PlanProblem[] } {
  let raw: any;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (err) {
    return { posts: [], problems: [{ key: '(file)', error: `plan.json is not valid JSON: ${(err as Error).message}` }] };
  }
  if (!raw || !Array.isArray(raw.posts)) return { posts: [], problems: [{ key: '(file)', error: 'plan.json needs a "posts" list' }] };
  if (raw.posts.length > 100) return { posts: [], problems: [{ key: '(file)', error: 'plan.json has more than 100 posts' }] };
  const posts: PlanPost[] = [];
  const problems: PlanProblem[] = [];
  const seen = new Set<string>();
  raw.posts.forEach((p: any, i: number) => {
    const key = typeof p?.key === 'string' ? p.key.trim() : '';
    const label = key || `post ${i + 1}`;
    const fail = (error: string) => problems.push({ key: label, error });
    if (!KEY_RE.test(key)) return fail('needs a "key": letters, digits, - or _, up to 60');
    if (seen.has(key)) return fail('this key is used twice in the plan');
    seen.add(key);
    if (typeof p.when !== 'string' || !ISO_ZONE.test(p.when) || Number.isNaN(Date.parse(p.when))) {
      return fail('"when" must be a date and time with its zone, e.g. 2026-12-21T18:00:00+02:00');
    }
    const strList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim());
    if (!strList(p.platforms)) return fail('"platforms" must be a list, e.g. ["instagram", "facebook"]');
    if (p.pictures !== undefined && !strList(p.pictures)) return fail('"pictures" must be a list of file names');
    for (const f of ['caption', 'video', 'link', 'note', 'kind'] as const) {
      if (p[f] !== undefined && p[f] !== null && typeof p[f] !== 'string') return fail(`"${f}" must be text`);
    }
    if (p.note && p.note.length > 500) return fail('"note" is over 500 characters');
    if (p.link && !/^https:\/\/[^\s]+$/i.test(p.link)) return fail('"link" must be an https:// link');
    const post: PlanPost = {
      key, when: p.when, platforms: [...new Set<string>(p.platforms.map((x: string) => x.trim().toLowerCase()))],
      kind: String(p.kind ?? '').trim().toLowerCase(),
      caption: p.caption ?? undefined, pictures: (p.pictures ?? []).map((x: string) => x.trim()),
      video: p.video?.trim() || undefined, link: p.link ?? undefined, note: p.note ?? undefined,
    };
    const problem = shapeProblem({ platforms: post.platforms, kind: post.kind, caption: post.caption, pictures: post.pictures!.length, video: !!post.video, link: post.link });
    if (problem) return fail(problem);
    posts.push(post);
  });
  return { posts, problems };
}

/** Checks a listed Drive file is usable as a picture or video (type, size, checksum). */
export function usableFile(e: DriveEntry, use: DriveUse): string | null {
  if (use === 'video') {
    if (!VIDEO_TYPES.includes(e.mimeType)) return `${e.name} is ${e.mimeType || 'an unknown type'}; reels and video stories take MP4 or MOV`;
    if (e.size > MAX_VIDEO_BYTES) return `${e.name} is over 50 MB`;
  } else {
    if (!IMAGE_TYPES.includes(e.mimeType)) return `${e.name} is ${e.mimeType || 'an unknown type'}; posts take JPEG or PNG pictures`;
    if (e.size > MAX_IMAGE_BYTES) return `${e.name} is over 8 MB`;
  }
  if (!e.md5) return `Google Drive gave no checksum for ${e.name}`;
  return null;
}

interface Resolved { media_paths: string[] | null; media_etags: string[] | null; video_path: string | null; video_etag: string | null }

/** Finds a plan's files among the files of its folder. */
export function resolveFiles(post: PlanPost, files: DriveEntry[]): Resolved | string {
  const find = (ref: string): DriveEntry | string => {
    const byId = files.find((f) => f.id === ref.replace(DRIVE_PREFIX, ''));
    if (byId) return byId;
    const named = files.filter((f) => f.name === ref);
    if (!named.length) return `${ref} was not found in this week's folder`;
    if (named.length > 1) return `there are ${named.length} files called ${ref} in this week's folder; rename one`;
    return named[0];
  };
  const pics: DriveEntry[] = [];
  for (const ref of post.pictures ?? []) {
    const f = find(ref);
    if (typeof f === 'string') return f;
    const bad = usableFile(f, 'image');
    if (bad) return bad;
    if (post.platforms.includes('instagram') && f.mimeType !== 'image/jpeg') return `Instagram takes JPEG only: ${f.name}`;
    pics.push(f);
  }
  let video: DriveEntry | null = null;
  if (post.video) {
    const f = find(post.video);
    if (typeof f === 'string') return f;
    const bad = usableFile(f, 'video');
    if (bad) return bad;
    video = f;
  }
  return {
    media_paths: pics.length ? pics.map((f) => DRIVE_PREFIX + f.id) : null,
    media_etags: pics.length ? pics.map((f) => f.md5!) : null,
    video_path: video ? DRIVE_PREFIX + video.id : null,
    video_etag: video ? video.md5! : null,
  };
}

/** A fingerprint of everything the owner approves: when, where, words and file versions. */
export function postHash(post: PlanPost, files: Resolved): string {
  return createHash('sha256').update(JSON.stringify([
    post.when ? new Date(post.when).toISOString() : '', [...post.platforms].sort(), post.kind, post.caption ?? '', post.link ?? '',
    files.media_paths, files.media_etags, files.video_path, files.video_etag,
  ])).digest('hex');
}

interface ImportResult { client: string; plan: string; outcome: string; detail?: string }

/** One pass: reads every client's new or changed weekly plans. Called by /api/social/import. */
export async function importPlans(deadline = Date.now() + 45_000): Promise<ImportResult[]> {
  const db = getSupabase();
  const results: ImportResult[] = [];
  const { data: roots, error } = await db.from('social_media_roots').select('client_slug, drive_folder_id').not('drive_folder_id', 'is', null);
  if (error) throw new Error(`load social_media_roots: ${error.message}`);
  for (const root of roots ?? []) {
    if (Date.now() > deadline) break;
    const slug = String(root.client_slug);
    try {
      const weeks = (await listChildren([String(root.drive_folder_id)])).filter(isFolder);
      if (!weeks.length) continue;
      const planFiles = (await listChildren(weeks.map((w) => w.id), `name = '${PLAN_FILE}'`)).filter((f) => !isFolder(f));
      const { data: known, error: kErr } = await db.from('social_plans').select('drive_file_id, md5').eq('client_slug', slug);
      if (kErr) throw new Error(`load social_plans: ${kErr.message}`);
      const knownMd5 = new Map<string, string>(((known ?? []) as { drive_file_id: string; md5: string | null }[]).map((k) => [String(k.drive_file_id), String(k.md5 ?? '')]));
      for (const pf of planFiles) {
        if (Date.now() > deadline) break;
        if (pf.md5 && knownMd5.get(pf.id) === pf.md5) continue;
        const week = weeks.find((w) => w.id === pf.parent);
        if (!week) continue;
        try {
          results.push({ client: slug, plan: week.name, ...(await importOne(slug, pf, week)) });
        } catch (err) {
          results.push({ client: slug, plan: week.name, outcome: 'error', detail: (err as Error).message });
        }
      }
    } catch (err) {
      results.push({ client: slug, plan: '(folder)', outcome: 'error', detail: (err as Error).message });
    }
  }
  return results;
}

async function activeAccounts(slug: string): Promise<Map<string, string>> {
  const { data, error } = await getSupabase().from('social_accounts').select('id, platform').eq('client_slug', slug).eq('active', true);
  if (error) throw new Error(`load social_accounts: ${error.message}`);
  const byPlatform = new Map<string, string[]>();
  for (const a of data ?? []) byPlatform.set(a.platform, [...(byPlatform.get(a.platform) ?? []), a.id]);
  // A platform with more than one switched-on account (several LinkedIn Pages) can't be chosen from a plan yet.
  return new Map([...byPlatform].filter(([, ids]) => ids.length === 1).map(([p, ids]) => [p, ids[0]]));
}

async function importOne(slug: string, planFile: DriveEntry, week: DriveEntry): Promise<{ outcome: string; detail?: string }> {
  const db = getSupabase();
  const { text, md5 } = await readDriveText(planFile.id);
  const { posts, problems } = parsePlan(text);

  // Files of the week folder and one level of subfolders.
  const top = await listChildren([week.id]);
  const subs = top.filter(isFolder);
  const files = [...top.filter((f) => !isFolder(f)), ...(subs.length ? (await listChildren(subs.map((f) => f.id))).filter((f) => !isFolder(f)) : [])];
  const accounts = await activeAccounts(slug);

  interface Want { dedupe: string; key: string; hash: string; row: Record<string, unknown> }
  const wants: Want[] = [];
  for (const post of posts) {
    const resolved = resolveFiles(post, files);
    if (typeof resolved === 'string') { problems.push({ key: post.key, error: resolved }); continue; }
    const missing = post.platforms.filter((p) => !accounts.has(p));
    if (missing.length) { problems.push({ key: post.key, error: `no single switched-on ${missing.join(' / ')} account for this business` }); continue; }
    const hash = postHash(post, resolved);
    for (const platform of post.platforms) {
      wants.push({
        dedupe: `${slug}/plan/${week.id}/${post.key}/${platform}`, key: post.key, hash,
        row: {
          account_id: accounts.get(platform), kind: post.kind, caption: post.caption ?? null, link: post.link ?? null,
          media_urls: null, video_url: null, ...resolved, scheduled_at: new Date(post.when).toISOString(),
          plan_key: post.key, plan_hash: hash, review_note: post.note ?? null,
        },
      });
    }
  }

  const { data: planRow, error: pErr } = await db.from('social_plans').upsert({
    client_slug: slug, drive_file_id: planFile.id, drive_folder_id: week.id, folder_name: week.name, md5,
    post_count: posts.length, problems, imported_at: new Date().toISOString(),
  }, { onConflict: 'drive_file_id' }).select('id').single();
  if (pErr || !planRow) throw new Error(`save social_plans: ${pErr?.message ?? 'no row'}`);
  const planId = String(planRow.id);

  // Every post this week folder has produced, even from an earlier plan file.
  const { data: existing, error: eErr } = await db.from('social_posts')
    .select('id, status, plan_hash, dedupe_key').like('dedupe_key', `${slug}/plan/${week.id}/%`);
  if (eErr) throw new Error(`load plan posts: ${eErr.message}`);
  interface Existing { id: string; status: string; plan_hash: string | null; dedupe_key: string | null }
  const rowsNow = (existing ?? []) as Existing[];
  const byDedupe = new Map<string, Existing>(rowsNow.filter((r) => r.dedupe_key).map((r) => [String(r.dedupe_key), r]));

  let added = 0, changed = 0, kept = 0, dropped = 0;
  const notes: string[] = [];
  const now = () => new Date().toISOString();
  for (const w of wants) {
    const old = byDedupe.get(w.dedupe);
    const fresh = { ...w.row, plan_id: planId, status: 'draft', approval_ref: null, attempts: 0, last_error: null, container_id: null, updated_at: now() };
    if (old && old.plan_hash === w.hash) {
      kept++;
      await db.from('social_posts').update({ plan_id: planId }).eq('id', old.id);
      continue;
    }
    if (old && (old.status === 'draft' || old.status === 'scheduled')) {
      // Changed content: back to draft, so an earlier approval no longer counts.
      const { data, error } = await db.from('social_posts').update(fresh).eq('id', old.id).in('status', ['draft', 'scheduled']).select('id');
      if (error) throw new Error(`update draft: ${error.message}`);
      if (data?.length) { changed++; continue; }
      notes.push(`${w.key}: started posting before the change; left as it was`);
      continue;
    }
    if (old && !['cancelled', 'failed'].includes(String(old.status))) {
      notes.push(`${w.key}: already ${old.status}; the change was not applied`);
      continue;
    }
    if (old) await db.from('social_posts').update({ dedupe_key: null, updated_at: now() }).eq('id', old.id);
    const { error } = await db.from('social_posts').insert({ ...fresh, dedupe_key: w.dedupe });
    if (error) throw new Error(`insert draft: ${error.message}`);
    added++;
  }
  const wanted = new Set(wants.map((w) => w.dedupe));
  for (const r of rowsNow) {
    if (!r.dedupe_key || wanted.has(String(r.dedupe_key))) continue;
    if (r.status === 'draft') {
      await db.from('social_posts').delete().eq('id', r.id).eq('status', 'draft');
      dropped++;
    } else if (r.status === 'scheduled') {
      await db.from('social_posts').update({ status: 'cancelled', last_error: 'removed from the weekly plan', updated_at: now() }).eq('id', r.id).eq('status', 'scheduled');
      dropped++;
    }
  }
  if (notes.length) {
    await db.from('social_plans').update({ problems: [...problems, ...notes.map((n) => ({ key: n.split(':')[0], error: n.slice(n.indexOf(':') + 2) }))] }).eq('id', planId);
  }
  const detail = `${added} new, ${changed} changed, ${kept} unchanged, ${dropped} dropped, ${problems.length + notes.length} problem(s)`;
  return { outcome: 'imported', detail };
}

export { MediaError };
