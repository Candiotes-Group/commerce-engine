import { getSupabase } from '../supabase';
import { sha256, randomToken } from '../connector/oauth';
import { graph } from '../social/graph';
import { appId, authorizeUrl, userTokenFromCode } from './app';

/**
 * "Connect your Facebook Page" for one business, through the shared agency
 * Meta app:
 *  1. the business's Claude seat calls meta_connect and gets a one-time link
 *     (15 minutes) to /api/meta/start?state=...
 *  2. a person who manages the business's Page signs in with Facebook and
 *     picks the Page(s) and Instagram account(s) to share
 *  3. /api/meta/callback saves a Page token for each Page shared (and its
 *     linked Instagram account). Everything new is added switched OFF; the
 *     business switches on its own accounts with meta_choose_accounts, which
 *     is also when the Page is subscribed to our messaging webhooks.
 * No Facebook user token is stored.
 */

const LINK_TTL_MS = 15 * 60_000;
export const callbackUrl = (base: string) => `${base}/api/meta/callback`;
const linkExpired = () => new Error('This connect link has expired or was already used. Ask Claude for a new one (meta_connect).');

export async function createConnectLink(slug: string, base: string) {
  const state = randomToken(24);
  const expires_at = new Date(Date.now() + LINK_TTL_MS).toISOString();
  const { error } = await getSupabase().from('meta_link_requests').insert({ state_hash: sha256(state), client_slug: slug, expires_at });
  if (error) throw new Error(error.message);
  return {
    url: `${base}/api/meta/start?state=${encodeURIComponent(state)}`,
    expires_at,
    note: 'Open it signed in to Facebook as a person who manages the business\'s Facebook Page. When Meta asks, choose only this business\'s Page and Instagram account.',
  };
}

export async function startUrl(state: string, base: string): Promise<string> {
  const { data } = await getSupabase().from('meta_link_requests').select('expires_at, used_at').eq('state_hash', sha256(state)).maybeSingle();
  if (!data || data.used_at || new Date(data.expires_at).getTime() < Date.now()) throw linkExpired();
  return authorizeUrl(callbackUrl(base), state);
}

export interface ConnectResult {
  client_slug: string;
  person: string | null;
  accounts: Array<{ platform: 'facebook' | 'instagram'; id: string; name: string | null; status: string }>;
  missing_permissions: string[];
}

export async function finishConnect(state: string, code: string, base: string): Promise<ConnectResult> {
  const db = getSupabase();
  const { data: used } = await db.from('meta_link_requests')
    .update({ used_at: new Date().toISOString() })
    .eq('state_hash', sha256(state)).is('used_at', null).gt('expires_at', new Date().toISOString())
    .select('client_slug');
  const slug = used?.[0]?.client_slug as string | undefined;
  if (!slug) throw linkExpired();

  const userToken = await userTokenFromCode(code, callbackUrl(base));
  const me = await graph('GET', 'me', userToken, { fields: 'id,name' });
  const perms = await graph('GET', 'me/permissions', userToken);
  const granted: string[] = (perms.data ?? []).filter((p: any) => p.status === 'granted').map((p: any) => p.permission);

  const { data: conn, error } = await db.from('meta_connections')
    .upsert({ client_slug: slug, fb_user_id: String(me.id), fb_user_name: me.name ?? null, scopes: granted, active: true, updated_at: new Date().toISOString() }, { onConflict: 'client_slug,fb_user_id' })
    .select('id').single();
  if (error) throw new Error(`save connection: ${error.message}`);

  const result: ConnectResult = { client_slug: slug, person: me.name ?? null, accounts: [], missing_permissions: [] };
  for (const p of ['pages_show_list', 'pages_manage_metadata', 'pages_messaging', 'instagram_manage_messages', 'pages_manage_posts', 'instagram_content_publish']) {
    if (!granted.includes(p)) result.missing_permissions.push(p);
  }

  const pages = await graph('GET', 'me/accounts', userToken, { fields: 'id,name,access_token,tasks,instagram_business_account{id,username}', limit: 100 });
  for (const p of pages.data ?? []) {
    if (!p.access_token) continue;
    result.accounts.push({ platform: 'facebook', id: String(p.id), name: p.name ?? null, status: await saveAccount(slug, conn.id, 'facebook', String(p.id), p.name ?? null, p.access_token) });
    const ig = p.instagram_business_account;
    if (ig?.id) {
      const label = ig.username ? `@${ig.username}` : null;
      result.accounts.push({ platform: 'instagram', id: String(ig.id), name: label, status: await saveAccount(slug, conn.id, 'instagram', String(ig.id), label, p.access_token) });
    }
  }
  return result;
}

/** Adds or refreshes one Page / Instagram account. A row set up by hand with a System User token is left alone. */
async function saveAccount(slug: string, connectionId: string, platform: 'facebook' | 'instagram', accountId: string, label: string | null, pageToken: string): Promise<string> {
  const db = getSupabase();
  const { data: ex } = await db.from('social_accounts').select('id, client_slug, active, token_kind').eq('platform', platform).eq('account_id', accountId).maybeSingle();
  if (ex && ex.client_slug !== slug) return 'belongs to another business here; not added';
  if (ex && ex.token_kind !== 'page') return ex.active ? 'already set up by hand; kept as it is' : 'already set up by hand (switched off); kept as it is';
  if (ex) {
    await db.from('social_accounts').update({ access_token: pageToken, meta_connection_id: connectionId, label }).eq('id', ex.id);
    return ex.active ? 'in use (sign-in renewed)' : 'available, switched off';
  }
  const { error } = await db.from('social_accounts').insert({ client_slug: slug, platform, account_id: accountId, label, access_token: pageToken, token_kind: 'page', meta_connection_id: connectionId, active: false });
  if (error) return `could not add: ${error.message}`;
  return 'available, switched off';
}

