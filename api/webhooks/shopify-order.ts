import type { VercelRequest, VercelResponse } from '@vercel/node';
import { readRawBody, verifyShopifySignature } from '../../lib/verify';
import { getClientBySlug } from '../../lib/clients';
import { getSupabase } from '../../lib/supabase';
import { sendWhatsAppTemplate } from '../../lib/whatsapp';
import { toWhatsAppNumber } from '../../lib/phone';
import { formatAmount } from '../../lib/money';

/**
 * Shopify "orders/create" webhook. Configure this per client at
 * /api/webhooks/shopify-order?client=<slug> — Shopify webhooks don't carry
 * a client identifier on their own, so the URL itself does.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).send('Method not allowed');
    return;
  }

  const slug = req.query.client as string | undefined;
  if (!slug) {
    res.status(400).send('Missing ?client= query param');
    return;
  }

  const client = await getClientBySlug(slug);
  if (!client) {
    res.status(404).send('Unknown client');
    return;
  }

  console.log(`shopify-order webhook received for client ${slug}, topic ${req.headers['x-shopify-topic'] ?? 'unknown'}`);
  const rawBody = await readRawBody(req);
  const hmac = req.headers['x-shopify-hmac-sha256'] as string | undefined;

  if (!client.shopify_webhook_secret || !verifyShopifySignature(rawBody, hmac, client.shopify_webhook_secret)) {
    // Logged so a wrong shopify_webhook_secret shows up in the Vercel logs
    // instead of every order silently getting no message.
    console.error(`shopify-order webhook: invalid signature for client ${slug} (check shopify_webhook_secret)`);
    res.status(401).send('Invalid signature');
    return;
  }

  // Do all the work before responding — see the comment in
  // api/webhooks/whatsapp.ts for why "respond early, keep working after" is
  // not safe on Vercel.
  try {
    const order = JSON.parse(rawBody.toString('utf8'));
    const rawPhone: string | undefined =
      order?.customer?.phone || order?.phone || order?.shipping_address?.phone || order?.billing_address?.phone;
    if (!rawPhone) {
      console.error('Order has no phone number, cannot WhatsApp it', order?.id);
      res.status(200).send('OK');
      return;
    }
    const phone = toWhatsAppNumber(rawPhone);

    if (!client.order_confirmation_template) {
      console.error('No order_confirmation_template configured for client', slug);
      res.status(200).send('OK');
      return;
    }

    // Shopify redelivers a webhook it thinks failed. An order already in the
    // table has had its confirmation, so don't send it twice.
    const supabase = getSupabase();
    const { data: existing } = await supabase
      .from('orders')
      .select('id')
      .eq('client_id', client.id)
      .eq('shopify_order_id', String(order.id))
      .maybeSingle();
    if (existing) {
      res.status(200).send('OK');
      return;
    }

    const orderNumber: string = order.name ?? String(order.order_number ?? '');
    const total: string = formatAmount(order.total_price);
    const orderStatusUrl: string | null = order.order_status_url ?? null;
    // {{3}} in the template — a guest checkout (no order.customer) still has
    // a shipping/billing address, so fall back through those before giving
    // up and using a generic greeting.
    const customerFirstName: string =
      order.customer?.first_name ||
      order.shipping_address?.first_name ||
      order.billing_address?.first_name ||
      'there';

    await sendWhatsAppTemplate(
      client.whatsapp_phone_number_id,
      client.whatsapp_access_token,
      phone,
      client.order_confirmation_template,
      'en',
      [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: orderNumber },
            { type: 'text', text: total },
            { type: 'text', text: customerFirstName },
          ],
        },
        // Fills the template's "Track my order" URL button. The template's
        // base URL (set when it was created in Meta Business Manager) is
        // https://<deployment>/track/<slug>/ — this is just the suffix, the
        // Shopify order id, which /api/track looks up in the orders table.
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: String(order.id) }],
        },
      ]
    );

    await supabase.from('orders').upsert(
      {
        client_id: client.id,
        shopify_order_id: String(order.id),
        customer_phone: phone,
        status: 'confirmed',
        order_status_url: orderStatusUrl,
        order_name: orderNumber || null,
        customer_first_name: customerFirstName === 'there' ? null : customerFirstName,
      },
      { onConflict: 'client_id,shopify_order_id' }
    );

    res.status(200).send('OK');
  } catch (err) {
    console.error('shopify-order webhook error', err);
    res.status(200).send('OK');
  }
}
