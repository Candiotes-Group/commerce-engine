import { getSupabase } from '../supabase';
import { GraphError, GraphUnknownOutcome } from './graph';
import * as ig from './instagram';
import * as fb from './facebook';
import * as linkedin from '../linkedin/posts';
import { MediaError, removeStaged, stageMedia, stageVideo } from './media';
import { loadPostVideo } from './video';
import type { SocialAccount, SocialPost } from './types';

/**
 * One pass of the publisher. Called every few minutes by pg_cron (see
 * supabase/social-publisher.sql). Safe to call more often: every post is
 * claimed with a conditional update, so two overlapping runs can't both
 * publish the same row.
 *
 * The one rule that matters: once we have asked Meta to make a post public
 * and don't know whether it worked, the post goes to 'needs_check' and is
 * never retried automatically. A missed post is better than a double post.
 */

const BUDGET_MS = 50_000;     // stay under the 60s function limit
const MAX_ATTEMPTS = 3;       // for failures that happened before anything went public
const VIDEO_START_MS = 40_000; // a Drive video is only started with this much of the run left

interface RunResult {
  id: string;
  platform: string;
  kind: string;
  outcome: string;
  detail?: string;
}

export async function runPublisher(): Promise<RunResult[]> {
  const started = Date.now();
  const timeLeft = () => BUDGET_MS - (Date.now() - started);
  const db = getSupabase();
  const results: RunResult[] = [];

  // A run that was killed mid-publish leaves its row in 'publishing'. We can't
  // know whether Meta made it public, so a person checks it. A killed delete
  // is safe to repeat.
  const stale = new Date(Date.now() - 5 * 60_000).toISOString();
  await db.from('social_posts')
    .update({ status: 'needs_check', last_error: 'run stopped mid-publish; check whether it is live', updated_at: new Date().toISOString() })
    .eq('status', 'publishing').lt('updated_at', stale);
  await db.from('social_posts')
    .update({ status: 'delete_requested', updated_at: new Date().toISOString() })
    .eq('status', 'deleting').lt('updated_at', stale);

  // Picture copies left behind by a run that stopped early.
  await sweepStaged();

  const { data: rows, error } = await db
    .from('social_posts')
    .select('*, account:social_accounts!inner(*)')
    .or(`and(status.eq.scheduled,scheduled_at.lte."${new Date().toISOString()}"),status.eq.processing,status.eq.delete_requested`)
    .eq('account.active', true)
    .order('scheduled_at', { ascending: true })
    .limit(10);
  if (error) throw new Error(`load social_posts: ${error.message}`);

  for (const row of rows ?? []) {
    if (timeLeft() < 15_000) break;
    const acct = row.account as SocialAccount;
    const post = row as unknown as SocialPost;
    const base = { id: post.id, platform: acct.platform, kind: post.kind };
    try {
      if (post.status === 'delete_requested') {
        results.push({ ...base, ...(await runDelete(acct, post)) });
      } else {
        results.push({ ...base, ...(await runPublish(acct, post, timeLeft)) });
      }
    } catch (err) {
      // Anything unexpected that escaped the handlers below.
      results.push({ ...base, outcome: 'error', detail: (err as Error).message });
    }
  }
  return results;
}

async function claim(id: string, from: string, to: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  const { data, error } = await getSupabase()
    .from('social_posts')
    .update({ status: to, updated_at: new Date().toISOString(), ...extra })
    .eq('id', id)
    .eq('status', from)
    .select('id');
  if (error) throw new Error(`claim ${id}: ${error.message}`);
  return (data?.length ?? 0) === 1;
}

async function save(id: string, fields: Record<string, unknown>) {
  const { error } = await getSupabase()
    .from('social_posts')
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) console.error(`save ${id}`, error);
}

/** Failed before anything went public: back to its previous state, or failed after MAX_ATTEMPTS. */
async function safeFailure(post: SocialPost, backTo: 'scheduled' | 'processing', err: unknown) {
  const attempts = (post.attempts ?? 0) + 1;
  const msg = (err as Error).message;
  // Bad request / missing permission / bad token: retrying won't fix it.
  const permanent = (err instanceof GraphError || err instanceof MediaError) && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
  const status = permanent || attempts >= MAX_ATTEMPTS ? 'failed' : backTo;
  await save(post.id, { status, attempts, last_error: msg });
  return { outcome: status === 'failed' ? 'failed' : 'retry_later', detail: msg };
}

/**
 * Posts that name Nextcloud or Drive pictures (media_paths) get private one-hour links
 * here, just before the network is asked to fetch them. Nothing goes public
 * in this step, so a failure is an ordinary safe retry.
 */
async function prepareMedia(acct: SocialAccount, post: SocialPost) {
  if (!post.media_paths?.length) return;
  const { urls, staged } = await stageMedia(acct.client_slug, post.id, post.media_paths, post.media_etags ?? []);
  post.media_urls = urls;
  post.staged_paths = staged;
  await save(post.id, { staged_paths: staged });
}

async function runPublish(acct: SocialAccount, post: SocialPost, timeLeft: () => number) {
  const r = await publishOnce(acct, post, timeLeft);
  // Keep the copies only while Instagram is still processing them.
  if (post.staged_paths?.length && r.outcome !== 'processing' && r.outcome !== 'skipped_claimed_elsewhere') {
    if (await removeStaged(post.staged_paths)) await save(post.id, { staged_paths: null });
  }
  return r;
}

