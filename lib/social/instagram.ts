import { graph, sleep, GraphError, GRAPH_VERSION } from './graph';
import { ruploadVideo, type VideoBytes } from './video';
import type { SocialAccount, SocialPost } from './types';

/**
 * Instagram publishing is two steps: create a media container, wait until
 * Meta has fetched and processed the media (status_code FINISHED), then
 * publish it. Videos can take minutes, longer than one serverless call, so
 * the container id is saved and a later run carries on from there.
 *
 * A reel or video story whose video is in Drive is sent as bytes through a
 * resumable upload session, so no public link is needed. If Meta refuses that
 * kind of upload for this account, fallbackUrl (a one-hour private link) is
 * used instead.
 */

export interface VideoSource { video: VideoBytes; fallbackUrl: () => Promise<string>; uploadTimeoutMs: number }

async function videoContainer(acct: SocialAccount, params: Record<string, string | boolean | undefined>, src: VideoSource): Promise<string> {
  const ig = acct.account_id;
  const t = acct.access_token;
  let session: { id: string; uri?: string };
  try {
    session = await graph('POST', `${ig}/media`, t, { ...params, upload_type: 'resumable' });
  } catch (err) {
    if (err instanceof GraphError && err.status >= 400 && err.status < 500) {
      const url = await src.fallbackUrl();
      const r = await graph('POST', `${ig}/media`, t, { ...params, video_url: url });
      return r.id;
    }
    throw err;
  }
  const uploadUrl = session.uri && /^https:\/\/rupload\.facebook\.com\//.test(session.uri)
    ? session.uri
    : `https://rupload.facebook.com/ig-api-upload/${GRAPH_VERSION}/${session.id}`;
  await ruploadVideo(uploadUrl, t, { bytes: src.video.bytes }, src.uploadTimeoutMs);
  return session.id;
}

const isVideo = (url: string) => /\.(mp4|mov)(\?|$)/i.test(url);

export async function createContainer(acct: SocialAccount, post: SocialPost, videoSrc: VideoSource | null = null): Promise<string> {
  const ig = acct.account_id;
  const t = acct.access_token;
  const media = post.media_urls ?? [];
  const caption = post.caption ?? undefined;

  switch (post.kind) {
    case 'image': {
      if (media.length !== 1) throw new Error('image post needs exactly 1 media_url');
      const r = await graph('POST', `${ig}/media`, t, { image_url: media[0], caption });
      return r.id;
    }
    case 'carousel': {
      if (media.length < 2 || media.length > 10) throw new Error('carousel needs 2 to 10 media_urls');
      const children: string[] = [];
      for (const url of media) {
        const r = await graph('POST', `${ig}/media`, t, isVideo(url)
          ? { media_type: 'VIDEO', video_url: url, is_carousel_item: true }
          : { image_url: url, is_carousel_item: true });
        children.push(r.id);
      }
      // Child containers must be FINISHED before the parent can be created.
      for (const id of children) await waitFinished(id, t, 25_000, true);
      const r = await graph('POST', `${ig}/media`, t, {
        media_type: 'CAROUSEL',
        children: children.join(','),
        caption,
      });
      return r.id;
    }
    case 'story': {
      if (videoSrc) return videoContainer(acct, { media_type: 'STORIES' }, videoSrc);
      const url = post.video_url ?? media[0];
      if (!url) throw new Error('story needs a media_url or video_url');
      const r = await graph('POST', `${ig}/media`, t, isVideo(url) || post.video_url
        ? { media_type: 'STORIES', video_url: url }
        : { media_type: 'STORIES', image_url: url });
      return r.id;
    }
    case 'reel': {
      if (videoSrc) return videoContainer(acct, { media_type: 'REELS', caption, share_to_feed: true }, videoSrc);
      if (!post.video_url) throw new Error('reel needs a video_url or a Drive video');
      const r = await graph('POST', `${ig}/media`, t, {
        media_type: 'REELS',
        video_url: post.video_url,
        caption,
        share_to_feed: true,
      });
      return r.id;
    }
    default:
      throw new Error(`Instagram does not support kind "${post.kind}"`);
  }
}

export type ContainerState = 'FINISHED' | 'IN_PROGRESS' | 'ERROR' | 'EXPIRED' | 'PUBLISHED';

export async function containerStatus(id: string, token: string): Promise<{ code: ContainerState; detail?: string }> {
  const r = await graph('GET', id, token, { fields: 'status_code,status' });
  return { code: r.status_code, detail: r.status };
}

/**
 * Polls a container for up to maxMs. Returns the last state seen. With
 * strict=true an ERROR/EXPIRED state or a timeout throws instead.
 */
export async function waitFinished(id: string, token: string, maxMs: number, strict = false): Promise<ContainerState> {
  const start = Date.now();
  let delay = 1500;
  for (;;) {
    const s = await containerStatus(id, token);
    if (s.code === 'FINISHED' || s.code === 'PUBLISHED') return s.code;
    if (s.code === 'ERROR' || s.code === 'EXPIRED') {
      if (strict) throw new GraphError(`container ${id} ${s.code}: ${s.detail ?? ''}`, 400);
      return s.code;
    }
    if (Date.now() - start + delay > maxMs) {
      if (strict) throw new GraphError(`container ${id} still ${s.code} after ${maxMs}ms`, 408);
      return s.code;
    }
    await sleep(delay);
    delay = Math.min(delay * 1.5, 5000);
  }
}

/** The step that makes a post public. Only call once per container. */
export async function publishContainer(acct: SocialAccount, containerId: string): Promise<{ id: string; permalink: string | null }> {
  const r = await graph('POST', `${acct.account_id}/media_publish`, acct.access_token, { creation_id: containerId }, 45_000);
  let permalink: string | null = null;
  try {
    const m = await graph('GET', r.id, acct.access_token, { fields: 'permalink' });
    permalink = m.permalink ?? null;
  } catch {
    /* permalink is nice to have; the post is live either way */
  }
  return { id: r.id, permalink };
}

/** Needs instagram_manage_contents. Carousels: pass the album id, not a child. */
export async function deleteMedia(acct: SocialAccount, mediaId: string): Promise<void> {
  await graph('DELETE', mediaId, acct.access_token);
}

export async function checkAccount(acct: SocialAccount) {
  const info = await graph('GET', acct.account_id, acct.access_token, { fields: 'id,username,media_count' });
  let quota: { used: number | null; total: number | null } = { used: null, total: null };
  try {
    const q = await graph('GET', `${acct.account_id}/content_publishing_limit`, acct.access_token, { fields: 'quota_usage,config' });
    const row = q.data?.[0];
    quota = { used: row?.quota_usage ?? null, total: row?.config?.quota_total ?? null };
  } catch {
    /* quota is informational */
  }
  return { name: `@${info.username}`, quota };
}

export async function recentMedia(acct: SocialAccount, limit = 25) {
  const r = await graph('GET', `${acct.account_id}/media`, acct.access_token, {
    fields: 'id,caption,media_type,media_product_type,permalink,timestamp',
    limit,
  });
  return (r.data ?? []).map((m: any) => ({
    external_id: m.id as string,
    kind: (m.media_product_type === 'REELS' ? 'reel' : m.media_type === 'CAROUSEL_ALBUM' ? 'carousel' : String(m.media_type).toLowerCase()) as string,
    caption: (m.caption ?? null) as string | null,
    permalink: (m.permalink ?? null) as string | null,
    published_at: m.timestamp as string,
  }));
}
