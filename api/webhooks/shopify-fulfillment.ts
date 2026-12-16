import type { VercelRequest, VercelResponse } from '@vercel/node';
import { readRawBody, verifyShopifySignature } from '../../lib/verify';
import { getClientBySlug } from '../../lib/clients';
import { getSupabase } from '../../lib/supabase';
import { sendWhatsAppTemplate } from '../../lib/whatsapp';
import { toWhatsAppNumber } from '../../lib/phone';

/**
 * Shopify "fulfillments/create" or "orders/fulfilled" webhook — fires when an order ships.
 * Configure per client at /api/webhooks/shopify-fulfillment?client=<slug>.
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

  console.log(`shopify-fulfillment webhook received for client ${slug}, topic ${req.headers['x-shopify-topic'] ?? 'unknown'}`);
  const rawBody = await readRawBody(req);
  const hmac = req.headers['x-shopify-hmac-sha256'] as string | undefined;

  if (!client.shopify_webhook_secret || !verifyShopifySignature(rawBody, hmac, client.shopify_webhook_secret)) {
    // Logged so a wrong shopify_webhook_secret shows up in the Vercel logs
    // instead of every order silently getting no message.
    console.error(`shopify-fulfillment webhook: invalid signature for client ${slug} (check shopify_webhook_secret)`);
    res.status(401).send('Invalid signature');
    return;
  }

  // Do all the work before responding — see the comment in
  // api/webhooks/whatsapp.ts for why "respond early, keep working after" is
  // not safe on Vercel.
  try {
    const payload = JSON.parse(rawBody.toString('utf8'));
    const topic = String(req.headers['x-shopify-topic'] ?? '');
    // Two Shopify webhook events can point here. "fulfillments/create"
    // sends a fulfillment (order_id, destination, tracking_*). "orders/fulfilled"
    // (what Shopify admin calls "Order fulfillment") sends the whole order,
    // with its fulfillments in an array and the address under
    // shipping_address. Read either into the same shape.
    const isOrderPayload = topic === 'orders/fulfilled' || (payload?.order_id == null && Array.isArray(payload?.fulfillments));
    const latest = isOrderPayload && Array.isArray(payload.fulfillments) && payload.fulfillments.length
      ? payload.fulfillments[payload.fulfillments.length - 1]
      : null;
    const fulfillment = isOrderPayload
      ? {
          id: latest?.id,
          order_id: payload.id,
          destination: payload.shipping_address,
          tracking_number: latest?.tracking_number,
          tracking_url: latest?.tracking_url,
          tracking_urls: latest?.tracking_urls,
        }
      : payload;
    // "#1003" from the order payload; a fulfillment's name is "#1003.1".
    const orderName: string | null = isOrderPayload
      ? payload.name ?? null
      : typeof payload.name === 'string' ? payload.name.replace(/\.\d+$/, '') : null;
    const supabase = getSupabase();
    // The order confirmation stored the customer's number; use it when the
    // fulfillment's shipping address carries none.
    const { data: orderRow } = await supabase
      .from('orders')
      .select('customer_phone')
      .eq('client_id', client.id)
      .eq('shopify_order_id', String(fulfillment.order_id))
      .maybeSingle();
    const rawPhone: string | undefined = fulfillment?.destination?.phone || orderRow?.customer_phone || undefined;
    if (!rawPhone) {
      console.error('Fulfillment has no phone number, cannot WhatsApp it', fulfillment?.order_id);
      res.status(200).send('OK');
      return;
    }
    const phone = toWhatsAppNumber(rawPhone);

    if (!client.shipping_update_template) {
      console.error('No shipping_update_template configured for client', slug);
      res.status(200).send('OK');
      return;
    }

    const trackingNumber: string = fulfillment.tracking_number || 'N/A';
    const trackingUrl: string =
      fulfillment.tracking_url || (Array.isArray(fulfillment.tracking_urls) ? fulfillment.tracking_urls[0] : '') || '';
    // WhatsApp refuses an empty template variable, so with no courier link
    // {{2}} points at our own track link, which falls back to the Shopify
    // order-status page.
    const trackLink = `https://${req.headers.host}/api/track/${slug}/${fulfillment.order_id}`;
    // {{3}} in the template — the fulfillment payload's "destination" is the
    // shipping address, which carries first_name/last_name directly.
    const customerFirstName: string = fulfillment.destination?.first_name || 'there';

    await sendWhatsAppTemplate(
      client.whatsapp_phone_number_id,
      client.whatsapp_access_token,
      phone,
      client.shipping_update_template,
      'en',
      [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: trackingNumber },
            { type: 'text', text: trackingUrl || trackLink },
            { type: 'text', text: customerFirstName },
          ],
        },
        // Same "Track my order" button as the confirmation template — once
        // this fires, /api/track for this order starts resolving to the
        // real courier tracking_url instead of the Shopify order-status page.
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: String(fulfillment.order_id) }],
        },
      ]
    );

    await supabase
      .from('orders')
      .update({
        status: 'shipped',
        tracking_number: trackingNumber,
        tracking_url: trackingUrl || null,
        // Used by /api/orders/check-delivered for the "order completed" message.
        ...(orderName ? { order_name: orderName } : {}),
        customer_first_name: customerFirstName === 'there' ? null : customerFirstName,
      })
      .eq('client_id', client.id)
      .eq('shopify_order_id', String(fulfillment.order_id));

    res.status(200).send('OK');
  } catch (err) {
    console.error('shopify-fulfillment webhook error', err);
    res.status(200).send('OK');
  }
}
