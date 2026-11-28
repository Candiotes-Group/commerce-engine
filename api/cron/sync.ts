import type { VercelRequest, VercelResponse } from '@vercel/node';
import { syncAll } from '../../lib/sync';

/**
 * Scheduled by vercel.json. Vercel sends `Authorization: Bearer $CRON_SECRET`
 * when CRON_SECRET is set as an env var; anyone else gets 401.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    res.status(401).send('Unauthorized');
    return;
  }

  try {
    const results = await syncAll(7);
    res.status(200).json({
      ok: results.every((r) => r.status === 'ok'),
      integrations: results.length,
      failed: results.filter((r) => r.status === 'error'),
    });
  } catch (err: any) {
    console.error('cron sync error', err);
    res.status(500).json({ ok: false, error: String(err?.message ?? err) });
  }
}
