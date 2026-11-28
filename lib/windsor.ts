/**
 * Thin client for Windsor.ai's Connectors API.
 *
 * We use ONE Windsor account for every client. Windsor returns an `account_id`
 * on every row, and each `integrations` row pins a client to specific
 * account ids, so rows are always filtered to that client's accounts.
 */

const BASE = 'https://connectors.windsor.ai';

// Field ids differ per connector. These are the common ad-platform ones;
// verify per connector with GET https://connectors.windsor.ai/<connector>/fields
// and override here if a connector uses different names (e.g. cost vs spend).
const DEFAULT_FIELDS = [
  'date',
  'account_id',
  'campaign_id',
  'campaign',
  'spend',
  'impressions',
  'clicks',
  'conversions',
  'revenue',
];

const FIELDS_BY_PLATFORM: Record<string, string[]> = {
  // 'google_ads': ['date','account_id','campaign_id','campaign','spend','impressions','clicks','conversions','conversion_value'],
};

export interface WindsorRow {
  date: string;
  account_id?: string;
  campaign_id?: string;
  campaign?: string;
  spend?: number | string | null;
  impressions?: number | string | null;
  clicks?: number | string | null;
  conversions?: number | string | null;
  revenue?: number | string | null;
  [key: string]: unknown;
}

export async function fetchWindsorRows(
  platform: string,
  accountId: string,
  dateFrom: string,
  dateTo: string
): Promise<WindsorRow[]> {
  const apiKey = process.env.WINDSOR_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing WINDSOR_API_KEY env var');

  const fields = FIELDS_BY_PLATFORM[platform] ?? DEFAULT_FIELDS;
  const params = new URLSearchParams({
    api_key: apiKey,
    date_from: dateFrom,
    date_to: dateTo,
    fields: fields.join(','),
    // Pin to this client's account only.
    filter: JSON.stringify([['account_id', 'eq', accountId]]),
  });

  const res = await fetch(`${BASE}/${encodeURIComponent(platform)}?${params}`);
  if (!res.ok) {
    // Don't echo the URL: it contains the API key.
    throw new Error(`Windsor ${platform} responded ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }

  const json: any = await res.json();
  const rows: WindsorRow[] = Array.isArray(json) ? json : json?.data ?? [];

  // Belt and braces: never trust the filter alone to keep tenants apart.
  return rows.filter((r) => String(r.account_id ?? accountId) === accountId);
}
