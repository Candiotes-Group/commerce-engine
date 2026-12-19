import { createHash, createSign } from 'node:crypto';
import { getSupabase } from '../supabase';
import { MediaError, IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, VIDEO_TYPES, type FileInfo } from './media';
import { GoogleAuthError, keylessAccessToken, keylessConfig } from './google-auth';

/**
 * Pictures from Google Drive, for posts whose pictures were saved to a Drive
 * folder (the content workflow can save there; it can't reach Nextcloud or
 * this app directly).
 *
 * - The app signs in as a Google service account that has only been given
 *   view access to each client's posts folder (drive.readonly scope). Nothing
 *   in Drive is ever shared publicly. Preferred: keyless sign-in through
 *   Vercel OIDC and a Google workload identity pool (google-auth.ts, GCP_*
 *   settings). Fallback: a JSON key in GOOGLE_SERVICE_ACCOUNT_JSON.
 * - A post names Drive files by id. When it is queued we check the file sits
 *   in the client's folder (social_media_roots.drive_folder_id, directly or in
 *   a subfolder) and record its MD5 checksum: the version that was approved.
 * - When it is due we check the folder again, download the file and refuse it
 *   unless its bytes still hash to that checksum. That also covers a post
 *   that was put in the queue without going through schedule_post.
 *
 * In social_posts.media_paths a Drive picture is stored as "drive:<file id>",
 * and its checksum goes in media_etags. A Drive video (reel or video story)
 * goes in video_path / video_etag the same way.
 */

/** What a file is used as: a picture (JPEG/PNG, 8 MB) or a video (MP4/MOV, 50 MB). */
export type DriveUse = 'image' | 'video';

export const DRIVE_PREFIX = 'drive:';
const API = 'https://www.googleapis.com/drive/v3/files';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const MAX_FOLDER_DEPTH = 5;

interface ServiceAccount { client_email: string; private_key: string; token_uri?: string }

function serviceAccount(): ServiceAccount {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) throw new MediaError('Google Drive is not set up: set the GCP_* keyless settings (or GOOGLE_SERVICE_ACCOUNT_JSON)', 400);
  let sa: ServiceAccount;
  try { sa = JSON.parse(raw); } catch { throw new MediaError('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (paste the whole key file)', 400); }
  if (!sa?.client_email || !sa?.private_key) throw new MediaError('GOOGLE_SERVICE_ACCOUNT_JSON has no client_email or private_key', 400);
  return sa;
}

let cached: { token: string; expires: number } | null = null;
const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/** A short-lived read-only Drive token for the service account: keyless if set up, else a signed JWT grant. */
async function accessToken(): Promise<string> {
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  let keyless;
  try { keyless = keylessConfig(); } catch (err) { throw new MediaError((err as Error).message, 400); }
  if (keyless) {
    try {
      cached = await keylessAccessToken(keyless, [SCOPE]);
    } catch (err) {
      if (err instanceof GoogleAuthError) throw new MediaError(err.message, err.status);
      throw new MediaError(`Google keyless sign-in failed: ${(err as Error).message}`, 503);
    }
    return cached.token;
  }
  const sa = serviceAccount();
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 }))}`;
  let signature: string;
  try { signature = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url'); } catch {
    throw new MediaError('The private_key in GOOGLE_SERVICE_ACCOUNT_JSON could not be used', 400);
  }
  let res: Response;
  try {
    res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new MediaError(`Google sign-in could not be reached: ${(err as Error).message}`, 503);
  }
  const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !body.access_token) {
    throw new MediaError(`Google refused the service account sign-in (${body.error ?? `HTTP ${res.status}`}); check GOOGLE_SERVICE_ACCOUNT_JSON`, res.status >= 500 ? 503 : 400);
  }
  cached = { token: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return cached.token;
}

async function driveGet(url: string, what: string, timeoutMs = 15_000): Promise<Response> {
  const token = await accessToken();
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new MediaError(`Google Drive could not be reached: ${(err as Error).message}`, 503);
  }
  if (res.status === 404) throw new MediaError(`${what} was not found in Google Drive, or is not shared with the app's service account`, 400);
  if (res.status === 401 || res.status === 403) {
    const reason = await res.text().catch(() => '');
    // Rate limits come back as 403 too; those are worth retrying.
    if (/rateLimitExceeded|userRateLimitExceeded/.test(reason)) throw new MediaError('Google Drive rate limit; will retry', 503);
    throw new MediaError(`Google Drive refused access to ${what} (share the folder with the service account as Viewer)`, 400);
  }
  if (res.status === 429) throw new MediaError('Google Drive rate limit; will retry', 503);
  if (!res.ok) throw new MediaError(`Google Drive answered HTTP ${res.status} for ${what}`, res.status >= 500 ? 503 : 400);
  return res;
}

