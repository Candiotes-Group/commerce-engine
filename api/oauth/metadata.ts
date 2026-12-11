import type { VercelRequest, VercelResponse } from '@vercel/node';
import { baseUrl, cors, SCOPE } from '../../lib/connector/oauth';

/** RFC 8414 authorization server metadata (served at /.well-known/oauth-authorization-server). */
export default function handler(req: VercelRequest, res: VercelResponse) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  const base = baseUrl(req);
  res.status(200).json({
    issuer: base,
    authorization_endpoint: `${base}/api/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
  });
}
