import type { VercelRequest, VercelResponse } from '@vercel/node';
import { baseUrl, cors, mcpUrl, SCOPE } from '../../lib/connector/oauth';

/** RFC 9728 protected resource metadata for /api/mcp. */
export default function handler(req: VercelRequest, res: VercelResponse) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  res.status(200).json({
    resource: mcpUrl(req),
    authorization_servers: [baseUrl(req)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Commerce Engine social publisher',
  });
}
