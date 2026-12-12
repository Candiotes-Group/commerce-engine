import { getSupabase } from '../supabase';
import { sha256, randomToken } from '../connector/oauth';
import { li, LinkedInError, restliQuery, urnId } from './api';
import { authorizeUrl, exchangeCode, hasPagesApp, scopes, tokenRow, whoAmI, type LinkedInApp } from './tokens';

/**
 * "Connect LinkedIn" for one business:
 *  1. the business's Claude seat calls linkedin_connect and gets a one-time
 *     link (15 minutes) to /api/linkedin/start?state=...
 *  2. a person opens it and signs in to LinkedIn with an account that admins
 *     the business's Page and/or ad accounts
 *  3. /api/linkedin/callback stores the (encrypted) token and lists the Pages
 *     and ad accounts that person can manage. They are added switched OFF;
 *     the business picks which to use with linkedin_choose_accounts, so a
 *     person who admins many Pages never exposes the others.
 */

const LINK_TTL_MS = 15 * 60_000;

export const callbackUrl = (base: string) => `${base}/api/linkedin/callback`;

export async function createConnectLink(slug: string, base: string, purpose: 'all' | 'pages' | 'main' = 'all') {
  const apps: LinkedInApp[] = purpose === 'pages' ? ['pages'] : purpose === 'main' || !hasPagesApp() ? ['main'] : ['main', 'pages'];
  if (purpose === 'pages' && !hasPagesApp()) apps[0] = 'main';
  const expires_at = new Date(Date.now() + LINK_TTL_MS).toISOString();
  const links = [];
  for (const app of apps) {
    const state = randomToken(24);
    const { error } = await getSupabase().from('linkedin_link_requests').insert({ state_hash: sha256(state), client_slug: slug, app, expires_at });
    if (error) throw new Error(error.message);
    links.push({
      for: app === 'pages' ? 'company Pages (posting and Page statistics)' : hasPagesApp() ? 'sign-in, personal profile and ads' : 'everything',
      url: `${base}/api/linkedin/start?state=${encodeURIComponent(state)}`,
    });
  }
  return {
    links,
    expires_at,
    note: links.length > 1 ? 'LinkedIn keeps company Pages on a separate app, so open both links, one after the other, signed in as the same LinkedIn person.' : undefined,
  };
}

/** Validates the state without using it up; returns the LinkedIn URL to send the browser to. */
export async function startUrl(state: string, base: string): Promise<string> {
  const { data } = await getSupabase().from('linkedin_link_requests').select('client_slug, app, expires_at, used_at').eq('state_hash', sha256(state)).maybeSingle();
  if (!data || data.used_at || new Date(data.expires_at).getTime() < Date.now()) {
    throw new LinkedInError('This connect link has expired or was already used. Ask Claude for a new one (linkedin_connect).', 400);
  }
  return authorizeUrl(data.app as LinkedInApp, callbackUrl(base), state);
}

export interface ConnectResult {
  client_slug: string;
  member_name: string | null;
  pages: Array<{ urn: string; name: string | null; status: string }>;
  ad_accounts: Array<{ id: string; name: string | null; status: string }>;
  notes: string[];
}

