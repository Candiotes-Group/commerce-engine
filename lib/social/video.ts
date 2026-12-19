import { GraphError } from './graph';
import { downloadDriveFile } from './drive';
import type { SocialAccount, SocialPost } from './types';

/**
 * Videos for reels and video stories.
 *
 * A video saved in the client's Drive posts folder is downloaded at post time
 * (checked against the approved checksum, like pictures) and its bytes are
 * sent straight to Meta's upload host, so it never needs a public link.
 * A post that still names a public video_url is handed to Meta by link.
 */

export interface VideoBytes { bytes: ArrayBuffer; type: string; name?: string }

/** The approved Drive video of a post, or null when the post has none. */
export async function loadPostVideo(acct: SocialAccount, post: SocialPost, timeoutMs = 25_000): Promise<VideoBytes | null> {
  if (!post.video_path) return null;
  if (!post.video_etag) throw new GraphError('this post names a Drive video but no approved version', 400);
  return downloadDriveFile(acct.client_slug, post.video_path, post.video_etag, 'video', timeoutMs);
}

/**
 * Sends a video to an upload session on rupload.facebook.com, either as bytes
 * or as a public link. Nothing is public after this step, so every failure is
 * reported as a GraphError (a network failure as 503, safe to retry).
 */
export async function ruploadVideo(uploadUrl: string, token: string, source: { bytes: ArrayBuffer } | { fileUrl: string }, timeoutMs = 25_000): Promise<void> {
  if (!/^https:\/\/rupload\.facebook\.com\//.test(uploadUrl)) throw new GraphError(`unexpected upload address ${uploadUrl}`, 400);
  const headers: Record<string, string> = { Authorization: `OAuth ${token}` };
  let body: Buffer | undefined;
  if ('bytes' in source) {
    body = Buffer.from(source.bytes);
    headers.offset = '0';
    headers.file_size = String(body.byteLength);
    headers['Content-Type'] = 'application/octet-stream';
  } else {
    headers.file_url = source.fileUrl;
  }
  let res: Response;
  try {
    res = await fetch(uploadUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new GraphError(`video upload: ${(err as Error).message}`, 503);
  }
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* checked below */ }
  if (!res.ok || json?.error || json?.success === false) {
    const msg = json?.error?.message ?? json?.debug_info?.message ?? text.slice(0, 300) ?? `HTTP ${res.status}`;
    throw new GraphError(`video upload: ${msg}`, res.status >= 500 ? 503 : (res.status || 400), json?.error?.code);
  }
}
