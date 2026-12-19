import { getSupabase } from '../supabase';
import { DRIVE_PREFIX, downloadDriveFile } from './drive';

/**
 * Images straight from the Candiotes Group Nextcloud, so a post no longer
 * needs its picture uploaded somewhere public (Shopify Files) first.
 *
 * - When a post is queued, it names files in the client's content folder
 *   (social_media_roots.root) and we record each file's ETag: the version
 *   the owner approved.
 * - When the post is due, the app reads each file from Nextcloud, refuses it
 *   if it changed since approval, copies it into the private storage bucket
 *   and hands Meta / LinkedIn a signed link that works for one hour.
 * - Once the post is done (posted or failed for good) the copies are removed.
 *
 * Nextcloud is read with a dedicated read-only user and an app password
 * (NEXTCLOUD_URL, NEXTCLOUD_USER, NEXTCLOUD_APP_PASSWORD). Nothing in
 * Nextcloud is ever shared publicly.
 *
 * Pictures can also come from the client's Google Drive posts folder (see
 * drive.ts); those are stored as "drive:<file id>" and staged the same way.
 */

export const MEDIA_BUCKET = 'social-media';
const SIGNED_URL_SECONDS = 60 * 60;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_TYPES = ['image/jpeg', 'image/png'];
/** Reels and video stories from Drive. Meta's own limits are higher; 50 MB keeps a posting run inside its time budget. */
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime'];

/** Something went wrong with a picture. status < 500 means retrying won't help. */
export class MediaError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'MediaError';
  }
}

interface NextcloudConfig { base: string; user: string; auth: string }

function nextcloud(): NextcloudConfig {
  const url = process.env.NEXTCLOUD_URL?.trim();
  const user = process.env.NEXTCLOUD_USER?.trim();
  const pass = process.env.NEXTCLOUD_APP_PASSWORD?.trim();
  if (!url || !user || !pass) throw new MediaError('Nextcloud is not set up: NEXTCLOUD_URL, NEXTCLOUD_USER and NEXTCLOUD_APP_PASSWORD are needed', 400);
  let origin: string;
  try { origin = new URL(url).origin; } catch { throw new MediaError('NEXTCLOUD_URL is not a valid URL', 400); }
  return {
    base: `${origin}/remote.php/dav/files/${encodeURIComponent(user)}`,
    user,
    auth: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'),
  };
}

const cleanEtag = (s: string | null | undefined) => (s ?? '').replace(/&quot;/g, '"').replace(/^W\//, '').replace(/"/g, '').trim();

/** The client's content folder in the publisher user's Nextcloud files, e.g. "belora/content". */
export async function contentRoot(slug: string): Promise<string> {
  const { data, error } = await getSupabase().from('social_media_roots').select('root').eq('client_slug', slug).maybeSingle();
  if (error) throw new Error(`load social_media_roots: ${error.message}`);
  if (!data?.root) throw new MediaError(`No Nextcloud content folder is set for ${slug} (social_media_roots)`, 400);
  return String(data.root).replace(/^\/+|\/+$/g, '');
}

/**
 * Checks a path given by an agent and returns it relative to the publisher
 * user's files. Only files inside the client's content folder are allowed.
 */
export function resolvePath(root: string, path: string): string {
  const parts = String(path).replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) throw new MediaError(`"${path}" is not a valid file path`, 400);
  const rel = parts.join('/');
  const full = rel === root || rel.startsWith(root + '/') ? rel : `${root}/${rel}`;
  if (!full.startsWith(root + '/')) throw new MediaError(`"${path}" is outside this business's content folder`, 400);
  return full;
}

const davUrl = (nc: NextcloudConfig, full: string) => `${nc.base}/${full.split('/').map(encodeURIComponent).join('/')}`;

export interface FileInfo { path: string; etag: string; type: string; size: number; name?: string }

