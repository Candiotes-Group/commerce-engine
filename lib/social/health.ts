import { getSupabase } from '../supabase';
import * as ig from './instagram';
import * as fb from './facebook';
import * as linkedin from '../linkedin/posts';
import type { SocialAccount } from './types';

/**
 * Daily check of every active social account: does the token still work,
 * can it still see the account, and (as a side effect) copy the latest 25
 * posts into social_recent_media so an agent can find a post's id to
 * delete without calling Meta itself.
 *
 * Results land on the social_accounts row (last_check_*). Something outside
 * this app (a scheduled agent, or a person) reads those and raises the alarm.
 */
export async function runHealthCheck(clientSlug?: string) {
  const db = getSupabase();
  let query = db.from('social_accounts').select('*').eq('active', true);
  if (clientSlug) query = query.eq('client_slug', clientSlug);
  const { data: accounts, error } = await query;
  if (error) throw new Error(`load social_accounts: ${error.message}`);

  const out: Array<{ client: string; platform: string; account: string; ok: boolean; name?: string; error?: string; synced?: number }> = [];
  for (const acct of (accounts ?? []) as SocialAccount[]) {
    const now = new Date().toISOString();
    try {
      const mod = acct.platform === 'instagram' ? ig : acct.platform === 'linkedin' ? linkedin : fb;
      const info = await mod.checkAccount(acct);
      const media = acct.platform === 'instagram' ? await ig.recentMedia(acct)
        : acct.platform === 'linkedin' ? await linkedin.recentPosts(acct)
        : await fb.recentPosts(acct);
      if (media.length) {
        const { error: upErr } = await db.from('social_recent_media').upsert(
          media.map((m: any) => ({ ...m, account_id: acct.id, synced_at: now })),
          { onConflict: 'account_id,external_id' }
        );
        if (upErr) console.error('sync recent media', upErr);
      }
      await db.from('social_accounts').update({
        last_check_at: now, last_check_ok: true, last_check_error: null,
        last_check_name: info.name, quota_used: info.quota.used, quota_total: info.quota.total,
      }).eq('id', acct.id);
      out.push({ client: acct.client_slug, platform: acct.platform, account: acct.account_id, ok: true, name: info.name, synced: media.length });
    } catch (err) {
      const msg = (err as Error).message;
      await db.from('social_accounts').update({ last_check_at: now, last_check_ok: false, last_check_error: msg }).eq('id', acct.id);
      out.push({ client: acct.client_slug, platform: acct.platform, account: acct.account_id, ok: false, error: msg });
    }
  }

  // LinkedIn sign-ins last 60 days, and most apps get no refresh token: warn a week ahead.
  let lq = db.from('linkedin_connections').select('id, client_slug, member_name, expires_at, refresh_token_enc, refresh_expires_at').eq('active', true);
  if (clientSlug) lq = lq.eq('client_slug', clientSlug);
  const { data: conns } = await lq;
  for (const c of conns ?? []) {
    const now = new Date().toISOString();
    const canRefresh = !!c.refresh_token_enc && (!c.refresh_expires_at || new Date(c.refresh_expires_at).getTime() > Date.now() + 7 * 86400_000);
    const left = new Date(c.expires_at).getTime() - Date.now();
    const ok = canRefresh || left > 7 * 86400_000;
    const error = ok ? null : left > 0
      ? `LinkedIn sign-in for ${c.member_name ?? 'member'} ends ${c.expires_at.slice(0, 10)}; reconnect with linkedin_connect`
      : `LinkedIn sign-in for ${c.member_name ?? 'member'} has expired; reconnect with linkedin_connect`;
    await db.from('linkedin_connections').update({ last_check_at: now, last_check_ok: ok, last_check_error: error }).eq('id', c.id);
    if (!ok) out.push({ client: c.client_slug, platform: 'linkedin', account: `sign-in ${c.member_name ?? c.id}`, ok: false, error: error! });
  }
  return out;
}
