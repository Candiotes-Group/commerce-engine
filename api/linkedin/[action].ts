import type { VercelRequest, VercelResponse } from '@vercel/node';
import { baseUrl } from '../../lib/connector/oauth';
import { finishConnect, startUrl } from '../../lib/linkedin/connect';
import { handleMeta } from '../../lib/meta/http';

/**
 * Browser side of "Connect LinkedIn" (one function for both steps; Vercel
 * Hobby allows 12 functions per deployment).
 *   GET /api/linkedin/start?state=...     -> redirect to LinkedIn sign-in
 *   GET /api/linkedin/callback?code&state -> save the sign-in, show what was found
 * Also serves the Meta connect endpoints (/api/meta/* is rewritten to
 * /api/linkedin/meta?step=...), see lib/meta/http.ts.
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : v == null ? '' : String(v));

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (str(req.query.action) === 'meta') return handleMeta(req, res, str(req.query.step));
  if (req.method !== 'GET') return res.status(405).end();
  const action = str(req.query.action);
  const base = baseUrl(req);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  try {
    if (action === 'start') {
      return res.redirect(302, await startUrl(str(req.query.state), base));
    }
    if (action === 'callback') {
      if (req.query.error) {
        return page(res, 400, 'LinkedIn sign-in was not completed', `<p>${esc(str(req.query.error_description) || str(req.query.error))}</p><p>Ask Claude for a new connect link to try again.</p>`);
      }
      const r = await finishConnect(str(req.query.state), str(req.query.code), base);
      const list = (items: Array<{ name: string | null; status: string; urn?: string; id?: string }>) =>
        items.length ? `<ul>${items.map((i) => `<li><b>${esc(i.name ?? i.urn ?? i.id ?? '')}</b> (${esc(i.status)})</li>`).join('')}</ul>` : '<p>None found.</p>';
      return page(res, 200, 'LinkedIn connected', `
        <p>Signed in as <b>${esc(r.member_name ?? 'LinkedIn member')}</b> for <b>${esc(r.client_slug)}</b>.</p>
        <h2>Pages and profiles</h2>${list(r.pages)}
        <h2>Ad accounts</h2>${list(r.ad_accounts)}
        ${r.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
        <p>Everything new is switched off. Go back to Claude and ask it to switch on the ones this business should use.</p>`);
    }
    return res.status(404).json({ error: 'not_found' });
  } catch (err) {
    console.error('linkedin connect', err);
    return page(res, 400, 'Could not connect LinkedIn', `<p>${esc((err as Error).message)}</p>`);
  }
}

function page(res: VercelResponse, status: number, title: string, body: string) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(status).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#222}
h1{font-size:20px}h2{font-size:16px;margin-top:24px}.note{color:#555;font-size:14px}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`);
}
