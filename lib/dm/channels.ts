import { getSupabase } from '../supabase';
import { pageToken } from '../social/facebook';
import type { SocialAccount } from '../social/types';

export type DmChannelKind = 'messenger' | 'instagram';

/**
 * off   - incoming messages are logged; nothing is generated or sent.
 * draft - the bot writes the reply it would send and stores it (role 'draft'); nothing is sent.
 * test  - real replies only to the accounts in test_sender_ids; everyone else gets a draft.
 * live  - real replies to everyone. The database refuses 'live' without system_prompt and approval_ref.
 */
export type DmMode = 'off' | 'draft' | 'test' | 'live';

export interface DmChannel {
  id: string;
  client_id: string;
  channel: DmChannelKind;
  account_id: string;
  page_id: string;
  meta_app_id: string | null;
  meta_app_secret: string | null;
  page_access_token: string | null;
  mode: DmMode;
  test_sender_ids: string[];
  system_prompt: string | null;
  approval_ref: string | null;
  client: { slug: string; active: boolean; meta_app_secret: string };
}

/**
 * Meta's webhook entry id is the Page id (object "page") or the Instagram
 * account id (object "instagram"). That, not the URL, says which client an
 * event belongs to, the same way phone_number_id does for WhatsApp.
 */
export async function getDmChannel(channel: DmChannelKind, accountId: string): Promise<DmChannel | null> {
  const { data, error } = await getSupabase()
    .from('dm_channels')
    .select('*, client:clients!inner(slug, active, meta_app_secret)')
    .eq('channel', channel)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    console.error('getDmChannel error', error);
    return null;
  }
  const row = data as DmChannel | null;
  if (!row || !row.client?.active) return null;
  return row;
}

/**
 * Replies go out through the Facebook Page (for Instagram too: the Page the
 * Instagram account is linked to), with a Page token derived from the System
 * User token the social publisher already stores for that Page, unless the
 * channel row has its own page_access_token.
 */
export async function dmPageToken(dm: DmChannel): Promise<string> {
  // A Page token set on the channel wins. Meta sometimes leaves
  // pages_messaging out of System User tokens even when the app has it; a
  // Page token generated in the app's Messenger settings always includes it.
  if (dm.page_access_token) return dm.page_access_token;
  const { data, error } = await getSupabase()
    .from('social_accounts')
    .select('*')
    .eq('platform', 'facebook')
    .eq('account_id', dm.page_id)
    .eq('active', true)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error(`No active social_accounts row for Facebook Page ${dm.page_id}`);
  return pageToken(data as SocialAccount);
}
