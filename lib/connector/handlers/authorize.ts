import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getSupabase } from '../../supabase';
import { redirectMatches, randomToken, sha256 } from '../oauth';

/**
 * GET shows a small sign-in page; POST checks the client's access code and
 * sends Claude back with a one-time authorization code (PKCE S256 only).
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : v == null ? '' : String(v));

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const p = req.method === 'POST' ? (req.body ?? {}) : req.query;
  const q = {
    response_type: str(p.response_type),
    client_id: str(p.client_id),
    redirect_uri: str(p.redirect_uri),
    code_challenge: str(p.code_challenge),
    code_challenge_method: str(p.code_challenge_method),
    state: str(p.state),
    scope: str(p.scope),
    resource: str(p.resource),
  };

  // Problems with the client or redirect URI are shown here, never redirected (RFC 6749 4.1.2.1).
  const { data: client } = await getSupabase()
    .from('connector_oauth_clients').select('client_id, client_name, redirect_uris').eq('client_id', q.client_id).maybeSingle();
  if (!client) return page(res, 400, 'Unknown client. Remove the connector in Claude and add it again.');
  if (!redirectMatches(client.redirect_uris as string[], q.redirect_uri)) return page(res, 400, 'This redirect address is not registered for this client.');

  const back = (params: Record<string, string>) => {
    const u = new URL(q.redirect_uri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (q.state) u.searchParams.set('state', q.state);
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, u.toString());
  };
  if (q.response_type !== 'code') return back({ error: 'unsupported_response_type' });
  if (!q.code_challenge || q.code_challenge_method !== 'S256') return back({ error: 'invalid_request', error_description: 'PKCE S256 required' });

  if (req.method !== 'POST') return form(res, q, new URL(q.redirect_uri).hostname);

  if (str(p.action) === 'deny') return back({ error: 'access_denied' });

  const slug = str(p.client_slug).trim().toLowerCase();
  const code = str(p.access_code).trim();
  const { data: cc } = await getSupabase()
    .from('connector_clients').select('client_slug, display_name, access_code_hash, active').eq('client_slug', slug).maybeSingle();
  if (!cc || !cc.active || !cc.access_code_hash || cc.access_code_hash !== sha256(code)) {
    await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
    return form(res, q, new URL(q.redirect_uri).hostname, 'That business name and access code do not match.');
  }

  const authCode = randomToken();
  const { error } = await getSupabase().from('connector_auth_codes').insert({
    code_hash: sha256(authCode),
    client_id: q.client_id,
    client_slug: cc.client_slug,
    redirect_uri: q.redirect_uri,
    code_challenge: q.code_challenge,
    expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
  });
  if (error) return page(res, 500, 'Could not complete sign-in. Try again.');
  return back({ code: authCode });
}

function page(res: VercelResponse, status: number, msg: string) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(status).send(shell(`<p>${esc(msg)}</p>`));
}

function form(res: VercelResponse, q: Record<string, string>, redirectHost: string, err?: string) {
  const hidden = Object.entries(q).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  return res.status(err ? 401 : 200).send(shell(`
    <h1>Connect Claude to social posting</h1>
    <p>This lets <b>${esc(redirectHost)}</b> schedule, list and delete Instagram, Facebook and LinkedIn posts, and work on LinkedIn ads, for one business.</p>
    ${err ? `<p class="err">${esc(err)}</p>` : ''}
    <form method="post">${hidden}
      <label>Business short name<input name="client_slug" autocomplete="username" required></label>
      <label>Access code<input name="access_code" type="password" autocomplete="current-password" required></label>
      <button name="action" value="allow">Connect</button>
      <button name="action" value="deny" class="secondary" formnovalidate>Cancel</button>
    </form>`));
}

const shell = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect social posting</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px;color:#222}
h1{font-size:20px}label{display:block;margin:14px 0;font-weight:600}
input{display:block;width:100%;padding:10px;margin-top:6px;font:inherit;border:1px solid #bbb;border-radius:6px;box-sizing:border-box}
button{padding:10px 18px;font:inherit;border:0;border-radius:6px;background:#222;color:#fff;margin-right:8px}
.secondary{background:#eee;color:#222}.err{color:#b00020}</style></head><body>${body}</body></html>`;
