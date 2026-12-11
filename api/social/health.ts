import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { runHealthCheck } from '../../lib/social/health';

/** POST /api/social/health - check every connected social account and sync recent posts. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });
  try {
    const accounts = await runHealthCheck();
    return res.status(200).json({ ok: accounts.every((a) => a.ok), accounts });
  } catch (err) {
    console.error('social health failed', err);
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}
