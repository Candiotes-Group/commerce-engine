import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getSupabase } from '../../lib/supabase';
import { cors, issueTokens, oauthError, pkceOk, redirectMatches, sha256 } from '../../lib/connector/oauth';

/** Token endpoint: authorization_code (with PKCE) and refresh_token (rotated). */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return oauthError(res, 405, 'invalid_request', 'POST only');
  const b = (req.body ?? {}) as Record<string, string>;
  const db = getSupabase();

  try {
    if (b.grant_type === 'authorization_code') {
      if (!b.code || !b.code_verifier || !b.client_id || !b.redirect_uri) return oauthError(res, 400, 'invalid_request');
      // Single use: delete and read in one step.
      const { data: rows } = await db.from('connector_auth_codes').delete().eq('code_hash', sha256(b.code)).select('*');
      const row = rows?.[0];
      if (!row || new Date(row.expires_at).getTime() < Date.now()) return oauthError(res, 400, 'invalid_grant', 'code expired or already used');
      if (row.client_id !== b.client_id) return oauthError(res, 400, 'invalid_grant', 'client mismatch');
      if (!redirectMatches([row.redirect_uri], b.redirect_uri)) return oauthError(res, 400, 'invalid_grant', 'redirect_uri mismatch');
      if (!pkceOk(b.code_verifier, row.code_challenge)) return oauthError(res, 400, 'invalid_grant', 'PKCE check failed');
      const tokens = await issueTokens(row.client_id, row.client_slug);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(tokens);
    }

    if (b.grant_type === 'refresh_token') {
      if (!b.refresh_token) return oauthError(res, 400, 'invalid_request');
      const now = new Date().toISOString();
      // Revoke-and-read in one step so a refresh token works exactly once.
      const { data: rows } = await db.from('connector_tokens')
        .update({ revoked_at: now })
        .eq('token_hash', sha256(b.refresh_token)).eq('kind', 'refresh').is('revoked_at', null)
        .select('*');
      const row = rows?.[0];
      if (!row || new Date(row.expires_at).getTime() < Date.now()) return oauthError(res, 400, 'invalid_grant', 'refresh token invalid or expired');
      if (b.client_id && b.client_id !== row.client_id) return oauthError(res, 400, 'invalid_grant', 'client mismatch');
      const { data: cc } = await db.from('connector_clients').select('active').eq('client_slug', row.client_slug).maybeSingle();
      if (!cc?.active) return oauthError(res, 400, 'invalid_grant', 'client disabled');
      const tokens = await issueTokens(row.client_id, row.client_slug);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(tokens);
    }

    return oauthError(res, 400, 'unsupported_grant_type');
  } catch (err) {
    return oauthError(res, 500, 'server_error', (err as Error).message);
  }
}
