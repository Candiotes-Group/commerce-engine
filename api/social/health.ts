import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAuthorised } from '../../lib/social/auth';
import { runHealthCheck } from '../../lib/social/health';
import { alert } from '../../lib/alerts';

/** POST /api/social/health - check every connected social account and sync recent posts. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!isAuthorised(req)) return res.status(401).json({ error: 'unauthorised' });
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