async function sweepStaged() {
  const db = getSupabase();
  const { data, error } = await db.from('social_posts')
    .select('id, staged_paths')
    .not('staged_paths', 'is', null)
    .not('status', 'in', '(scheduled,processing,publishing)')
    .limit(20);
  if (error) return console.error('sweep staged media', error);
  for (const row of data ?? []) {
    if (await removeStaged(row.staged_paths as string[])) await save(row.id as string, { staged_paths: null });
  }
}

async function publishOnce(acct: SocialAccount, post: SocialPost, timeLeft: () => number) {
  const from = post.status; // 'scheduled' or 'processing'
  // Downloading and sending a video takes a while; start one only with enough of the run left.
  const sendsVideo = !!post.video_path && !(acct.platform === 'instagram' && post.container_id);
  if (sendsVideo && timeLeft() < VIDEO_START_MS) return { outcome: 'waiting_for_next_run', detail: 'not enough time left in this run for a video' };
  if (!(await claim(post.id, from, 'publishing'))) return { outcome: 'skipped_claimed_elsewhere' };
  const uploadTimeout = () => Math.max(10_000, timeLeft() - 12_000);

  if (acct.platform === 'facebook' || acct.platform === 'linkedin') {
    try {
      await prepareMedia(acct, post);
      const video = acct.platform === 'facebook' ? await loadPostVideo(acct, post, 20_000) : null;
      const r = acct.platform === 'facebook' ? await fb.publish(acct, post, video, uploadTimeout()) : await linkedin.publish(acct, post);
      await save(post.id, { status: 'posted', external_id: r.id, permalink: r.permalink, posted_at: new Date().toISOString(), last_error: null });
      return { outcome: 'posted', detail: r.permalink ?? r.id };
    } catch (err) {
      if (err instanceof GraphUnknownOutcome) {
        await save(post.id, { status: 'needs_check', last_error: err.message });
        return { outcome: 'needs_check', detail: err.message };
      }
      return safeFailure(post, 'scheduled', err);
    }
  }

  // Instagram: container, wait, publish.
  let containerId = post.container_id;
  try {
    if (!containerId) {
      await prepareMedia(acct, post);
      const video = await loadPostVideo(acct, post, 20_000);
      const videoSrc = video ? {
        video,
        uploadTimeoutMs: uploadTimeout(),
        // Only if Meta refuses a direct upload: a one-hour private link instead.
        fallbackUrl: async () => {
          const { url, staged } = await stageVideo(post.id, video.bytes, video.type);
          post.staged_paths = [...(post.staged_paths ?? []), staged];
          await save(post.id, { staged_paths: post.staged_paths });
          return url;
        },
      } : null;
      containerId = await ig.createContainer(acct, post, videoSrc);
      await save(post.id, { container_id: containerId });
    }
    const wait = Math.max(0, Math.min(timeLeft() - 20_000, 25_000));
    const state = await ig.waitFinished(containerId, acct.access_token, wait);
    if (state === 'ERROR' || state === 'EXPIRED') {
      // The container is dead; a fresh one is needed on the next try.
      await save(post.id, { container_id: null });
      post.container_id = null;
      throw new GraphError(`Instagram could not process the media (container ${state})`, 400);
    }
    if (state === 'PUBLISHED') {
      // Seen on a resumed row: an earlier run published it but lost the reply.
      await save(post.id, { status: 'needs_check', last_error: 'container already PUBLISHED; find the live post and record its id' });
      return { outcome: 'needs_check', detail: 'container already published' };
    }
    if (state !== 'FINISHED') {
      await save(post.id, { status: 'processing' });
      return { outcome: 'processing', detail: `container ${containerId} ${state}` };
    }
  } catch (err) {
    // Nothing is public before media_publish, so any failure here is safe to retry.
    return safeFailure(post, containerId ? 'processing' : 'scheduled', err);
  }

  try {
    const r = await ig.publishContainer(acct, containerId);
    await save(post.id, { status: 'posted', external_id: r.id, permalink: r.permalink, posted_at: new Date().toISOString(), last_error: null });
    return { outcome: 'posted', detail: r.permalink ?? r.id };
  } catch (err) {
    if (err instanceof GraphUnknownOutcome) {
      await save(post.id, { status: 'needs_check', last_error: err.message });
      return { outcome: 'needs_check', detail: err.message };
    }
    return safeFailure(post, 'processing', err);
  }
}

async function runDelete(acct: SocialAccount, post: SocialPost) {
  if (!post.external_id) {
    await save(post.id, { status: 'delete_failed', last_error: 'no external_id to delete' });
    return { outcome: 'delete_failed', detail: 'no external_id' };
  }
  if (!(await claim(post.id, 'delete_requested', 'deleting'))) return { outcome: 'skipped_claimed_elsewhere' };
  try {
    if (acct.platform === 'instagram') await ig.deleteMedia(acct, post.external_id);
    else if (acct.platform === 'linkedin') await linkedin.deletePost(acct, post.external_id);
    else await fb.deletePost(acct, post.external_id);
    await save(post.id, { status: 'deleted', deleted_at: new Date().toISOString(), last_error: null });
    return { outcome: 'deleted' };
  } catch (err) {
    // A delete is safe to repeat, so an unknown outcome just goes back in the queue (bounded).
    const attempts = (post.attempts ?? 0) + 1;
    const retry = err instanceof GraphUnknownOutcome && attempts < MAX_ATTEMPTS;
    await save(post.id, { status: retry ? 'delete_requested' : 'delete_failed', attempts, last_error: (err as Error).message });
    return { outcome: retry ? 'retry_later' : 'delete_failed', detail: (err as Error).message };
  }
}
