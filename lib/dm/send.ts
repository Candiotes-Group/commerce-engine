import { graph } from '../social/graph';
import { dmPageToken, type DmChannel } from './channels';

// Meta's limits: 2000 characters on Messenger, 1000 bytes (UTF-8) on
// Instagram. Both are measured in bytes here, with a margin.
const MAX_BYTES = { messenger: 1900, instagram: 950 } as const;

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** Splits a reply into message-sized pieces at paragraph, then sentence, then word breaks. */
export function splitReply(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (bytes(rest) > maxBytes) {
    // Longest prefix that fits.
    let n = Math.min(rest.length, maxBytes);
    while (n > 1 && bytes(rest.slice(0, n)) > maxBytes) n--;
    const window = rest.slice(0, n);
    const min = n * 0.4;
    let cut = window.lastIndexOf('\n\n');
    if (cut < min) cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! ')) + 1;
    if (cut < min) cut = window.lastIndexOf(' ');
    if (cut < min) cut = n;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Sends one reply to a customer who has just messaged in (inside Meta's
 * 24-hour window, so messaging_type RESPONSE). Returns Meta's message id
 * for each piece sent, so their echoes can be recognised as ours.
 */
export async function sendDm(
  dm: DmChannel,
  recipientId: string,
  text: string,
  onSent: (piece: { text: string; id: string }) => Promise<void>
): Promise<Array<{ text: string; id: string }>> {
  const token = await dmPageToken(dm);
  const sent: Array<{ text: string; id: string }> = [];
  for (const piece of splitReply(text, MAX_BYTES[dm.channel])) {
    const r = await graph('POST', `${dm.page_id}/messages`, token, {
      recipient: JSON.stringify({ id: recipientId }),
      messaging_type: 'RESPONSE',
      message: JSON.stringify({ text: piece }),
    });
    const done = { text: piece, id: String(r.message_id) };
    sent.push(done);
    // Recorded before the next piece goes, so its echo is never mistaken for a person.
    await onSent(done);
  }
  return sent;
}
