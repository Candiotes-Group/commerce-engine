import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { runPublisher } from '../../lib/social/runner';
import { alert } from '../../lib/alerts';

/** POST /api/social/run - publish due posts and carry out requested deletes. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });
  try {
    const results = await runPublisher();
    for (const r of results) {
      if (r.outcome !== 'needs_check' && r.outcome !== 'failed' && r.outcome !== 'error' && r.outcome !== 'delete_failed') continue;
      await alert({
        kind: r.outcome === 'needs_check' ? 'post_needs_check' : 'post_failed',
        key: `post:${r.id}:${r.outcome}`,
        title: r.outcome === 'needs_check'
          ? `A ${r.platform} ${r.kind} may or may not have gone live: check it`
          : `A ${r.platform} ${r.kind} did not go out (${r.outcome})`,
        detail: `Post ${r.id}. ${(r.detail ?? '').slice(0, 300)} Use list_posts and resolve_needs_check from the client's seat.`,
      });
    }
    return res.status(200).json({ ok: true, results });
  } catch (err) {
    console.error('social run failed', err);
    await alert({
      kind: 'publisher_failed', key: 'publisher_failed',
      title: 'The social publisher run failed',
      detail: (err as Error).message.slice(0, 300),
    });
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}
