import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getSupabase } from '../supabase';

/**
 * A small OAuth 2.1 authorization server so each client's Claude seat can
 * add this app as a custom connector and sign in as *that client only*.
 *
 * Why OAuth and not a fixed API key: every client seat lives in the same
 * Claude organisation, and Claude's fixed-header option sends one key for
 * the whole organisation. OAuth gives each seat its own sign-in, so the
 * token it gets can only ever see one client's accounts.
 *
 * Sign-in is a per-client access code (created with connector_new_code()
 * in SQL), not a username and password. Only hashes are stored.
 */

export const ACCESS_TTL_S = 60 * 60;            // 1 hour
export const REFRESH_TTL_S = 60 * 60 * 24 * 30; // 30 days, rotated on every use
export const SCOPE = 'social';

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/** Public origin of this deployment, e.g. https://commerce-engine-candiotes-group.vercel.app */
export function baseUrl(req: VercelRequest): string {
  const fromEnv = process.env.PUBLIC_BASE_URL?.trim();
  if (fromEnv) return new URL(fromEnv).origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
  return `https://${host}`;
}

export const mcpUrl = (req: VercelRequest) => `${baseUrl(req)}/api/mcp`;
export const resourceMetadataUrl = (req: VercelRequest) => `${baseUrl(req)}/.well-known/oauth-protected-resource`;

/**
 * Redirect URIs we accept at registration: Claude's hosted callback, and
 * loopback (any port) for Claude Code. Anything else is refused, so a
 * stranger can't register a client that sends codes to their own site.
 */
const HOSTED_CALLBACKS = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]);

export function isAllowedRedirect(uri: string): boolean {
  if (HOSTED_CALLBACKS.has(uri)) return true;
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/** Registered URI matches the one in the request; loopback ignores the port (RFC 8252). */
export function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try { g = new URL(given); } catch { return false; }
  if (!(g.protocol === 'http:' && (g.hostname === 'localhost' || g.hostname === '127.0.0.1'))) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === g.protocol && u.hostname === g.hostname && u.pathname === g.pathname;
    } catch { return false; }
  });
}

export function pkceOk(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function issueTokens(clientId: string, clientSlug: string) {
  const access = randomToken();
  const refresh = randomToken();
  const now = Date.now();
  const { error } = await getSupabase().from('connector_tokens').insert([
    { token_hash: sha256(access), kind: 'access', client_id: clientId, client_slug: clientSlug, expires_at: new Date(now + ACCESS_TTL_S * 1000).toISOString() },
    { token_hash: sha256(refresh), kind: 'refresh', client_id: clientId, client_slug: clientSlug, expires_at: new Date(now + REFRESH_TTL_S * 1000).toISOString() },
  ]);
  if (error) throw new Error(`issue tokens: ${error.message}`);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope: SCOPE,
  };
}

/** Returns the client slug a valid bearer token belongs to, or null. */
export async function clientForBearer(req: VercelRequest): Promise<string | null> {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Bearer ')) return null;
  const token = h.slice(7).trim();
  if (!token) return null;
  const { data } = await getSupabase()
    .from('connector_tokens')
    .select('client_slug, expires_at, revoked_at')
    .eq('token_hash', sha256(token))
    .eq('kind', 'access')
    .maybeSingle();
  if (!data || data.revoked_at || new Date(data.expires_at).getTime() < Date.now()) return null;
  // The client itself can be switched off, which locks out every seat at once.
  const { data: c } = await getSupabase()
    .from('connector_clients').select('active').eq('client_slug', data.client_slug).maybeSingle();
  return c?.active ? data.client_slug : null;
}

export function oauthError(res: VercelResponse, status: number, error: string, description?: string) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
}

export function cors(res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
