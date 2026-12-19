import type { VercelRequest, VercelResponse } from '@vercel/node';
import { approve, decline, linkByToken, loadGroups, unapprove } from '../lib/social/review';
import { messagePage, reviewPage } from '../lib/social/review-page';
import { previewHandler } from '../lib/social/review-media';

/**
 * The approval page for a business's weekly posts, served at /review/<token>
 * (rewrite in vercel.json). The token is the only key: only its hash is
 * stored, and it can be closed or replaced (social_review_links).
 * The same function serves the page's picture and video previews
 * (/api/review?t=&p=&f=), since Vercel Hobby allows 12 functions.
 * See docs/social-publisher.md, "Weekly plans and the approval page".
 */

const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : v == null ? '' : String(v));
const list = (v: unknown) => (Array.isArray(v) ? v : v == null ? [] : [v]).map(String).filter((x) => /^[0-9a-f-]{36}:[A-Za-z0-9_-]{1,60}$/i.test(x)).slice(0, 120);

function headers(res: VercelResponse) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
}

function sameOrigin(req: VercelRequest): boolean {
  const origin = str(req.headers.origin);
  if (!origin || origin === 'null') return !origin;
  const host = str(req.headers['x-forwarded-host']) || str(req.headers.host);
  try { return new URL(origin).host === host; } catch { return false; }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET' && req.query.f !== undefined) return previewHandler(req, res);
  headers(res);
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).setHeader('Allow', 'GET, POST').end();
  const token = str(req.query.t);
  const link = await linkByToken(token).catch(() => null);
  if (!link) {
    await new Promise((r) => setTimeout(r, 800)); // slow down guessing
    return res.status(404).send(messagePage('This link does not work', 'It may have expired or been replaced. Ask Candiotes Group for a new one.'));
  }
  const business = link.label || link.client_slug;

  const flash: string[] = [];
  if (req.method === 'POST') {
    if (!sameOrigin(req)) return res.status(403).send(messagePage('Not sent', 'Please use the buttons on the approval page itself.'));
    const body = (typeof req.body === 'object' && req.body) ? req.body as Record<string, unknown> : {};
    const action = str(body.action);
    const ids = list(body.g);
    try {
      if (!ids.length) flash.push('Nothing was chosen.');
      else if (action === 'approve') {
        const r = await approve(link, ids);
        if (r.done) flash.push(`Approved ${r.done} post${r.done === 1 ? '' : 's'}. ${r.done === 1 ? 'It goes' : 'They go'} out at the times shown.`);
        flash.push(...r.messages);
      } else if (action === 'decline') {
        const r = await decline(link, ids);
        if (r.done) flash.push(`Marked ${r.done} post${r.done === 1 ? '' : 's'} as not posting.`);
      } else if (action === 'undo') {
        const r = await unapprove(link, ids);
        if (r.done) flash.push('Undone: the post is waiting for approval again.');
        flash.push(...r.messages);
      } else flash.push('Unknown action.');
    } catch (err) {
      console.error('review action failed', err);
      flash.push('Something went wrong and nothing was changed. Please try again.');
    }
  }

  try {
    const { groups, problems } = await loadGroups(link.client_slug);
    return res.status(200).send(reviewPage(token, business, groups, problems, flash));
  } catch (err) {
    console.error('review page failed', err);
    return res.status(500).send(messagePage('Something went wrong', 'The posts could not be loaded. Please try again in a minute.'));
  }
}
