import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { runPublisher } from '../../lib/social/runner';
import { runHealthCheck } from '../../lib/social/health';
import { importPlans } from '../../lib/social/plans';

/**
 * The social endpoints pg_cron calls (one function for all three; Vercel
 * Hobby allows 12 functions per deployment).
 *   POST /api/social/run     - publish due posts and carry out requested deletes
 *   POST /api/social/health  - check every connected social account and sync recent posts
 *   POST /api/social/import  - read new or changed weekly plans from Drive as drafts
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });
  const action = Array.isArray(req.query.action) ? req.query.action[0] : req.query.action;
  try {
    if (action === 'run') {
      const results = await runPublisher();
      return res.status(200).json({ ok: true, results });
    }
    if (action === 'health') {
      const accounts = await runHealthCheck();
      return res.status(200).json({ ok: accounts.every((a) => a.ok), accounts });
    }
    if (action === 'import') {
      const results = await importPlans(Date.now() + 45_000);
      return res.status(200).json({ ok: true, results });
    }
    return res.status(404).json({ error: 'unknown action' });
  } catch (err) {
    console.error(`social ${action} failed`, err);
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}
