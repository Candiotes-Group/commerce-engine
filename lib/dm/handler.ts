import { verifyMetaSignature } from '../verify';
import { getBotReply, type ChatMessage } from '../claude';
import {
  getOrCreateConversation,
  getRecentMessages,
  hasMetaMessage,
  markHandedToHuman,
  saveMessage,
} from '../conversations';
import { getDmChannel, type DmChannel, type DmChannelKind } from './channels';
import { sendDm } from './send';

/**
 * Instagram DMs and Facebook Messenger. Meta sends both to the same webhook
 * URL as WhatsApp; the payload's `object` tells them apart ("instagram" /
 * "page" vs "whatsapp_business_account").
 *
 * Nothing reaches a customer unless that channel's dm_channels row is in
 * mode 'live', or 'test' and the customer is a listed test account.
 */
export function isDmPayload(payload: any): boolean {
  return payload?.object === 'page' || payload?.object === 'instagram';
}

export async function handleDmWebhook(payload: any, rawBody: Buffer, signature: string | undefined): Promise<void> {
  const channel: DmChannelKind = payload.object === 'page' ? 'messenger' : 'instagram';

  for (const entry of payload.entry ?? []) {
    const accountId = String(entry.id ?? '');
    const dm = await getDmChannel(channel, accountId);
    if (!dm) {
      console.error(`dm webhook: no dm_channels row for ${channel} ${accountId}`);
      continue;
    }

    // Own secret on the row, else the agency app's (when the row is on it), else the client's WhatsApp app.
    const agency = dm.meta_app_id && dm.meta_app_id === process.env.META_APP_ID?.trim() ? process.env.META_APP_SECRET?.trim() : undefined;
    const secret = dm.meta_app_secret || agency || dm.client.meta_app_secret;
    if (!verifyMetaSignature(rawBody, signature, secret)) {
      console.error(`dm webhook: invalid signature for ${dm.client.slug} ${channel} (check dm_channels.meta_app_secret)`);
      continue;
    }

    // `standby` holds events while another app owns the thread (handover
    // protocol). We only act on `messaging`.
    for (const event of entry.messaging ?? []) {
      try {
        await handleEvent(dm, event);
      } catch (err) {
        console.error(`dm webhook: event failed for ${dm.client.slug} ${channel}`, err);
      }
    }
  }
}

async function handleEvent(dm: DmChannel, event: any): Promise<void> {
  const msg = event.message;
  // Reads, deliveries, reactions, postbacks, referrals: not messages.
  if (!msg || msg.is_deleted || !msg.mid) return;

  if (msg.is_echo) {
    await handleEcho(dm, event);
    return;
  }

  const customerId = String(event.sender?.id ?? '');
  if (!customerId || customerId === dm.account_id || customerId === dm.page_id) return;

  const conversation = await getOrCreateConversation(dm.client_id, customerId, dm.channel);
  const text: string | null = typeof msg.text === 'string' && msg.text.trim() ? msg.text : null;

  if (!text) {
    // Photo, voice note, sticker, shared post or story mention: keep the
    // thread intact, but don't make the bot answer it.
    const kind = msg.attachments?.[0]?.type ?? 'unsupported';
    await saveMessage(conversation.id, 'customer', `[${kind} message]`, msg.mid);
    return;
  }

  // false = Meta redelivered a message we already handled.
  const isNew = await saveMessage(conversation.id, 'customer', text, msg.mid);
  if (!isNew) return;

  if (conversation.status !== 'bot') return; // a person has this thread
  if (dm.mode === 'off' || !dm.system_prompt) return;

  const reply = await getBotReply(dm.system_prompt, await history(conversation.id));

  const send = dm.mode === 'live' || (dm.mode === 'test' && dm.test_sender_ids.includes(customerId));
  if (!send) {
    await saveMessage(conversation.id, 'draft', reply);
    return;
  }

  // Each piece is stored with Meta's id as soon as it is sent, so the echo
  // Meta sends back for our own reply is recognised and not taken for a person.
  try {
    await sendDm(dm, customerId, reply, async (piece) => {
      await saveMessage(conversation.id, 'bot', piece.text, piece.id);
    });
  } catch (err) {
    // If the send timed out, Meta may still have delivered it. Its echo then
    // has no stored id and hands the thread to a person: the safe side to fail on.
    console.error(`dm send failed for ${dm.client.slug} ${dm.channel}`, err);
    await saveMessage(conversation.id, 'draft', `[not sent: ${(err as Error).message.slice(0, 200)}]\n${reply}`);
    return;
  }
}

/**
 * Meta echoes every message the Page or Instagram account sends: ours, and
 * ones a person types in the Meta Business Suite inbox or the Instagram app.
 * A message that isn't ours means a person has taken the thread over, so the
 * bot goes quiet on it, exactly like Ledgerly on WhatsApp.
 */
async function handleEcho(dm: DmChannel, event: any): Promise<void> {
  const msg = event.message;
  const customerId = String(event.recipient?.id ?? '');
  if (!customerId) return;

  if (dm.meta_app_id && msg.app_id && String(msg.app_id) === dm.meta_app_id) return;
  if (await hasMetaMessage(msg.mid)) return;

  // Our own reply's echo can arrive before we've stored the reply's id.
  await new Promise((r) => setTimeout(r, 2500));
  if (await hasMetaMessage(msg.mid)) return;

  const conversation = await getOrCreateConversation(dm.client_id, customerId, dm.channel);
  const text = typeof msg.text === 'string' && msg.text.trim() ? msg.text : `[${msg.attachments?.[0]?.type ?? 'unsupported'} message]`;
  const isNew = await saveMessage(conversation.id, 'human', text, msg.mid);
  if (isNew && conversation.status === 'bot') {
    await markHandedToHuman(conversation.id);
    console.log(`dm: ${dm.client.slug} ${dm.channel} thread handed to a person`);
  }
}

/** The thread for Claude: starts with the customer, people's replies count as the business speaking. */
async function history(conversationId: string): Promise<ChatMessage[]> {
  const rows = await getRecentMessages(conversationId);
  const out: ChatMessage[] = rows.map((m) => ({
    role: m.role === 'customer' ? 'user' : 'assistant',
    content: m.content,
  }));
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}
