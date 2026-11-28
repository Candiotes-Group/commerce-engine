import { getSupabase } from './supabase';
import { fetchWindsorRows } from './windsor';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export interface SyncResult {
  integration_id: string;
  status: 'ok' | 'error';
  rows_written: number;
  error?: string;
}

/**
 * Pull the last `days` days for one integration and upsert into metrics_daily.
 * Re-pulling a window (default 7 days) is deliberate: platforms restate recent
 * conversions, and the upsert key makes it idempotent.
 */
export async function syncIntegration(integrationId: string, days = 7): Promise<SyncResult> {
  const supabase = getSupabase();

  const { data: integ, error: integErr } = await supabase
    .from('integrations')
    .select('id, client_id, platform, account_id')
    .eq('id', integrationId)
    .single();
  if (integErr || !integ) {
    return { integration_id: integrationId, status: 'error', rows_written: 0, error: 'integration not found' };
  }

  const { data: run } = await supabase
    .from('sync_runs')
    .insert({ integration_id: integ.id, status: 'error' })
    .select('id')
    .single();

  const finish = async (status: 'ok' | 'error', rows: number, error?: string): Promise<SyncResult> => {
    if (run) {
      await supabase
        .from('sync_runs')
        .update({ status, rows_written: rows, error: error ?? null, finished_at: new Date().toISOString() })
        .eq('id', run.id);
    }
    if (status === 'ok') {
      await supabase.from('integrations').update({ last_synced_at: new Date().toISOString() }).eq('id', integ.id);
    }
    return { integration_id: integ.id, status, rows_written: rows, error };
  };

  try {
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    const rows = await fetchWindsorRows(integ.platform, integ.account_id, isoDay(from), isoDay(to));

    const records = rows
      .filter((r) => r.date)
      .map((r) => ({
        client_id: integ.client_id,
        platform: integ.platform,
        account_id: integ.account_id,
        campaign_id: r.campaign_id ? String(r.campaign_id) : '',
        campaign_name: r.campaign ? String(r.campaign) : null,
        date: String(r.date).slice(0, 10),
        spend: num(r.spend),
        impressions: num(r.impressions),
        clicks: num(r.clicks),
        conversions: num(r.conversions),
        revenue: num(r.revenue),
        raw: r,
        updated_at: new Date().toISOString(),
      }));

    // Chunk so a big backfill doesn't exceed request size limits.
    for (let i = 0; i < records.length; i += 500) {
      const { error } = await supabase
        .from('metrics_daily')
        .upsert(records.slice(i, i + 500), { onConflict: 'client_id,platform,account_id,campaign_id,date' });
      if (error) throw new Error(`upsert failed: ${error.message}`);
    }
    return await finish('ok', records.length);
  } catch (err: any) {
    return await finish('error', 0, String(err?.message ?? err).slice(0, 500));
  }
}

export async function syncAll(days = 7): Promise<SyncResult[]> {
  const { data, error } = await getSupabase()
    .from('integrations')
    .select('id, clients!inner(active)')
    .eq('active', true)
    .eq('clients.active', true);
  if (error) throw new Error(error.message);

  const results: SyncResult[] = [];
  for (const row of data ?? []) {
    results.push(await syncIntegration(row.id, days));
  }
  return results;
}
