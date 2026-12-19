import { getSupabase } from '../supabase';
import { sha256 } from '../connector/oauth';
import { DRIVE_PREFIX, driveMd5 } from './drive';

/**
 * The approval page: where the owner (or someone they trust with the link)
 * sees each week's drafts with their pictures and videos, and approves them.
 * Approving is the only way a plan's post becomes 'scheduled'.
 *
 * A link is a random token; only its hash is stored (social_review_links).
 * Make one with: select social_new_review_link('belora', 'Belora');
 */

export interface ReviewLink { id: string; client_slug: string; label: string | null }

export async function linkByToken(token: string): Promise<ReviewLink | null> {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const { data, error } = await getSupabase().from('social_review_links')
    .select('id, client_slug, label, expires_at, revoked_at').eq('token_hash', sha256(token)).maybeSingle();
  if (error || !data || data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) return null;
  return { id: data.id, client_slug: data.client_slug, label: data.label };
}

export interface ReviewRow {
  id: string; kind: string; caption: string | null; link: string | null;
  media_paths: string[] | null; media_etags: string[] | null; video_path: string | null; video_etag: string | null;
  scheduled_at: string; status: string; approval_ref: string | null; permalink: string | null; last_error: string | null;
  plan_id: string; plan_key: string; review_note: string | null; platform: string;
}

export interface ReviewGroup { id: string; rows: ReviewRow[]; first: ReviewRow; status: 'waiting' | 'approved' | 'declined' | 'posted' | 'mixed' | 'passed' }

/** Drafts still to approve, and the last two weeks' decided posts, for one business. */
export async function loadGroups(slug: string): Promise<{ groups: ReviewGroup[]; problems: { folder: string; key: string; error: string }[] }> {
  const db = getSupabase();
  const since = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const { data, error } = await db.from('social_posts')
    .select('id, kind, caption, link, media_paths, media_etags, video_path, video_etag, scheduled_at, status, approval_ref, permalink, last_error, plan_id, plan_key, review_note, account:social_accounts!inner(platform, client_slug)')
    .eq('account.client_slug', slug).not('plan_id', 'is', null)
    .or(`status.eq.draft,scheduled_at.gte.${since}`)
    .order('scheduled_at', { ascending: true }).limit(300);
  if (error) throw new Error(`load drafts: ${error.message}`);
  const map = new Map<string, ReviewRow[]>();
  for (const r of data ?? []) {
    const row = { ...(r as any), platform: (r as any).account.platform } as ReviewRow;
    const id = `${row.plan_id}:${row.plan_key}`;
    map.set(id, [...(map.get(id) ?? []), row]);
  }
  const groups: ReviewGroup[] = [...map].map(([id, rows]) => {
    const first = rows[0];
    const st = new Set(rows.map((r) => r.status));
    const passed = new Date(first.scheduled_at).getTime() < Date.now() + 2 * 60_000;
    let status: ReviewGroup['status'] = 'mixed';
    if (st.size === 1 && st.has('draft')) status = passed ? 'passed' : 'waiting';
    else if ([...st].every((s) => s === 'scheduled')) status = 'approved';
    else if ([...st].every((s) => s === 'cancelled')) status = 'declined';
    else if ([...st].every((s) => s === 'posted')) status = 'posted';
    return { id, rows, first, status };
  });

  const { data: plans } = await db.from('social_plans').select('folder_name, problems, imported_at')
    .eq('client_slug', slug).gte('imported_at', new Date(Date.now() - 21 * 86_400_000).toISOString());
  const problems = ((plans ?? []) as { folder_name: string; problems: unknown }[]).flatMap((p) => ((p.problems ?? []) as { key: string; error: string }[]).map((x) => ({ folder: String(p.folder_name), ...x })));
  return { groups, problems };
}

/** Rows of the chosen groups that belong to this business (anything else is ignored). */
async function rowsFor(slug: string, groupIds: string[]): Promise<ReviewRow[]> {
  const { groups } = await loadGroups(slug);
  const wanted = new Set(groupIds);
  return groups.filter((g) => wanted.has(g.id)).flatMap((g) => g.rows);
}

export interface ActionResult { done: number; messages: string[] }

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]); }
  }));
  return out;
}

/**
 * Approves drafts. Each file is checked once more: if it changed since the
 * page showed it, the draft takes the new version and stays waiting, so the
 * owner sees and approves what will really go out.
 */