interface DriveMeta { id: string; name?: string; mimeType?: string; size?: string; md5Checksum?: string; parents?: string[]; trashed?: boolean; modifiedTime?: string }

async function meta(id: string, fields: string): Promise<DriveMeta> {
  const res = await driveGet(`${API}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`, `Drive file ${id}`);
  return res.json() as Promise<DriveMeta>;
}

/** The client's Drive posts folder id. */
export async function driveFolder(slug: string): Promise<string> {
  const { data, error } = await getSupabase().from('social_media_roots').select('drive_folder_id').eq('client_slug', slug).maybeSingle();
  if (error) throw new Error(`load social_media_roots: ${error.message}`);
  if (!data?.drive_folder_id) throw new MediaError(`No Google Drive posts folder is set for ${slug} (social_media_roots.drive_folder_id)`, 400);
  return String(data.drive_folder_id);
}

/** Accepts a bare Drive file id or a Drive file link, and returns the id. */
export function driveFileId(input: string): string {
  const s = String(input).trim();
  const fromLink = s.match(/\/d\/([A-Za-z0-9_-]{10,})/)?.[1] ?? s.match(/[?&]id=([A-Za-z0-9_-]{10,})/)?.[1];
  const id = fromLink ?? (s.startsWith(DRIVE_PREFIX) ? s.slice(DRIVE_PREFIX.length) : s);
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new MediaError(`"${input}" is not a Google Drive file id or link`, 400);
  return id;
}

/** True if the file is in the folder, directly or in a subfolder a few levels down. */
async function insideFolder(file: DriveMeta, folderId: string): Promise<boolean> {
  let level = file.parents ?? [];
  for (let depth = 0; depth < MAX_FOLDER_DEPTH && level.length; depth++) {
    if (level.includes(folderId)) return true;
    const next: string[] = [];
    for (const p of level) {
      try {
        next.push(...((await meta(p, 'parents')).parents ?? []));
      } catch (err) {
        // A parent the service account can't see is above the shared folder.
        if (err instanceof MediaError && err.status < 500) continue;
        throw err;
      }
    }
    level = next;
  }
  return false;
}

/** Looks a Drive picture or video up without downloading it (used when a post is queued or approved). */
export async function statDriveFile(slug: string, input: string, use: DriveUse = 'image'): Promise<FileInfo> {
  const id = driveFileId(input);
  const [folderId, file] = await Promise.all([driveFolder(slug), meta(id, 'id,name,mimeType,size,md5Checksum,parents,trashed')]);
  const label = file.name ? `${file.name} (${id})` : id;
  if (file.trashed) throw new MediaError(`${label} is in the Drive trash`, 400);
  if (!(await insideFolder(file, folderId))) throw new MediaError(`${label} is not in this business's Drive posts folder`, 400);
  const type = (file.mimeType ?? '').toLowerCase();
  const size = Number(file.size) || 0;
  if (use === 'video') {
    if (!VIDEO_TYPES.includes(type)) throw new MediaError(`${label} is ${type || 'an unknown type'}; reels and video stories take MP4 or MOV videos`, 400);
    if (size > MAX_VIDEO_BYTES) throw new MediaError(`${label} is over 50 MB`, 400);
  } else {
    if (!IMAGE_TYPES.includes(type)) throw new MediaError(`${label} is ${type || 'an unknown type'}; posts take JPEG or PNG pictures`, 400);
    if (size > MAX_IMAGE_BYTES) throw new MediaError(`${label} is over 8 MB`, 400);
  }
  if (!file.md5Checksum) throw new MediaError(`Google Drive gave no checksum for ${label}`, 503);
  return { path: DRIVE_PREFIX + id, etag: file.md5Checksum.toLowerCase(), type, size, name: file.name };
}

/**
 * Downloads an approved Drive picture or video at post time. Refuses it if it
 * left the client's folder or its bytes no longer match the approved checksum.
 */