export async function finishConnect(state: string, code: string, base: string): Promise<ConnectResult> {
  const db = getSupabase();
  // Use the state up in one conditional update, so a replayed callback fails.
  const { data: used } = await db.from('linkedin_link_requests')
    .update({ used_at: new Date().toISOString() })
    .eq('state_hash', sha256(state)).is('used_at', null).gt('expires_at', new Date().toISOString())
    .select('client_slug, app');
  const slug = used?.[0]?.client_slug as string | undefined;
  const app = (used?.[0]?.app ?? 'main') as LinkedInApp;
  if (!slug) throw new LinkedInError('This connect link has expired or was already used. Ask Claude for a new one.', 400);

  const t = await exchangeCode(app, code, callbackUrl(base));
  const row = tokenRow(t);
  const granted = row.scopes.length ? row.scopes : scopes(app);
  const me = await identify(t.access_token, granted);

  const { data: conn, error } = await db.from('linkedin_connections')
    .upsert({ client_slug: slug, app, member_sub: me.sub, member_name: me.name, ...row, scopes: granted, active: true }, { onConflict: 'client_slug,member_sub,app' })
    .select('id').single();
  if (error) throw new Error(`save connection: ${error.message}`);

  const result: ConnectResult = { client_slug: slug, member_name: me.name, pages: [], ad_accounts: [], notes: [] };
  const token = t.access_token;

  // Posting targets: the member's own profile, and Pages they administer.
  const targets: Array<{ urn: string; name: string | null }> = [];
  if (granted.includes('w_member_social') && me.fromOpenId) targets.push({ urn: `urn:li:person:${me.sub}`, name: `${me.name ?? 'Member'} (personal profile)` });
  if (granted.includes('rw_organization_admin')) {
    try {
      const acl = await li('GET', '/organizationAcls', token, { query: restliQuery({ q: 'roleAssignee', state: 'APPROVED', count: 100 }) });
      const orgs = new Set<string>();
      for (const e of acl.data?.elements ?? []) {
        if (['ADMINISTRATOR', 'CONTENT_ADMINISTRATOR', 'DIRECT_SPONSORED_CONTENT_POSTER'].includes(e.role) && String(e.organization).startsWith('urn:li:organization:')) orgs.add(e.organization);
      }
      for (const urn of orgs) {
        let name: string | null = null;
        try { name = (await li('GET', `/organizations/${urnId(urn)}`, token)).data?.localizedName ?? null; } catch { /* name is optional */ }
        targets.push({ urn, name });
      }
    } catch (err) {
      result.notes.push(`Could not list Pages: ${(err as Error).message}`);
    }
  } else if (app === 'main' && !hasPagesApp()) {
    result.notes.push('Company Pages were not requested (no Community Management API access yet).');
  }

  for (const t of targets) {
    const { data: existing } = await db.from('social_accounts').select('id, client_slug, active').eq('platform', 'linkedin').eq('account_id', t.urn).maybeSingle();
    if (existing && existing.client_slug !== slug) {
      result.pages.push({ urn: t.urn, name: t.name, status: 'belongs to another business here; not added' });
      continue;
    }
    if (existing) {
      await db.from('social_accounts').update({ linkedin_connection_id: conn.id, label: t.name }).eq('id', existing.id);
      result.pages.push({ urn: t.urn, name: t.name, status: existing.active ? 'in use' : 'available, switched off' });
    } else {
      await db.from('social_accounts').insert({ client_slug: slug, platform: 'linkedin', account_id: t.urn, label: t.name, access_token: null, linkedin_connection_id: conn.id, active: false });
      result.pages.push({ urn: t.urn, name: t.name, status: 'available, switched off' });
    }
  }

  // Ad accounts the member has a role on.
  if (granted.includes('r_ads') || granted.includes('rw_ads')) {
    try {
      const users = await li('GET', '/adAccountUsers', token, { query: restliQuery({ q: 'authenticatedUser' }) });
      for (const u of users.data?.elements ?? []) {
        const id = urnId(String(u.account));
        const { data: taken } = await db.from('linkedin_ad_accounts').select('client_slug').eq('ad_account_id', id).neq('client_slug', slug).limit(1);
        if (taken?.length) {
          result.ad_accounts.push({ id, name: null, status: 'belongs to another business here; not added' });
          continue;
        }
        let name: string | null = null;
        let currency: string | null = null;
        try {
          const a = (await li('GET', `/adAccounts/${id}`, token)).data;
          name = a?.name ?? null;
          currency = a?.currency ?? null;
        } catch { /* optional */ }
        const { data: ex } = await db.from('linkedin_ad_accounts').select('active').eq('client_slug', slug).eq('ad_account_id', id).maybeSingle();
        await db.from('linkedin_ad_accounts').upsert(
          { client_slug: slug, linkedin_connection_id: conn.id, ad_account_id: id, name, currency, role: u.role ?? null },
          { onConflict: 'client_slug,ad_account_id' }
        );
        result.ad_accounts.push({ id, name, status: ex?.active ? 'in use' : 'available, switched off' });
      }
    } catch (err) {
      result.notes.push(`Could not list ad accounts: ${(err as Error).message}`);
    }
  } else if (app === 'main') {
    result.notes.push('Ad accounts were not requested (no Advertising API access yet).');
  }
  return result;
}

/**
 * Who signed in. The Pages app has no "Sign In with LinkedIn" product (LinkedIn
 * allows no other product beside Community Management), so there we take the
 * member from their Page roles instead.
 */
async function identify(token: string, granted: string[]): Promise<{ sub: string; name: string | null; fromOpenId: boolean }> {
  if (granted.includes('openid')) {
    const me = await whoAmI(token);
    return { ...me, fromOpenId: true };
  }
  try {
    const acl = await li('GET', '/organizationAcls', token, { query: restliQuery({ q: 'roleAssignee', state: 'APPROVED', count: 1 }) });
    const person = acl.data?.elements?.[0]?.roleAssignee as string | undefined;
    if (person) return { sub: urnId(person), name: null, fromOpenId: false };
  } catch { /* fall through */ }
  throw new LinkedInError('Could not tell which LinkedIn member signed in. They must be an admin of at least one company Page.', 400);
}
