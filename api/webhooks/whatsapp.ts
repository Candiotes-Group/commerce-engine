import type { VercelRequest, VercelResponse } from '@vercel/node';
import { readRawBody, verifyMetaSignature } from '../../lib/verify';
import { getClientByPhoneNumberId } from '../../lib/clients';
import {
  getOrCreateConversation,
  getRecentMessages,
  saveMessage,
} from '../../lib/conversations';
import { getBotReply } from '../../lib/claude';
import { sendWhatsAppText } from '../../lib/whatsapp';
import { handleDmWebhook, isDmPayload } from '../../lib/dm/handler';
import { alert, maskId } from '../../lib/alerts';
import { clientHas } from '../../lib/plans';

/**
 * One shared endpoint for every client. Meta's apps (one per client, or one
 * shared with Ledgerly as discussed for Belora) all point their webhook at
 * this same URL; the incoming payload's phone_number_id tells us which
 * client it belongs to, and each client's own App Secret verifies the
 * signature — so one tenant can never forge messages for another.
 *
 * Instagram DMs and Facebook Messenger arrive here too (also served as
 * /api/webhooks/meta): see lib/dm/handler.ts. One function for all three
 * keeps us inside the Vercel Hobby plan's 12-function limit.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
    // Meta's webhook verification handshake, run once when you click
    // "Verify and save" in Meta's Configuration > Webhook screen.
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
      res.status(200).send(challenge as string);
      return;
    }
    res.status(403).send('Verification failed');
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).send('Method not allowed');
    return;
  }

  const rawBody = await readRawBody(req);
  let payload: any;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    res.status(400).send('Invalid JSON');
    return;
  }

  // IMPORTANT: do all the work before responding. Vercel can freeze/tear
  // down a serverless function right after the HTTP response is sent, so
  // responding early and then "continuing in the background" is not safe
  // here — it silently drops everything after the response. Our full
  // pipeline (Supabase lookups + one Claude call + a WhatsApp send) is a
  // couple of seconds at most, well inside what Meta tolerates before it
  // would consider retrying.
  try {
    if (isDmPayload(payload)) {
      await handleDmWebhook(payload, rawBody, req.headers['x-hub-signature-256'] as string | undefined);
      res.status(200).send('EVENT_RECEIVED');
      return;
    }

    const value = payload?.entry?.[0]?.changes?.[0]?.value;
    const phoneNumberId = value?.metadata?.phone_number_id;
    if (!phoneNumberId) {
      res.status(200).send('EVENT_RECEIVED');
      return;
    }

    const client = await getClientByPhoneNumberId(phoneNumberId);
    if (!client) {
      await alert({
        kind: 'unknown_number',
        key: `unknown_number:${phoneNumberId}`,
        title: 'WhatsApp messages are arriving for a number no client is set up for',
        detail: `Phone number id ${phoneNumberId}. Customers on it get no reply until it is added to the clients table (or the client is marked active).`,
      });
      res.status(200).send('EVENT_RECEIVED');
      return;
    }

    const signature = req.headers['x-hub-signature-256'] as string | undefined;
    if (!verifyMetaSignature(rawBody, signature, client.meta_app_secret)) {
      await alert({
        kind: 'bad_signature',
        client: client.slug,
        key: `bad_signature:whatsapp:${client.slug}`,
        title: 'WhatsApp messages were ignored because their signature did not match',
        detail: 'Check clients.meta_app_secret against the Meta app that sends this number\'s webhooks. Until it matches, customers get no reply.',
      });
      res.status(200).send('EVENT_RECEIVED');
      return;
    }

    const messages = value?.messages;
    if (!messages?.length) {
      // a status update (delivered/read), not a message
      res.status(200).send('EVENT_RECEIVED');
      return;
    }

    for (const msg of messages) {
      const from: string = msg.from;
      const text: string =
        msg.text?.body ?? msg.interactive?.button_reply?.title ?? msg.button?.text ?? null;

      const conversation = await getOrCreateConversation(client.id, from);

      if (!text) {
        // Image/voice/document etc. — log a placeholder so the thread stays
        // intact, but don't attempt to make Claude respond to it yet.
        await saveMessage(conversation.id, 'customer', '[unsupported message type]', msg.id);
        continue;
      }

      // false = Meta redelivered a message we already handled; don't reply twice.
      const isNew = await saveMessage(conversation.id, 'customer', text, msg.id);
      if (!isNew) continue;

      if (conversation.status !== 'bot') {
        // A human has taken this conversation over (or it was closed): stay silent.
        continue;
      }

      // The assistant is part of Growth and Scale (supabase/plans.sql).
      if (!(await clientHas(client.slug, 'customer_assistant', 'A WhatsApp bot reply'))) continue;

      const history = await getRecentMessages(conversation.id);
      const claudeHistory = history.map((m) => ({
        role: (m.role === 'customer' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m.content,
      }));

      const reply = await getBotReply(client.system_prompt, claudeHistory, {
        client: client.slug, channel: 'WhatsApp', customerId: from,
      });
      try {
        await sendWhatsAppText(client.whatsapp_phone_number_id, client.whatsapp_access_token, from, reply);
      } catch (err) {
        await saveMessage(conversation.id, 'draft', `[not sent: ${(err as Error).message.slice(0, 200)}]\n${reply}`);
        await alert({
          kind: 'bot_send_failed',
          client: client.slug,
          key: `bot_send_failed:${client.slug}:whatsapp:${from}`,
          title: 'A WhatsApp customer got no reply: the send failed',
          detail: `Customer ${maskId(from)}. ${(err as Error).message.slice(0, 300)}. The reply is saved as a draft; answer them from the inbox.`,
        });
        continue;
      }
      await saveMessage(conversation.id, 'bot', reply);
    }

    res.status(200).send('EVENT_RECEIVED');
  } catch (err) {
    console.error('whatsapp webhook error', err);
    // Still 200 — Meta retries aggressively on non-200, and a retry here
    // would mean re-processing (and possibly double-replying to) the same
    // message rather than fixing whatever actually went wrong.
    res.status(200).send('EVENT_RECEIVED');
  }
}
