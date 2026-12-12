import type { VercelRequest, VercelResponse } from '@vercel/node';
import metadata from '../../lib/connector/handlers/metadata';
import protectedResource from '../../lib/connector/handlers/protected-resource';
import register from '../../lib/connector/handlers/register';
import authorize from '../../lib/connector/handlers/authorize';
import token from '../../lib/connector/handlers/token';

/**
 * All OAuth endpoints in one function: Vercel's Hobby plan allows at most
 * 12 functions per deployment, so they share this dynamic route.
 */
const ROUTES: Record<string, (req: VercelRequest, res: VercelResponse) => unknown> = {
  metadata,
  'protected-resource': protectedResource,
  register,
  authorize,
  token,
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = String(req.query.action ?? '');
  const route = ROUTES[action];
  if (!route) return res.status(404).json({ error: 'not_found' });
  return route(req, res);
}
