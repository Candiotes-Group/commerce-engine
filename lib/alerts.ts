import { getSupabase } from './supabase';

/**
 * Tells a person at Candiotes Group that something needs them. Before this,
 * every failure here ended in a console.error or a database column, and
 * nobody was told.
 *
 * Each alert is stored in the `alerts` table (supabase/alerts.sql) and sent
 * on through whichever channels are configured:
 *
 *  - Nextcloud Talk: ALERT_TALK_ROOM (the room token, the last part of the
 *    room's link), ALERT_TALK_USER and ALERT_TALK_APP_PASSWORD (a Nextcloud
 *    user that is a member of that room, with an app password). The server
 *    is NEXTCLOUD_URL, or ALERT_TALK_URL if Talk lives elsewhere.
 *  - Email through Resend: RESEND_API_KEY, ALERT_EMAIL_TO (comma-separated)
 *    and ALERT_EMAIL_FROM (an address on a domain verified in Resend).
 *
 * With neither set, alerts are only stored. The same dedupe key is sent at
 * most once every 6 hours; repeats are counted on the stored row.
 *
 * Never put customer message text, full phone numbers or secrets in an
 * alert: use maskId() for any customer identifier.
 *
 * alert() never throws, so it is safe to call from any error path.
 */

export type AlertKind =
  | 'bot_reply_failed'        // Claude failed, the customer got the "team will follow up" message
  | 'bot_send_failed'         // the reply could not be delivered to the customer
  | 'unknown_number'          // a WhatsApp event for a number no client is set up for
  | 'bad_signature'           // a webhook whose signature didn't match (wrong secret, or not from Meta/Shopify)
  | 'dm_channel_missing'      // an Instagram/Messenger event for an account with no dm_channels row
  | 'order_message_failed'    // order confirmation / shipping / completed message not sent
  | 'order_missing_phone'     // an order or fulfillment with no phone number
  | 'order_setup_missing'     // a template or courier key that isn't set up
  | 'post_needs_check'        // the publisher couldn't tell whether a post went live
  | 'post_failed'             // a post or delete failed
  | 'publisher_failed'        // the publisher run itself crashed
  | 'connection_check_failed' // a social account or LinkedIn sign-in failed its daily check
  | 'intake_submitted'        // a new client sent their intake page
  | 'plan_blocked';           // something was refused because the client's plan doesn't include it

export interface AlertInput {
  kind: AlertKind;
  title: string;
  detail?: string;
  client?: string | null;
  /** Same key = same problem; sent at most once per 6 hours. Defaults to kind + client. */
  key?: string;
  severity?: 'urgent' | 'info';
}

const RESEND_HOURS = 6;
const SEND_TIMEOUT_MS = 5000;

/** Last 4 characters of a phone number or Meta id, so an alert never carries the whole thing. */
export function maskId(id: string | null | undefined): string {
  const s = String(id ?? '');
  return s.length > 4 ? `…${s.slice(-4)}` : s || 'unknown';
}

export async function alert(input: AlertInput): Promise<void> {
  try {
    const severity = input.severity ?? 'urgent';
    const key = (input.key ?? `${input.kind}:${input.client ?? '-'}`).slice(0, 300);
    const title = input.title.slice(0, 200);
    const detail = input.detail ? input.detail.slice(0, 1000) : null;
    console.error(`ALERT [${input.kind}] ${input.client ?? ''} ${title}${detail ? ` - ${detail}` : ''}`);

    const db = getSupabase();
    const since = new Date(Date.now() - RESEND_HOURS * 3600_000).toISOString();
    const { data: recent, error: findErr } = await db
      .from('alerts').select('id, repeats').eq('dedupe_key', key).gte('created_at', since)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (findErr) console.error('alerts: lookup failed (has supabase/alerts.sql been run?)', findErr.message);

    if (recent) {
      await db.from('alerts').update({ repeats: (recent.repeats ?? 0) + 1, last_seen_at: new Date().toISOString() }).eq('id', recent.id);
      return;
    }

    const { data: row } = await db.from('alerts').insert({
      client_slug: input.client ?? null, kind: input.kind, severity, title, detail, dedupe_key: key,
    }).select('id').maybeSingle();

    const text = formatAlert({ ...input, severity, title, detail: detail ?? undefined });
    const sentVia: string[] = [];
    const errors: string[] = [];
    await Promise.all([
      sendTalk(text).then((ok) => ok && sentVia.push('talk')).catch((e) => errors.push(`talk: ${(e as Error).message}`)),
      sendEmail(`[Candiotes alert] ${input.client ? `${input.client}: ` : ''}${title}`, text)
        .then((ok) => ok && sentVia.push('email')).catch((e) => errors.push(`email: ${(e as Error).message}`)),
    ]);
    if (row?.id) {
      await db.from('alerts').update({
        sent_at: sentVia.length ? new Date().toISOString() : null,
        sent_via: sentVia,
        send_error: errors.length ? errors.join('; ').slice(0, 1000) : null,
      }).eq('id', row.id);
    }
    if (errors.length) console.error('alerts: sending failed', errors.join('; '));
  } catch (err) {
    console.error('alerts: could not record or send alert', err);
  }
}

function formatAlert(a: AlertInput & { severity: 'urgent' | 'info' }): string {
  const head = a.severity === 'urgent' ? 'Needs you' : 'For your information';
  return [`${head}: ${a.title}`, a.client ? `Client: ${a.client}` : null, a.detail ?? null]
    .filter(Boolean).join('\n');
}

function withTimeout(): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

/** Posts to a Nextcloud Talk room. Returns false when Talk isn't configured. */
async function sendTalk(message: string): Promise<boolean> {
  const room = process.env.ALERT_TALK_ROOM?.trim();
  const user = process.env.ALERT_TALK_USER?.trim();
  const pass = process.env.ALERT_TALK_APP_PASSWORD?.trim();
  const base = (process.env.ALERT_TALK_URL || process.env.NEXTCLOUD_URL || '').trim().replace(/\/+$/, '');
  if (!room || !user || !pass || !base) return false;

  const t = withTimeout();
  try {
    const res = await fetch(`${base}/ocs/v2.php/apps/spreed/api/v1/chat/${encodeURIComponent(room)}`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
        'OCS-APIRequest': 'true',
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: message.slice(0, 32000) }),
      signal: t.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } finally {
    t.done();
  }
}

/** Sends an email through Resend. Returns false when email isn't configured. */
async function sendEmail(subject: string, text: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY?.trim();
  const to = (process.env.ALERT_EMAIL_TO ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const from = process.env.ALERT_EMAIL_FROM?.trim();
  if (!key || !to.length || !from) return false;

  const t = withTimeout();
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject: subject.slice(0, 200), text }),
      signal: t.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } finally {
    t.done();
  }
}
