import type { VercelRequest, VercelResponse } from '@vercel/node';
import { linkByToken, previewFile } from './review';
import { driveRange } from './drive';

/**
 * Previews for the approval page (served by api/review.ts when the query has f=): streams a post's picture or video from
 * Drive to the person holding the page's link. Sends at most ~4 MB per
 * response (the limit of one function response); browsers fetch videos in
 * parts with Range requests, so longer videos still play.
 */

const CHUNK = 4 * 1024 * 1024 - 64 * 1024;
const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : v == null ? '' : String(v));

export async function previewHandler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
  const link = await linkByToken(str(req.query.t)).catch(() => null);
  if (!link) return res.status(404).end();
  const file = await previewFile(link.client_slug, str(req.query.p), str(req.query.f)).catch(() => null);
  if (!file) return res.status(404).end();

  const m = str(req.headers.range).match(/^bytes=(\d+)-(\d*)$/);
  const start = m ? Number(m[1]) : 0;
  const askedEnd = m && m[2] ? Number(m[2]) : Infinity;
  const end = Math.min(askedEnd, start + CHUNK - 1);
  try {
    const up = await driveRange(file.id, { start, end });
    if (up.status === 416) return res.status(416).end();
    const total = Number((up.headers.get('content-range') ?? '').split('/')[1]) || null;
    const body = Buffer.from(await up.arrayBuffer());
    res.setHeader('Content-Type', (up.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Accept-Ranges', 'bytes');
    const partial = up.status === 206 && total !== null && (m || total > body.byteLength);
    if (!partial) return res.status(200).send(body);
    if (!m && !file.video) return res.status(413).end(); // a picture over ~4 MB: too big to preview here
    res.setHeader('Content-Range', `bytes ${start}-${start + body.byteLength - 1}/${total}`);
    return res.status(206).send(body);
  } catch {
    return res.status(502).end();
  }
}
