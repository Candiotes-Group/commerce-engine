import type { VercelRequest, VercelResponse } from '@vercel/node';
import { baseUrl, clientForBearer, cors, resourceMetadataUrl, SCOPE } from '../lib/connector/oauth';
import { callTool, toolsFor } from '../lib/connector/registry';
import { isAgency } from '../lib/connector/onboarding-tools';

/**
 * Remote MCP server (Streamable HTTP, stateless, JSON responses). Added to
 * a client's Claude seat as a custom connector; the seat signs in once per
 * business through /api/oauth/authorize.
 */
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26'];

export default async function handler(req: VercelRequest, res: VercelResponse) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET' || req.method === 'DELETE') return res.status(405).setHeader('Allow', 'POST').end();
  if (req.method !== 'POST') return res.status(405).end();

  const slug = await clientForBearer(req);
  if (!slug) {
    res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl(req)}", scope="${SCOPE}"`);
    return res.status(401).json({ error: 'unauthorized' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const messages = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const m of messages) {
    const r = await handle(slug, m, baseUrl(req));
    if (r) replies.push(r);
  }
  if (!replies.length) return res.status(202).end(); // notifications only
  res.setHeader('Content-Type', 'application/json');
  return res.status(200).json(Array.isArray(body) ? replies : replies[0]);
}

async function handle(slug: string, m: any, base: string) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
    return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  }
  const isNotification = m.id === undefined || m.id === null;
  const ok = (result: unknown) => (isNotification ? null : { jsonrpc: '2.0', id: m.id, result });
  const fail = (code: number, message: string) => (isNotification ? null : { jsonrpc: '2.0', id: m.id, error: { code, message } });

  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion;
      return ok({
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'commerce-engine-social', title: 'Social posting and LinkedIn ads', version: '1.1.0' },
        instructions:
          `Signed in as business "${slug}". Posts and deletes here go public on Instagram, Facebook and LinkedIn. ` +
          'Only schedule content the business owner approved, and only delete a live post the owner asked to remove; pass the approval reference each time. ' +
          'LinkedIn ad tools create everything as DRAFT; making anything ACTIVE or changing a budget spends money, so do it only with the owner\'s approval for that exact change. ' +
          'Times are ISO 8601 with a timezone offset.' +
          (isAgency(slug) ? ' Onboarding tools hold prospective clients\' details: an intake link opens that client\'s page without a sign-in, so give it only to the person running this seat, never to anyone else.' : ''),
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: toolsFor(slug).map(({ run, ...t }) => t) });
    case 'tools/call':
      return ok(await callTool(slug, m.params?.name, m.params?.arguments ?? {}, { baseUrl: base }));
    default:
      return fail(-32601, `Method not found: ${m.method}`);
  }
}
