import type { SocialAccount, SocialPost } from '../social/types';
import { li, LinkedInError, restliQuery, uploadBytes, urnId, urnKey } from './api';
import { accessTokenFor, whoAmI } from './tokens';

/**
 * LinkedIn posting for the social publisher. A LinkedIn social_accounts row
 * has account_id = the author URN (urn:li:organization:<id> for a Page,
 * urn:li:person:<id> for a member) and linkedin_connection_id = whose
 * sign-in we post with.
 *
 * Kinds: text (caption, optional link shown as an article card), image
 * (1 picture), carousel (2-20 pictures, a LinkedIn multi-image post).
 */

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export async function tokenFor(acct: SocialAccount): Promise<string> {
  if (!acct.linkedin_connection_id) throw new LinkedInError('This LinkedIn account has no sign-in linked. Run linkedin_connect.', 401);
  return accessTokenFor(acct.linkedin_connection_id);
}

export const permalinkFor = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

/** Copies a public image into LinkedIn and returns its urn:li:image id. Nothing goes public. */
export async function uploadImage(owner: string, token: string, url: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new LinkedInError(`could not download ${url}: ${(err as Error).message}`, 503);
  }
  if (!res.ok) throw new LinkedInError(`could not download ${url}: HTTP ${res.status}`, 400);
  const type = res.headers.get('content-type') ?? 'image/jpeg';
  if (!/^image\/(jpeg|png|gif)/.test(type)) throw new LinkedInError(`${url} is ${type}; LinkedIn takes JPEG, PNG or GIF`, 400);
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new LinkedInError(`${url} is over 8 MB`, 400);

  const init = await li('POST', '/images', token, {
    query: 'action=initializeUpload',
    body: { initializeUploadRequest: { owner } },
  });
  const { uploadUrl, image } = init.data?.value ?? {};
  if (!uploadUrl || !image) throw new LinkedInError('LinkedIn did not return an upload URL', 502);
  await uploadBytes(uploadUrl, token, bytes, type);
  return image as string;
}

export async function publish(acct: SocialAccount, post: SocialPost): Promise<{ id: string; permalink: string | null }> {
  const token = await tokenFor(acct);
  const author = acct.account_id;
  const media = post.media_urls ?? [];

  let content: unknown;
  if (post.kind === 'image') {
    content = { media: { id: await uploadImage(author, token, media[0]) } };
  } else if (post.kind === 'carousel') {
    const ids = [];
    for (const url of media) ids.push({ id: await uploadImage(author, token, url) });
    content = { multiImage: { images: ids } };
  } else if (post.kind === 'text') {
    content = post.link ? { article: { source: post.link, title: post.link } } : undefined;
  } else {
    throw new LinkedInError(`LinkedIn does not take "${post.kind}" posts from this app`, 400);
  }

  // From here on the post may go public: an unknown outcome becomes needs_check in the runner.
  const r = await li('POST', '/posts', token, {
    body: {
      author,
      commentary: escapeCommentary(post.caption ?? ''),
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(content ? { content } : {}),
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    },
    timeoutMs: 30_000,
  });
  const id = r.createdId;
  if (!id) throw new LinkedInError('LinkedIn accepted the post but returned no id; check the Page', 502);
  return { id, permalink: permalinkFor(id) };
}

/**
 * LinkedIn's "little text" format treats some characters as markup; a bare
 * one makes the API cut the text off. Escape them so captions appear as
 * written, and turn #words into real (clickable) LinkedIn hashtags.
 */
export function escapeCommentary(s: string): string {
  const esc = (t: string) => t.replace(/[\\|{}@\[\]()<>#*_~]/g, (c) => `\\${c}`);
  const out: string[] = [];
  let last = 0;
  for (const m of s.matchAll(/(^|\s)#([\p{L}\p{N}_]+)/gu)) {
    const start = m.index! + m[1].length;
    out.push(esc(s.slice(last, start)), `{hashtag|\\#|${esc(m[2])}}`);
    last = start + 1 + m[2].length;
  }
  out.push(esc(s.slice(last)));
  return out.join('');
}

export async function deletePost(acct: SocialAccount, urn: string): Promise<void> {
  const token = await tokenFor(acct);
  try {
    await li('DELETE', `/posts/${urnKey(urn)}`, token);
  } catch (err) {
    // Already gone counts as deleted.
    if (err instanceof LinkedInError && err.status === 404) return;
    throw err;
  }
}

export async function checkAccount(acct: SocialAccount): Promise<{ name: string; quota: { used: null; total: null } }> {
  const token = await tokenFor(acct);
  if (acct.account_id.startsWith('urn:li:person:')) {
    const me = await whoAmI(token);
    return { name: me.name ?? me.sub, quota: { used: null, total: null } };
  }
  const r = await li('GET', `/organizations/${urnId(acct.account_id)}`, token);
  return { name: r.data?.localizedName ?? acct.account_id, quota: { used: null, total: null } };
}

/** Latest posts on a Page (needs r_organization_social). Members' own feeds can't be read without a restricted scope. */
export async function recentPosts(acct: SocialAccount, limit = 25) {
  if (!acct.account_id.startsWith('urn:li:organization:')) return [];
  const token = await tokenFor(acct);
  const r = await li('GET', '/posts', token, {
    query: `${restliQuery({ q: 'author', author: acct.account_id, count: limit, sortBy: 'LAST_MODIFIED' })}`,
  });
  return ((r.data?.elements ?? []) as any[])
    .filter((p) => p.lifecycleState === 'PUBLISHED')
    .map((p) => ({
      external_id: p.id as string,
      kind: p.content?.multiImage ? 'carousel' : p.content?.media ? 'media' : p.content?.article ? 'article' : 'text',
      caption: (p.commentary ?? null) as string | null,
      permalink: permalinkFor(p.id),
      published_at: new Date(p.publishedAt ?? p.createdAt ?? Date.now()).toISOString(),
    }));
}