/**
 * Switch connected accounts on or off. Switching a Facebook Page on also
 * subscribes it to our webhooks (Messenger, and Instagram DMs of the linked
 * account) and makes sure a dm_channels row exists, in mode 'off': the bot
 * still answers nobody until the business approves a prompt and a mode.
 */
export async function chooseAccounts(slug: string, items: Array<{ platform: 'facebook' | 'instagram'; id: string; active: boolean }>) {
  const db = getSupabase();
  const out: Array<Record<string, unknown>> = [];
  for (const it of items) {
    const { data: acct } = await db.from('social_accounts').select('id, platform, account_id, label, access_token, token_kind')
      .eq('client_slug', slug).eq('platform', it.platform).eq('account_id', it.id).eq('token_kind', 'page').maybeSingle();
    if (!acct) { out.push({ ...it, error: 'not a connected account of this business (see meta_status)' }); continue; }
    if (it.active && !acct.access_token) { out.push({ ...it, error: 'no token: connect again with meta_connect' }); continue; }
    await db.from('social_accounts').update({ active: !!it.active }).eq('id', acct.id);
    const row: Record<string, unknown> = { platform: it.platform, id: it.id, name: acct.label, active: !!it.active };

    if (it.active && it.platform === 'facebook') {
      try {
        await graph('POST', `${acct.account_id}/subscribed_apps`, acct.access_token, { subscribed_fields: 'messages,message_echoes' });
        row.webhooks = 'subscribed';
      } catch (err) {
        row.webhooks = `not subscribed: ${(err as Error).message}`;
      }
      row.dm_channels = await ensureDmChannel(slug, 'messenger', acct.account_id, acct.account_id);
    }
    if (it.active && it.platform === 'instagram') {
      const page = await linkedPage(slug, acct.account_id, acct.access_token);
      row.dm_channels = page ? await ensureDmChannel(slug, 'instagram', acct.account_id, page) : 'linked Facebook Page not found; switch the Page on too';
    }
    out.push(row);
  }
  return out;
}

async function linkedPage(slug: string, igId: string, token: string): Promise<string | null> {
  const { data } = await getSupabase().from('social_accounts').select('account_id, access_token')
    .eq('client_slug', slug).eq('platform', 'facebook').eq('token_kind', 'page');
  for (const p of data ?? []) if (p.access_token === token) return p.account_id; // same Page token = same Page
  return null;
}

async function ensureDmChannel(slug: string, channel: 'messenger' | 'instagram', accountId: string, pageId: string): Promise<string> {
  const db = getSupabase();
  const { data: client } = await db.from('clients').select('id').eq('slug', slug).maybeSingle();
  if (!client) return 'no clients row for this business; DM bot not set up';
  const { data: ex } = await db.from('dm_channels').select('id, client_id, mode, meta_app_id').eq('channel', channel).eq('account_id', accountId).maybeSingle();
  if (ex) {
    if (ex.client_id !== client.id) return 'belongs to another business here';
    return ex.meta_app_id === appId() ? `exists (mode ${ex.mode})` : `exists on another Meta app (mode ${ex.mode}); move it deliberately`;
  }
  const { error } = await db.from('dm_channels').insert({ client_id: client.id, channel, account_id: accountId, page_id: pageId, meta_app_id: appId(), mode: 'off' });
  return error ? `could not add: ${error.message}` : 'added (mode off)';
}

/** Takes a business's connected accounts out of use. Their tokens are removed. */
export async function disconnect(slug: string) {
  const db = getSupabase();
  await db.from('social_accounts').update({ active: false, access_token: null }).eq('client_slug', slug).eq('token_kind', 'page');
  await db.from('meta_connections').update({ active: false, updated_at: new Date().toISOString() }).eq('client_slug', slug);
  return { disconnected: true };
}

/**
 * The person removed the app (deauthorize) or asked Meta to delete their data.
 * Both remove the Page tokens their sign-in gave us; deletion also removes the
 * record of who they are.
 */
export async function forgetFacebookUser(fbUserId: string, deleteRecord: boolean): Promise<string> {
  const db = getSupabase();
  const { data: conns } = await db.from('meta_connections').select('id').eq('fb_user_id', fbUserId);
  const ids = (conns ?? []).map((c) => c.id);
  let accounts = 0;
  if (ids.length) {
    const { data } = await db.from('social_accounts').update({ active: false, access_token: null }).in('meta_connection_id', ids).eq('token_kind', 'page').select('id');
    accounts = data?.length ?? 0;
    if (deleteRecord) await db.from('meta_connections').delete().in('id', ids);
    else await db.from('meta_connections').update({ active: false, updated_at: new Date().toISOString() }).in('id', ids);
  }
  return `${ids.length} sign-in(s) ${deleteRecord ? 'deleted' : 'switched off'}, ${accounts} account token(s) removed`;
}

export async function recordDeletion(fbUserId: string): Promise<string> {
  const code = randomToken(12);
  const summary = await forgetFacebookUser(fbUserId, true);
  await getSupabase().from('meta_data_deletions').insert({ confirmation_code: code, fb_user_id: sha256(fbUserId), completed_at: new Date().toISOString(), summary });
  return code;
}

export async function deletionStatus(code: string) {
  const { data } = await getSupabase().from('meta_data_deletions').select('requested_at, completed_at, summary').eq('confirmation_code', code).maybeSingle();
  return data;
}
