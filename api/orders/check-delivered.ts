import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { getSupabase } from '../../lib/supabase';
import { sendWhatsAppTemplate } from '../../lib/whatsapp';
import { getTcgTracking, tcgApiKeyFor } from '../../lib/courier/tcg';
import type { ClientConfig } from '../../lib/clients';
import { alert } from '../../lib/alerts';
import { clientHas } from '../../lib/plans';

/**
 * POST /api/orders/check-delivered, called by pg_cron (see
 * supabase/order-delivered.sql) with the same SOCIAL_CRON_SECRET bearer
 * token as the social publisher.
 *
 * For every client with an order_completed_template and a Courier Guy API
 * key, looks at its shipped orders that carry a courier tracking number,
 * asks The Courier Guy whether each was delivered, and sends the "order
 * completed" WhatsApp template once per order.
 */
const LOOKBACK_DAYS = 30;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });

  const supabase = getSupabase();
  const { data: clients, error } = await supabase
    .from('clients')
    .select('*')
    .eq('active', true)
    .not('order_completed_template', 'is', null);
  if (error) {
    console.error('check-delivered: clients lookup failed', error);
    return res.status(500).json({ ok: false });
  }

  const results: Array<{ client: string; order: string; outcome: string }> = [];
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400_000).toISOString();

  for (const client of (clients ?? []) as Array<ClientConfig & { order_completed_template: string }>) {
    if (!(await clientHas(client.slug, 'customer_assistant', 'A WhatsApp "order completed" message'))) continue;
    const apiKey = tcgApiKeyFor(client.slug);
    if (!apiKey) {
      console.error(`check-delivered: no Courier Guy API key set for client ${client.slug}`);
      await alert({
        kind: 'order_setup_missing', client: client.slug, key: `order_setup_missing:${client.slug}:tcg_key`,
        title: '"Order completed" messages are switched on but there is no Courier Guy API key',
        detail: `Set TCG_API_KEY_${client.slug.toUpperCase().replace(/-/g, '_')} in Vercel.`,
      });
      continue;
    }

    const { data: orders, error: ordersError } = await supabase
      .from('orders')
      .select('shopify_order_id, customer_phone, tracking_number, order_name, customer_first_name')
      .eq('client_id', client.id)
      .eq('status', 'shipped')
      .is('completed_sent_at', null)
      .not('tracking_number', 'is', null)
      .neq('tracking_number', 'N/A')
      .gte('created_at', since);
    if (ordersError) {
      console.error(`check-delivered: orders lookup failed for ${client.slug}`, ordersError);
      continue;
    }

    for (const order of orders ?? []) {
      try {
        const tracking = await getTcgTracking(apiKey, order.tracking_number as string);
        if (!tracking.delivered) {
          results.push({ client: client.slug, order: order.shopify_order_id, outcome: tracking.status ?? 'unknown' });
          continue;
        }
        if (!order.customer_phone) {
          console.error('check-delivered: delivered order has no phone', order.shopify_order_id);
          continue;
        }

        await sendWhatsAppTemplate(
          client.whatsapp_phone_number_id,
          client.whatsapp_access_token,
          order.customer_phone,
          client.order_completed_template,
          'en',
          [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: order.customer_first_name || 'there' },
                { type: 'text', text: order.order_name || 'order' },
              ],
            },
          ]
        );

        const now = new Date().toISOString();
        await supabase
          .from('orders')
          .update({ status: 'delivered', delivered_at: tracking.deliveredAt ?? now, completed_sent_at: now })
          .eq('client_id', client.id)
          .eq('shopify_order_id', order.shopify_order_id);
        results.push({ client: client.slug, order: order.shopify_order_id, outcome: 'completed message sent' });
      } catch (err) {
        console.error(`check-delivered: order ${order.shopify_order_id} for ${client.slug} failed`, err);
        await alert({
          kind: 'order_message_failed', client: client.slug,
          key: `order_message_failed:${client.slug}:completed:${order.shopify_order_id}`,
          title: `The "order completed" check failed for order ${order.order_name ?? order.shopify_order_id}`,
          detail: `${(err as Error).message.slice(0, 300)}`,
        });
        results.push({ client: client.slug, order: order.shopify_order_id, outcome: 'error' });
      }
    }
  }

  return res.status(200).json({ ok: true, results });
}
