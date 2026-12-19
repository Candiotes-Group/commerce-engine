import type { VercelRequest, VercelResponse } from '@vercel/node';
import { baseUrl } from '../connector/oauth';
import { parseSignedRequest } from '../meta/app';
import { deletionStatus, finishConnect, forgetFacebookUser, recordDeletion, startUrl } from '../meta/connect';

/**
 * The shared agency Meta app's browser and callback endpoints. Served by the
 * api/linkedin/[action].ts function (vercel.json rewrites /api/meta/:step to
 * /api/linkedin/meta?step=:step) because Vercel Hobby allows 12 functions.
 *   GET  /api/meta/start?state=...         -> Facebook sign-in
 *   GET  /api/meta/callback?code&state     -> save the Pages shared, show them
 *   POST /api/meta/deauthorize             -> Meta: a person removed the app
 *   POST /api/meta/data-deletion           -> Meta: a person asked for their data to be deleted
 *   GET  /api/meta/deletion-status?code=.. -> the status page that answer points to
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : v == null ? '' : String(v));

export async function handleMeta(req: VercelRequest, res: VercelResponse, action: string) {
  const base = baseUrl(req);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  // --- Meta's server-to-server callbacks ----------------------------------------
  if (req.method === 'POST' && (action === 'deauthorize' || action === 'data-deletion')) {
    let userId: string;
    try {
      userId = parseSignedRequest(str((req.body as any)?.signed_request)).user_id;
    } catch (err) {
      console.error(`meta ${action}: ${(err as Error).message}`);
      return res.status(400).json({ error: 'invalid signed_request' });
    }
    try {
      if (action === 'deauthorize') {
        console.log(`meta deauthorize: ${await forgetFacebookUser(userId, false)}`);
        return res.status(200).json({ ok: true });
      }
      const code = await recordDeletion(userId);
      return res.status(200).json({ url: `${base}/api/meta/deletion-status?code=${encodeURIComponent(code)}`, confirmation_code: code });
    } catch (err) {
      console.error(`meta ${action}`, err);
      return res.status(500).json({ error: 'server_error' });
    }
  }

  if (req.method !== 'GET') return res.status(405).end();
  try {
    if (action === 'start') return res.redirect(302, await startUrl(str(req.query.state), base));
    if (action === 'callback') {
      if (req.query.error) {
        return page(res, 400, 'Facebook sign-in was not completed', `<p>${esc(str(req.query.error_description) || str(req.query.error))}</p><p>Ask for a new connect link to try again.</p>`);
      }
      const r = await finishConnect(str(req.query.state), str(req.query.code), base);
      const items = r.accounts.length
        ? `<ul>${r.accounts.map((a) => `<li><b>${esc(a.name ?? a.id)}</b> (${a.platform === 'facebook' ? 'Facebook Page' : 'Instagram'}): ${esc(a.status)}</li>`).join('')}</ul>`
        : '<p>No Pages were shared. Ask for a new link and tick your Page when Facebook asks.</p>';
      const missing = r.missing_permissions.length
        ? `<p class="note">Not granted: ${esc(r.missing_permissions.join(', '))}. Features that need these will not work until you connect again and allow them.</p>`
        : '';
      return page(res, 200, 'Facebook connected', `
        <p>Signed in as <b>${esc(r.person ?? 'Facebook user')}</b>.</p>
        <h2>Accounts shared</h2>${items}${missing}
        <p>Nothing new is switched on yet, and nothing is posted or answered until you approve it.</p>`);
    }
    if (action === 'deletion-status') {
      const s = await deletionStatus(str(req.query.code));
      if (!s) return page(res, 404, 'Deletion request not found', '<p>Check the confirmation code.</p>');
      return page(res, 200, 'Data deletion request', `<p>Received ${esc(new Date(s.requested_at).toUTCString())}.</p>
        <p>Status: <b>${s.completed_at ? 'completed' : 'in progress'}</b>${s.summary ? ` (${esc(s.summary)})` : ''}.</p>`);
    }
    return res.status(404).json({ error: 'not_found' });
  } catch (err) {
    console.error('meta connect', err);
    return page(res, 400, 'Could not connect Facebook', `<p>${esc((err as Error).message)}</p>`);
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
