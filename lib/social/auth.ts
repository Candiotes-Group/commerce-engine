import crypto from 'node:crypto';
import type { VercelRequest } from '@vercel/node';

/**
 * The social endpoints change public accounts, so only callers holding
 * SOCIAL_CRON_SECRET (pg_cron, via Supabase Vault) may call them.
 */
export function isAuthorised(req: VercelRequest): boolean {
  const secret = process.env.SOCIAL_CRON_SECRET?.trim();
  if (!secret || secret.length < 32) return false;
  const header = req.headers.authorization ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}