/** Looks a file up without downloading it (used when a post is queued). */
export async function statFile(full: string): Promise<FileInfo> {
  const nc = nextcloud();
  let res: Response;
  try {
    res = await fetch(davUrl(nc, full), {
      method: 'PROPFIND',
      headers: { Authorization: nc.auth, Depth: '0', 'Content-Type': 'application/xml' },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontenttype/><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new MediaError(`Nextcloud could not be reached: ${(err as Error).message}`, 503);
  }
  if (res.status === 404) throw new MediaError(`${full} was not found in Nextcloud`, 400);
  if (res.status === 401 || res.status === 403) throw new MediaError('Nextcloud refused the publisher sign-in (check NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD and the folder share)', 400);
  if (res.status !== 207) throw new MediaError(`Nextcloud answered HTTP ${res.status} for ${full}`, res.status >= 500 ? 503 : 400);
  const xml = await res.text();
  const pick = (tag: string) => xml.match(new RegExp(`<[^>]*:?${tag}[^>]*>([^<]*)</`, 'i'))?.[1] ?? '';
  if (/<[^>]*collection/i.test(xml)) throw new MediaError(`${full} is a folder, not a picture`, 400);
  const info = { path: full, etag: cleanEtag(pick('getetag')), type: pick('getcontenttype').split(';')[0].trim().toLowerCase(), size: Number(pick('getcontentlength')) || 0 };
  if (!IMAGE_TYPES.includes(info.type)) throw new MediaError(`${full} is ${info.type || 'an unknown type'}; posts take JPEG or PNG pictures`, 400);
  if (info.size > MAX_IMAGE_BYTES) throw new MediaError(`${full} is over 8 MB`, 400);
  if (!info.etag) throw new MediaError(`Nextcloud gave no version (ETag) for ${full}`, 503);
  return info;
}

async function download(full: string, approvedEtag: string): Promise<{ bytes: ArrayBuffer; type: string }> {
  const nc = nextcloud();
  let res: Response;
  try {
    res = await fetch(davUrl(nc, full), { headers: { Authorization: nc.auth }, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new MediaError(`Nextcloud could not be reached: ${(err as Error).message}`, 503);
  }
  if (res.status === 404) throw new MediaError(`${full} is no longer in Nextcloud`, 400);
  if (!res.ok) throw new MediaError(`Nextcloud answered HTTP ${res.status} for ${full}`, res.status >= 500 ? 503 : 400);
  if (cleanEtag(res.headers.get('etag')) !== cleanEtag(approvedEtag)) {
    throw new MediaError(`${full} changed after it was approved; get the new version approved and queue it again`, 409);
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.includes(type)) throw new MediaError(`${full} is ${type}; posts take JPEG or PNG pictures`, 400);
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new MediaError(`${full} is over 8 MB`, 400);
  return { bytes, type };
}

/**
 * Copies a post's approved pictures (Nextcloud paths or "drive:<id>") into
 * the private bucket and returns one-hour signed links, in the same order.
 * Creates nothing public on any social network, so a failure here is safe
 * to retry.
 */
export async function stageMedia(slug: string, postId: string, paths: string[], etags: string[]): Promise<{ urls: string[]; staged: string[] }> {
  if (paths.length !== etags.length) throw new MediaError('media_paths and media_etags do not match', 400);
  const store = getSupabase().storage.from(MEDIA_BUCKET);
  const urls: string[] = [];
  const staged: string[] = [];
  for (let i = 0; i < paths.length; i++) {
    const { bytes, type } = paths[i].startsWith(DRIVE_PREFIX)
      ? await downloadDriveFile(slug, paths[i], etags[i])
      : await download(paths[i], etags[i]);
    const object = `${postId}/${i}.${type === 'image/png' ? 'png' : 'jpg'}`;
    const up = await store.upload(object, bytes, { contentType: type, upsert: true });
    if (up.error) throw new MediaError(`storage upload: ${up.error.message}`, 503);
    staged.push(object);
    const signed = await store.createSignedUrl(object, SIGNED_URL_SECONDS);
    if (signed.error || !signed.data?.signedUrl) throw new MediaError(`storage signed link: ${signed.error?.message ?? 'none returned'}`, 503);
    urls.push(signed.data.signedUrl);
  }
  return { urls, staged };
}

/**
 * Fallback for an Instagram video when Meta refuses a direct upload: puts the
 * approved video bytes in the private bucket and returns a one-hour link.
 */
export async function stageVideo(postId: string, bytes: ArrayBuffer, type: string): Promise<{ url: string; staged: string }> {
  const store = getSupabase().storage.from(MEDIA_BUCKET);
  const object = `${postId}/video.${type === 'video/quicktime' ? 'mov' : 'mp4'}`;
  const up = await store.upload(object, bytes, { contentType: type, upsert: true });
  if (up.error) throw new MediaError(`storage upload: ${up.error.message}`, 503);
  const signed = await store.createSignedUrl(object, SIGNED_URL_SECONDS);
  if (signed.error || !signed.data?.signedUrl) throw new MediaError(`storage signed link: ${signed.error?.message ?? 'none returned'}`, 503);
  return { url: signed.data.signedUrl, staged: object };
}

/** Removes a post's copies from the bucket. Best effort: a leftover is swept later. */
export async function removeStaged(objects: string[] | null | undefined): Promise<boolean> {
  if (!objects?.length) return true;
  const { error } = await getSupabase().storage.from(MEDIA_BUCKET).remove(objects);
  if (error) {
    console.error('remove staged media', error);
    return false;
  }
  return true;
}
