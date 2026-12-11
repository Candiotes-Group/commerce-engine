import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getSupabase } from '../../lib/supabase';
import { cors, isAllowedRedirect, oauthError, randomToken } from '../../lib/connector/oauth';

/**
 * RFC 7591 dynamic client registration. Claude registers itself here when
 * someone adds the connector. Registering grants nothing by itself: the
 * person still needs their client's access code to sign in.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return oauthError(res, 405, 'invalid_request', 'POST only');

  const body = (typeof req.body === 'string' ? safeJson(req.body) : req.body) ?? {};
  const uris: unknown = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every((u) => typeof u === 'string' && isAllowedRedirect(u))) {
    return oauthError(res, 400, 'invalid_redirect_uri', 'Only Claude callback and loopback redirect URIs are accepted');
  }
  const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : 'Claude';
  const clientId = `ce_${randomToken(18)}`;

  const { error } = await getSupabase().from('connector_oauth_clients').insert({ client_id: clientId, client_name: name, redirect_uris: uris });
  if (error) return oauthError(res, 500, 'server_error', error.message);

  res.setHeader('Cache-Control', 'no-store');
  return res.status(201).json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
}

function safeJson(s: string) {
  try { return JSON.parse(s); } catch { return null; }
}
