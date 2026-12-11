import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { runPublisher } from '../../lib/social/runner';

/** POST /api/social/run - publish due posts and carry out requested deletes. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });
  try {
    const results = await runPublisher();
    return res.status(200).json({ ok: true, results });
  } catch (err) {
    console.error('social run failed', err);
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}