export async function approve(link: ReviewLink, groupIds: string[]): Promise<ActionResult> {
  const db = getSupabase();
  const rows = (await rowsFor(link.client_slug, groupIds)).filter((r) => r.status === 'draft');
  const messages: string[] = [];
  let done = 0;
  const byGroup = new Map<string, ReviewRow[]>();
  for (const r of rows) byGroup.set(`${r.plan_id}:${r.plan_key}`, [...(byGroup.get(`${r.plan_id}:${r.plan_key}`) ?? []), r]);
  for (const [, group] of byGroup) {
    const first = group[0];
    if (new Date(first.scheduled_at).getTime() < Date.now() + 2 * 60_000) {
      messages.push(`${first.plan_key}: its time has passed, so it was not approved. Change the time in the plan to post it.`);
      continue;
    }
    const files = [...(first.media_paths ?? []).map((p, i) => ({ p, e: first.media_etags?.[i] ?? '' })), ...(first.video_path ? [{ p: first.video_path, e: first.video_etag ?? '' }] : [])];
    const now = await mapLimit(files, 6, async (f) => ({ ...f, cur: await driveMd5(f.p.replace(DRIVE_PREFIX, '')).catch(() => null) }));
    if (now.some((f) => !f.cur || f.cur.trashed || !f.cur.md5)) {
      messages.push(`${first.plan_key}: a file is missing or in the Drive trash, so it was not approved.`);
      continue;
    }
    if (now.some((f) => f.cur!.md5 !== f.e)) {
      for (const r of group) {
        await db.from('social_posts').update({
          media_etags: r.media_paths ? r.media_paths.map((p) => now.find((f) => f.p === p)?.cur?.md5 ?? null) : null,
          video_etag: r.video_path ? now.find((f) => f.p === r.video_path)?.cur?.md5 ?? null : null,
          updated_at: new Date().toISOString(),
        }).eq('id', r.id).eq('status', 'draft');
      }
      messages.push(`${first.plan_key}: a picture or video changed in Drive since this page opened. Look at it again, then approve.`);
      continue;
    }
    const ref = `Approval page (${link.label ?? link.client_slug}) ${new Date().toISOString()}`;
    const { data, error } = await db.from('social_posts')
      .update({ status: 'scheduled', approval_ref: ref, updated_at: new Date().toISOString() })
      .in('id', group.map((r) => r.id)).eq('status', 'draft').select('id');
    if (error) throw new Error(`approve: ${error.message}`);
    done += data?.length ? 1 : 0;
  }
  return { done, messages };
}

/** Declines drafts or approved posts that have not started posting. */
export async function decline(link: ReviewLink, groupIds: string[]): Promise<ActionResult> {
  const rows = (await rowsFor(link.client_slug, groupIds)).filter((r) => r.status === 'draft' || r.status === 'scheduled');
  if (!rows.length) return { done: 0, messages: [] };
  const { data, error } = await getSupabase().from('social_posts')
    .update({ status: 'cancelled', last_error: `declined on the approval page (${link.label ?? link.client_slug})`, updated_at: new Date().toISOString() })
    .in('id', rows.map((r) => r.id)).in('status', ['draft', 'scheduled']).select('id');
  if (error) throw new Error(`decline: ${error.message}`);
  const changed = new Set(((data ?? []) as { id: string }[]).map((d) => d.id));
  return { done: new Set(rows.filter((r) => changed.has(r.id)).map((r) => r.plan_key)).size, messages: [] };
}

/** Takes an approval (or a "not this one") back while the post is still waiting for its time. */
export async function unapprove(link: ReviewLink, groupIds: string[]): Promise<ActionResult> {
  const soon = Date.now() + 2 * 60_000;
  const rows = (await rowsFor(link.client_slug, groupIds))
    .filter((r) => new Date(r.scheduled_at).getTime() > soon && (
      (r.status === 'scheduled' && (r.approval_ref ?? '').startsWith('Approval page'))
      || (r.status === 'cancelled' && (r.last_error ?? '').startsWith('declined on the approval page'))));
  if (!rows.length) return { done: 0, messages: ['Nothing to undo: it may already be posting.'] };
  const { data, error } = await getSupabase().from('social_posts')
    .update({ status: 'draft', approval_ref: null, last_error: null, updated_at: new Date().toISOString() })
    .in('id', rows.map((r) => r.id)).in('status', ['scheduled', 'cancelled']).not('dedupe_key', 'is', null).select('id');
  if (error) throw new Error(`undo: ${error.message}`);
  return { done: data?.length ? 1 : 0, messages: [] };
}

/** The Drive file behind one preview, if it belongs to a post this link may see. */
export async function previewFile(slug: string, postId: string, which: string): Promise<{ id: string; video: boolean } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(postId)) return null;
  const { data } = await getSupabase().from('social_posts')
    .select('media_paths, video_path, account:social_accounts!inner(client_slug)')
    .eq('id', postId).eq('account.client_slug', slug).not('plan_id', 'is', null).maybeSingle();
  if (!data) return null;
  const path = which === 'v' ? data.video_path : /^\d{1,2}$/.test(which) ? (data.media_paths ?? [])[Number(which)] : null;
  if (!path || !String(path).startsWith(DRIVE_PREFIX)) return null;
  return { id: String(path).slice(DRIVE_PREFIX.length), video: which === 'v' };
}
