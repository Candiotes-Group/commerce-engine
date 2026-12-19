import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { importPlans } from '../../lib/social/plans';

/** POST /api/social/import - read new or changed weekly plans from Drive as drafts. Called by pg_cron. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });
  try {
    const results = await importPlans(Date.now() + 45_000);
    return res.status(200).json({ ok: true, results });
  } catch (err) {
    console.error('plan import failed', err);
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}
