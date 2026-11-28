import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqual } from 'crypto';
import { getSupabase } from '../lib/supabase';
import { getClientBySlug } from '../lib/clients';
import { syncIntegration } from '../lib/sync';

/**
 * Operator-only MCP endpoint (stateless JSON-RPC over HTTP POST).
 * Clients never call this; it is for you and your agents.
 * Auth: `Authorization: Bearer $OPERATOR_TOKEN`.
 *
 * Every tool takes a client slug and every query is scoped by that client's id,
 * so one client's data can't leak into another's answer.
 */

const PROTOCOL_VERSION = '2025-03-26';

const TOOLS = [
  {
    name: 'list_clients',
    description: 'List active clients (slug and name).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_integrations',
    description: "List a client's connected ad/analytics accounts and when each last synced.",
    inputSchema: {
      type: 'object',
      properties: { client: { type: 'string', description: 'client slug' } },
      required: ['client'],
    },
  },
  {
    name: 'get_metrics',
    description:
      'Spend, impressions, clicks, conversions, revenue (plus CTR, CPA, ROAS) for one client over a date range, grouped by platform, campaign or date.',
    inputSchema: {
      type: 'object',
      properties: {
        client: { type: 'string', description: 'client slug' },
        date_from: { type: 'string', description: 'YYYY-MM-DD' },
        date_to: { type: 'string', description: 'YYYY-MM-DD' },
        group_by: { type: 'string', enum: ['platform', 'campaign', 'date'], default: 'platform' },
      },
      required: ['client', 'date_from', 'date_to'],
    },
  },
  {
    name: 'sync_now',
    description: "Re-pull the last 7 days from Windsor for all of a client's integrations. Read-only on the ad platforms.",
    inputSchema: {
      type: 'object',
      properties: { client: { type: 'string', description: 'client slug' } },
      required: ['client'],
    },
  },
];

function authorized(req: VercelRequest): boolean {
  const expected = process.env.OPERATOR_TOKEN;
  const header = req.headers.authorization;
  if (!expected || !header?.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const text = (value: unknown) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});
const toolError = (msg: string) => ({ content: [{ type: 'text', text: msg }], isError: true });

async function resolveClient(slug: unknown) {
  if (typeof slug !== 'string' || !slug) return null;
  return getClientBySlug(slug);
}

async function callTool(name: string, args: any) {
  const supabase = getSupabase();

  if (name === 'list_clients') {
    const { data, error } = await supabase.from('clients').select('slug, name').eq('active', true).order('name');
    if (error) return toolError(error.message);
    return text(data);
  }

  const client = await resolveClient(args?.client);
  if (!client) return toolError(`Unknown or inactive client: ${args?.client}`);

  if (name === 'list_integrations') {
    const { data, error } = await supabase
      .from('integrations')
      .select('platform, account_id, label, active, last_synced_at')
      .eq('client_id', client.id);
    if (error) return toolError(error.message);
    return text(data);
  }

  if (name === 'get_metrics') {
    const { date_from, date_to } = args;
    const groupBy: string = args.group_by ?? 'platform';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date_from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(date_to ?? '')) {
      return toolError('date_from and date_to must be YYYY-MM-DD');
    }
    if (!['platform', 'campaign', 'date'].includes(groupBy)) return toolError('group_by must be platform, campaign or date');

    const { data, error } = await supabase
      .from('metrics_daily')
      .select('platform, campaign_id, campaign_name, date, spend, impressions, clicks, conversions, revenue')
      .eq('client_id', client.id)
      .gte('date', date_from)
      .lte('date', date_to)
      .limit(50000);
    if (error) return toolError(error.message);

    const groups = new Map<string, any>();
    for (const r of data ?? []) {
      const key =
        groupBy === 'date' ? r.date : groupBy === 'campaign' ? `${r.platform} / ${r.campaign_name ?? r.campaign_id}` : r.platform;
      const g = groups.get(key) ?? { group: key, spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0 };
      g.spend += Number(r.spend ?? 0);
      g.impressions += Number(r.impressions ?? 0);
      g.clicks += Number(r.clicks ?? 0);
      g.conversions += Number(r.conversions ?? 0);
      g.revenue += Number(r.revenue ?? 0);
      groups.set(key, g);
    }
    const out = [...groups.values()]
      .map((g) => ({
        ...g,
        ctr: g.impressions ? +(g.clicks / g.impressions).toFixed(4) : null,
        cpa: g.conversions ? +(g.spend / g.conversions).toFixed(2) : null,
        roas: g.spend ? +(g.revenue / g.spend).toFixed(2) : null,
      }))
      .sort((a, b) => (groupBy === 'date' ? a.group.localeCompare(b.group) : b.spend - a.spend));

    return text({ client: client.slug, date_from, date_to, group_by: groupBy, rows: out });
  }

  if (name === 'sync_now') {
    const { data, error } = await supabase
      .from('integrations')
      .select('id')
      .eq('client_id', client.id)
      .eq('active', true);
    if (error) return toolError(error.message);
    const results = [];
    for (const i of data ?? []) results.push(await syncIntegration(i.id, 7));
    return text(results);
  }

  return toolError(`Unknown tool: ${name}`);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).setHeader('Allow', 'POST').send('Method not allowed');
    return;
  }
  if (!authorized(req)) {
    res.status(401).send('Unauthorized');
    return;
  }

  const msg: any = req.body;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    return;
  }

  // Notifications (no id) get no body.
  if (msg.id === undefined) {
    res.status(202).end();
    return;
  }

  const reply = (result: unknown) => res.status(200).json({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code: number, message: string) =>
    res.status(200).json({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

  try {
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'candiotes-ops-hub', version: '0.1.0' },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call':
        return reply(await callTool(msg.params?.name, msg.params?.arguments ?? {}));
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  } catch (err: any) {
    console.error('mcp error', err);
    return fail(-32603, 'Internal error');
  }
}
