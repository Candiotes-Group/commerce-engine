import crypto from 'node:crypto';
import { GRAPH_VERSION } from '../social/graph';

/**
 * The shared agency Meta app that businesses connect their Facebook Page and
 * Instagram account to ("Facebook Login for Business").
 *   META_APP_ID, META_APP_SECRET  - the app (Vercel env, never in git)
 *   META_LOGIN_CONFIG_ID          - optional Facebook Login for Business
 *                                   configuration id; when set, Meta shows the
 *                                   permissions chosen in that configuration
 *   META_SCOPES                   - optional override of the permission list
 *                                   (e.g. only what is approved so far)
 */
export const DEFAULT_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_metadata',      // subscribe the Page to our webhooks
  'pages_messaging',            // answer Messenger
  'pages_manage_posts',         // publish to the Page
  'instagram_basic',
  'instagram_manage_messages',  // answer Instagram DMs
  'instagram_content_publish',  // publish to Instagram
  'business_management',
];

export function env(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export const appConfigured = () => !!process.env.META_APP_ID?.trim() && !!process.env.META_APP_SECRET?.trim();
export const appId = () => env('META_APP_ID');
export const scopes = () => (process.env.META_SCOPES?.trim() ? process.env.META_SCOPES.split(/[\s,]+/).filter(Boolean) : DEFAULT_SCOPES);

export function authorizeUrl(redirectUri: string, state: string): string {
  const u = new URL(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`);
  u.searchParams.set('client_id', appId());
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('state', state);
  u.searchParams.set('response_type', 'code');
  const configId = process.env.META_LOGIN_CONFIG_ID?.trim();
  if (configId) u.searchParams.set('config_id', configId);
  else u.searchParams.set('scope', scopes().join(','));
  return u.toString();
}

async function tokenCall(params: Record<string, string>): Promise<string> {
  const u = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
  for (const [k, v] of Object.entries({ ...params, client_id: appId(), client_secret: env('META_APP_SECRET') })) u.searchParams.set(k, v);
  const res = await fetch(u, { signal: AbortSignal.timeout(20_000) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(`Facebook sign-in: ${json.error?.message || `HTTP ${res.status}`}`);
  return json.access_token;
}

/**
 * Code -> short-lived user token -> long-lived user token. Page tokens read
 * with a long-lived user token do not expire, so the user token itself is
 * never stored.
 */
export async function userTokenFromCode(code: string, redirectUri: string): Promise<string> {
  const short = await tokenCall({ code, redirect_uri: redirectUri });
  return tokenCall({ grant_type: 'fb_exchange_token', fb_exchange_token: short });
}

/** Meta's signed_request (deauthorize and data deletion callbacks). Returns its payload, or throws. */
export function parseSignedRequest(signed: string): { user_id: string; [k: string]: unknown } {
  const [sig, body] = String(signed ?? '').split('.');
  if (!sig || !body) throw new Error('missing signed_request');
  const expected = crypto.createHmac('sha256', env('META_APP_SECRET')).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new Error('bad signed_request signature');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  if (payload.algorithm && String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256') throw new Error('unexpected signed_request algorithm');
  if (!payload.user_id) throw new Error('signed_request has no user_id');
  return { ...payload, user_id: String(payload.user_id) };
}
