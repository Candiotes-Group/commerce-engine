import { getSupabase } from './supabase';

/** 'draft' = a reply the bot would have sent, stored for review, never sent. */
export type MessageRole = 'customer' | 'bot' | 'human' | 'draft';
export type ConversationStatus = 'bot' | 'human' | 'closed';
export type Channel = 'whatsapp' | 'messenger' | 'instagram';

export interface Conversation {
  id: string;
  client_id: string;
  channel: Channel;
  customer_phone: string; // WhatsApp number, or Meta's PSID / IGSID on Messenger and Instagram
  status: ConversationStatus;
}

/**
 * One row per (client, channel, customer) — the whole point of a "same
 * number, one thread" experience. Creates it on the customer's first message.
 */
export async function getOrCreateConversation(
  clientId: string,
  customerId: string,
  channel: Channel = 'whatsapp'
): Promise<Conversation> {
  const supabase = getSupabase();

  const find = () =>
    supabase
      .from('conversations')
      .select('*')
      .eq('client_id', clientId)
      .eq('channel', channel)
      .eq('customer_phone', customerId)
      .maybeSingle();

  const { data: existing, error: findError } = await find();
  if (findError) throw findError;
  if (existing) return existing as Conversation;

  const { data: created, error: insertError } = await supabase
    .from('conversations')
    .insert({ client_id: clientId, channel, customer_phone: customerId, status: 'bot' })
    .select()
    .single();

  if (insertError) {
    // Two messages from a new customer arrived at once and the other one
    // created the row first.
    if (insertError.code === '23505') {
      const { data: again, error: againError } = await find();
      if (againError) throw againError;
      if (again) return again as Conversation;
    }
    throw insertError;
  }
  return created as Conversation;
}

/** Oldest-first, ready to hand straight to Claude as conversation history. Drafts are left out. */
export async function getRecentMessages(
  conversationId: string,
  limit = 12
): Promise<Array<{ role: MessageRole; content: string }>> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('messages')
    .select('role, content')
    .eq('conversation_id', conversationId)
    .in('role', ['customer', 'bot', 'human'])
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) throw error;
  return (data || []).reverse() as Array<{ role: MessageRole; content: string }>;
}

/**
 * Returns false when this Meta message id was already stored — i.e. Meta
 * redelivered a webhook we already handled — so the caller can skip it
 * rather than reply a second time.
 */
export async function saveMessage(
  conversationId: string,
  role: MessageRole,
  content: string,
  metaMessageId?: string
): Promise<boolean> {
  const supabase = getSupabase();
  const { error } = await supabase.from('messages').insert({
    conversation_id: conversationId,
    role,
    content,
    meta_message_id: metaMessageId || null,
  });
  if (error) {
    if (error.code === '23505') return false; // unique violation: duplicate delivery
    throw error;
  }

  await supabase
    .from('conversations')
    .update({ last_message_at: new Date().toISOString() })
    .eq('id', conversationId);
  return true;
}

/** Flips a conversation to human-handled — the bot stops auto-replying. */
export async function markHandedToHuman(conversationId: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('conversations')
    .update({ status: 'human' })
    .eq('id', conversationId);
  if (error) throw error;
}

/** True when this Meta message id is already stored (e.g. our own reply, seen again as an echo). */
export async function hasMetaMessage(metaMessageId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('messages')
    .select('id')
    .eq('meta_message_id', metaMessageId)
    .maybeSingle();
  if (error) throw error;
  return !!data;
}
