import { graph } from './graph';
import type { SocialAccount, SocialPost } from './types';

/**
 * Facebook Page publishing. The stored token is the System User token; Page
 * actions need a Page token, which we ask Meta for on each run (it is cheap
 * and means nothing extra has to be stored or refreshed).
 */

const pageTokens = new Map<string, string>();
// Keyed by Page and System User token, so pasting a new System User token
// (e.g. with more permissions) takes effect at once, even in a warm function.
const cacheKey = (acct: SocialAccount) => `${acct.account_id}:${acct.access_token.slice(-16)}`;

export async function pageToken(acct: SocialAccount): Promise<string> {
  // Connected through the agency app: the stored token already is the Page token.
  if (acct.token_kind === 'page') return acct.access_token;
  const cached = pageTokens.get(cacheKey(acct));
  if (cached) return cached;
  const r = await graph('GET', acct.account_id, acct.access_token, { fields: 'access_token,name' });
  if (!r.access_token) {
    throw new Error(`No Page token returned for Page ${acct.account_id}: the System User needs this Page assigned with full control`);
  }
  pageTokens.set(cacheKey(acct), r.access_token);
  return r.access_token;
}

async function unpublishedPhoto(page: string, token: string, url: string): Promise<string> {
  const r = await graph('POST', `${page}/photos`, token, { url, published: false });
  return r.id;
}

/**
 * Every call in here except the last one creates nothing public, so a
 * failure before the final call is safe to retry. The final call is the one
 * that publishes.
 */
export async function publish(acct: SocialAccount, post: SocialPost): Promise<{ id: string; permalink: string | null }> {
  const page = acct.account_id;
  const token = await pageToken(acct);
  const media = post.media_urls ?? [];
  const message = post.caption ?? undefined;
  let postId: string;

  switch (post.kind) {
    case 'text': {
      if (!message && !post.link) throw new Error('text post needs a caption or link');
      const r = await graph('POST', `${page}/feed`, token, { message, link: post.link ?? undefined }, 45_000);
      postId = r.id;
      break;
    }
    case 'image': {
      if (media.length !== 1) throw new Error('image post needs exactly 1 media_url');
      const r = await graph('POST', `${page}/photos`, token, { url: media[0], message, published: true }, 45_000);
      postId = r.post_id ?? r.id;
      break;
    }
    case 'carousel': {
      if (media.length < 2) throw new Error('multi-photo post needs at least 2 media_urls');
      const ids: string[] = [];
      for (const url of media) ids.push(await unpublishedPhoto(page, token, url));
      const params: Record<string, string | undefined> = { message };
      ids.forEach((id, i) => (params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })));
      const r = await graph('POST', `${page}/feed`, token, params, 45_000);
      postId = r.id;
      break;
    }
    case 'story': {
      if (post.video_url) throw new Error('Facebook video stories are not supported yet; post this one by hand');
      if (!media[0]) throw new Error('story needs a media_url');
      const photoId = await unpublishedPhoto(page, token, media[0]);
      const r = await graph('POST', `${page}/photo_stories`, token, { photo_id: photoId }, 45_000);
      postId = r.post_id ?? r.id;
      break;
    }
    default:
      throw new Error(`Facebook publishing of "${post.kind}" is not supported yet; post this one by hand`);
  }

  let permalink: string | null = null;
  try {
    const p = await graph('GET', postId, token, { fields: 'permalink_url' });
    permalink = p.permalink_url ?? null;
  } catch {
    /* nice to have */
  }
  return { id: postId, permalink };
}

export async function deletePost(acct: SocialAccount, postId: string): Promise<void> {
  const token = await pageToken(acct);
  await graph('DELETE', postId, token);
}

export async function checkAccount(acct: SocialAccount) {
  if (acct.token_kind === 'page') {
    const r = await graph('GET', acct.account_id, acct.access_token, { fields: 'name' });
    return { name: r.name as string, quota: { used: null, total: null } };
  }
  const r = await graph('GET', acct.account_id, acct.access_token, { fields: 'name,access_token' });
  if (!r.access_token) throw new Error('Page found but no Page token: System User lacks full control of this Page');
  pageTokens.set(cacheKey(acct), r.access_token);
  return { name: r.name as string, quota: { used: null, total: null } };
}

export async function recentPosts(acct: SocialAccount, limit = 25) {
  const token = await pageToken(acct);
  const r = await graph('GET', `${acct.account_id}/published_posts`, token, {
    fields: 'id,message,permalink_url,created_time',
    limit,
  });
  return (r.data ?? []).map((p: any) => ({
    external_id: p.id as string,
    kind: 'post',
    caption: (p.message ?? null) as string | null,
    permalink: (p.permalink_url ?? null) as string | null,
    published_at: p.created_time as string,
  }));
}