export async function downloadDriveFile(slug: string, stored: string, approvedMd5: string, use: DriveUse = 'image', timeoutMs = 30_000): Promise<{ bytes: ArrayBuffer; type: string; name?: string }> {
  const info = await statDriveFile(slug, stored, use);
  if (info.etag !== String(approvedMd5).toLowerCase()) {
    throw new MediaError(`${info.name ?? info.path} changed after it was approved; get the new version approved and queue it again`, 409);
  }
  const id = info.path.slice(DRIVE_PREFIX.length);
  const res = await driveGet(`${API}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, `Drive file ${id}`, timeoutMs);
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > (use === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES)) throw new MediaError(`${info.name ?? id} is over ${use === 'video' ? 50 : 8} MB`, 400);
  // Check the bytes themselves, so a change between the two calls is caught too.
  if (createHash('md5').update(Buffer.from(bytes)).digest('hex') !== info.etag) {
    throw new MediaError(`${info.name ?? id} changed after it was approved; get the new version approved and queue it again`, 409);
  }
  return { bytes, type: info.type, name: info.name };
}

export interface DriveEntry { id: string; name: string; mimeType: string; md5?: string; size: number; modifiedTime?: string; parent: string }
const FOLDER_TYPE = 'application/vnd.google-apps.folder';

/** Lists what is directly inside one or more Drive folders (not trashed), following pages. */
export async function listChildren(folderIds: string[], extraQuery = ''): Promise<DriveEntry[]> {
  const out: DriveEntry[] = [];
  for (let i = 0; i < folderIds.length; i += 20) {
    const group = folderIds.slice(i, i + 20).filter((f) => /^[A-Za-z0-9_-]{10,}$/.test(f));
    if (!group.length) continue;
    const q = `(${group.map((f) => `'${f}' in parents`).join(' or ')}) and trashed = false${extraQuery ? ` and ${extraQuery}` : ''}`;
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
      const url = `${API}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent('nextPageToken,files(id,name,mimeType,md5Checksum,size,modifiedTime,parents)')}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const body = await (await driveGet(url, 'a Drive folder listing')).json() as { nextPageToken?: string; files?: DriveMeta[] };
      for (const f of body.files ?? []) {
        out.push({ id: f.id, name: f.name ?? '', mimeType: (f.mimeType ?? '').toLowerCase(), md5: f.md5Checksum?.toLowerCase(), size: Number(f.size) || 0, modifiedTime: f.modifiedTime, parent: (f.parents ?? []).find((p) => group.includes(p)) ?? '' });
      }
      if (!body.nextPageToken) break;
      pageToken = body.nextPageToken;
    }
  }
  return out;
}

export const isFolder = (e: DriveEntry) => e.mimeType === FOLDER_TYPE;

/** A file's current checksum (one call, no folder check): used when a post is approved on the approval page. */
export async function driveMd5(input: string): Promise<{ md5: string | null; trashed: boolean; name?: string }> {
  const f = await meta(driveFileId(input), 'id,name,md5Checksum,trashed');
  return { md5: f.md5Checksum?.toLowerCase() ?? null, trashed: !!f.trashed, name: f.name };
}

/** Reads a small text file (a weekly plan) by id. */
export async function readDriveText(id: string, maxBytes = 256 * 1024): Promise<{ text: string; md5: string }> {
  const res = await driveGet(`${API}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, `Drive file ${id}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new MediaError(`Drive file ${id} is too large for a plan file`, 400);
  return { text: buf.toString('utf8'), md5: createHash('md5').update(buf).digest('hex') };
}

/**
 * Streams part of a Drive file for the approval page's previews. Passes the
 * browser's Range on (capped), so videos play in Safari and stay under the
 * size limit of one response.
 */
export async function driveRange(id: string, range: { start: number; end: number } | null): Promise<Response> {
  const token = await accessToken();
  let res: Response;
  try {
    res = await fetch(`${API}/${encodeURIComponent(driveFileId(id))}?alt=media&supportsAllDrives=true`, {
      headers: { Authorization: `Bearer ${token}`, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new MediaError(`Google Drive could not be reached: ${(err as Error).message}`, 503);
  }
  if (!res.ok && res.status !== 206) throw new MediaError(`Google Drive answered HTTP ${res.status}`, res.status >= 500 ? 503 : 400);
  return res;
}

/** For tests only. */
export function _resetDriveTokenCache() { cached = null; }
