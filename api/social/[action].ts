import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { runPublisher } from '../../lib/social/runner';
import { runHealthCheck } from '../../lib/social/health';
import { importPlans } from '../../lib/social/plans';
import { alert } from '../../lib/alerts';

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
  if (action === 'run') return run(res);
  if (action === 'health') return health(res);
  if (action === 'import') return importWeek(res);
  return res.status(404).json({ error: 'unknown action' });
}

async function run(res: VercelResponse) {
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

async function health(res: VercelResponse) {
  try {
    const accounts = await runHealthCheck();
    for (const a of accounts.filter((x) => !x.ok)) {
      await alert({
        kind: 'connection_check_failed', client: a.client,
        key: `connection_check_failed:${a.client}:${a.platform}:${a.account}`,
        title: `The daily ${a.platform} connection check failed`,
        detail: `${(a.error ?? '').slice(0, 300)} Posts to this account will fail until it is fixed.`,
      });
    }
    return res.status(200).json({ ok: accounts.every((a) => a.ok), accounts });
  } catch (err) {
    console.error('social health failed', err);
    await alert({
      kind: 'connection_check_failed', key: 'connection_check_failed:run',
      title: 'The daily social connection check could not run',
      detail: (err as Error).message.slice(0, 300),
    });
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}

async function importWeek(res: VercelResponse) {
  try {
    const results = await importPlans(Date.now() + 45_000);
    return res.status(200).json({ ok: true, results });
  } catch (err) {
    console.error('plan import failed', err);
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
}
