import crypto from 'node:crypto';
import { getSupabase } from '../supabase';
import { LinkedInError } from './api';

/**
 * LinkedIn member tokens: OAuth (3-legged) against our shared LinkedIn
 * app(s), AES-256-GCM encryption at rest, and refresh when LinkedIn gave us a
 * refresh token. Member access tokens last 60 days; only some approved apps
 * get refresh tokens, so without one the business reconnects before expiry
 * (the daily check warns from 7 days out).
 *
 * Two apps, because LinkedIn only grants the Community Management API
 * (company Pages) to an app that has no other products:
 *   main  - LINKEDIN_CLIENT_ID/SECRET: sign-in, member posting, Advertising API
 *   pages - LINKEDIN_PAGES_CLIENT_ID/SECRET: Community Management API.
 *           Optional; without it everything goes through main.
 */
export type LinkedInApp = 'main' | 'pages';
export const hasPagesApp = () => !!process.env.LINKEDIN_PAGES_CLIENT_ID?.trim();

const AUTH_URL = 'https://www.linkedin.com/oauth/v2/authorization';
const TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
const USERINFO_URL = 'https://api.linkedin.com/v2/userinfo';

/**
 * What we ask for. LinkedIn refuses the whole sign-in if the app has not been
 * granted a scope yet, so while products are still in review set
 * LINKEDIN_SCOPES to only the granted ones.
 *   openid profile           - Sign In with LinkedIn (who connected)
 *   w_member_social          - Share on LinkedIn (post as the member)
 *   r/w_organization_social, rw_organization_admin - Community Management API (Pages)
 *   r_ads, rw_ads, r_ads_reporting                 - Advertising API
 */
const PAGE_SCOPES = 'r_organization_social w_organization_social rw_organization_admin';
const MAIN_SCOPES = 'openid profile w_member_social r_ads rw_ads r_ads_reporting';
export function scopes(app: LinkedInApp): string[] {
  const fromEnv = app === 'pages' ? process.env.LINKEDIN_PAGES_SCOPES : process.env.LINKEDIN_SCOPES;
  const fallback = app === 'pages' ? PAGE_SCOPES : hasPagesApp() ? MAIN_SCOPES : `${MAIN_SCOPES} ${PAGE_SCOPES}`;
  return (fromEnv?.trim() || fallback).split(/[\s,]+/).filter(Boolean);
}
const creds = (app: LinkedInApp) => app === 'pages'
  ? { id: env('LINKEDIN_PAGES_CLIENT_ID'), secret: env('LINKEDIN_PAGES_CLIENT_SECRET') }
  : { id: env('LINKEDIN_CLIENT_ID'), secret: env('LINKEDIN_CLIENT_SECRET') };

function env(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

// --- encryption --------------------------------------------------------------
function key(): Buffer {
  const k = Buffer.from(env('LINKEDIN_TOKEN_KEY'), 'base64');
  if (k.length !== 32) throw new Error('LINKEDIN_TOKEN_KEY must be 32 random bytes, base64-encoded');
  return k;
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function decrypt(sealed: string): string {
  const [v, iv, tag, body] = sealed.split('.');
  if (v !== 'v1' || !iv || !tag || !body) throw new Error('unreadable stored LinkedIn token');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

// --- OAuth -------------------------------------------------------------------
export function authorizeUrl(app: LinkedInApp, redirectUri: string, state: string): string {
  const u = new URL(AUTH_URL);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', creds(app).id);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('state', state);
  u.searchParams.set('scope', scopes(app).join(' '));
  return u.toString();
}

interface TokenReply {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
}

async function tokenCall(app: LinkedInApp, params: Record<string, string>): Promise<TokenReply> {
  const c = creds(app);
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: c.id, client_secret: c.secret }),
    signal: AbortSignal.timeout(20_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new LinkedInError(`LinkedIn token: ${json.error_description || json.error || `HTTP ${res.status}`}`, res.status || 400);
  }
  return json;
}

export const exchangeCode = (app: LinkedInApp, code: string, redirectUri: string) =>
  tokenCall(app, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });

export async function whoAmI(accessToken: string): Promise<{ sub: string; name: string | null }> {
  const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.sub) throw new LinkedInError(`LinkedIn userinfo: ${json.message || `HTTP ${res.status}`}`, res.status || 400);
  return { sub: json.sub, name: json.name ?? null };
}

export function tokenRow(t: TokenReply) {
  const now = Date.now();
  return {
    access_token_enc: encrypt(t.access_token),
    refresh_token_enc: t.refresh_token ? encrypt(t.refresh_token) : null,
    expires_at: new Date(now + t.expires_in * 1000).toISOString(),
    refresh_expires_at: t.refresh_token_expires_in ? new Date(now + t.refresh_token_expires_in * 1000).toISOString() : null,
    scopes: (t.scope ?? '').split(/[\s,]+/).filter(Boolean),
    updated_at: new Date().toISOString(),
  };
}

export interface LinkedInConnection {
  id: string;
  client_slug: string;
  app: LinkedInApp;
  member_sub: string;
  member_name: string | null;
  access_token_enc: string;
  refresh_token_enc: string | null;
  expires_at: string;
  refresh_expires_at: string | null;
  scopes: string[];
  active: boolean;
}

/**
 * A working access token for a connection, refreshed first if it expires
 * within a day and LinkedIn gave us a refresh token.
 */
export async function accessTokenFor(connectionId: string): Promise<string> {
  const db = getSupabase();
  const { data, error } = await db.from('linkedin_connections').select('*').eq('id', connectionId).maybeSingle();
  if (error) throw new Error(error.message);
  const c = data as LinkedInConnection | null;
  if (!c || !c.active) throw new LinkedInError('LinkedIn is not connected for this account. Run linkedin_connect again.', 401);

  const expiresIn = new Date(c.expires_at).getTime() - Date.now();
  if (expiresIn > 24 * 3600_000) return decrypt(c.access_token_enc);
  if (c.refresh_token_enc && (!c.refresh_expires_at || new Date(c.refresh_expires_at).getTime() > Date.now())) {
    const t = await tokenCall(c.app ?? 'main', { grant_type: 'refresh_token', refresh_token: decrypt(c.refresh_token_enc) });
    const row = tokenRow(t);
    // LinkedIn may not send a new refresh token; keep the old one then.
    await db.from('linkedin_connections').update({
      ...row,
      refresh_token_enc: row.refresh_token_enc ?? c.refresh_token_enc,
      refresh_expires_at: row.refresh_expires_at ?? c.refresh_expires_at,
      scopes: row.scopes.length ? row.scopes : c.scopes,
    }).eq('id', c.id);
    return t.access_token;
  }
  if (expiresIn > 0) return decrypt(c.access_token_enc);
  throw new LinkedInError('The LinkedIn sign-in has expired. Run linkedin_connect and sign in again.', 401);
}
