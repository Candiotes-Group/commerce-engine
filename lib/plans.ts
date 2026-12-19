import { getSupabase } from './supabase';
import { alert } from './alerts';

/**
 * Which features a client's plan includes (supabase/plans.sql). Plans and
 * prices match the website and the pricing and quote builder; the agents'
 * side is agency-engine/core/plans.md.
 */

export const FEATURES = [
  'core', 'ads', 'customer_assistant', 'content',
  'stock_supply_chain', 'workflow_automation', 'extra_strategy_call',
] as const;
export type Feature = (typeof FEATURES)[number];

export const PLAN_CODES = ['essentials', 'growth', 'scale', 'internal'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];
export const ADDON_CODES = ['stock_supply_chain', 'workflow_automation', 'extra_content', 'voiceover'] as const;

export interface ClientPlan {
  client_slug: string;
  plan_code: PlanCode;
  plan_name: string;
  addons: string[];
  price_type: 'full' | 'founding';
  monthly_price_zar: number | null;
  features: Feature[];
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; plan: ClientPlan | null | 'unavailable' }>();

/**
 * The client's plan with every feature its plan and add-ons switch on.
 * null = the client has no plan row. 'unavailable' = the plans tables
 * can't be read (supabase/plans.sql not run yet).
 */
export async function getClientPlan(slug: string): Promise<ClientPlan | null | 'unavailable'> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.plan;

  const db = getSupabase();
  const { data, error } = await db
    .from('client_plans')
    .select('client_slug, plan_code, addons, price_type, monthly_price_zar, plan:plans!inner(name, monthly_price_zar, features)')
    .eq('client_slug', slug)
    .maybeSingle();
  if (error) {
    console.error('plans: client_plans lookup failed (has supabase/plans.sql been run?)', error.message);
    cache.set(slug, { at: Date.now(), plan: 'unavailable' });
    return 'unavailable';
  }
  if (!data) {
    cache.set(slug, { at: Date.now(), plan: null });
    return null;
  }

  const plan = (Array.isArray(data.plan) ? data.plan[0] : data.plan) as { name: string; monthly_price_zar: number | null; features: string[] };
  const features = new Set<string>(plan.features ?? []);
  const addons: string[] = data.addons ?? [];
  if (addons.length) {
    const { data: rows } = await db.from('plan_addons').select('features').in('code', addons);
    for (const r of rows ?? []) for (const f of r.features ?? []) features.add(f);
  }
  const out: ClientPlan = {
    client_slug: data.client_slug,
    plan_code: data.plan_code as PlanCode,
    plan_name: plan.name,
    addons,
    price_type: data.price_type,
    monthly_price_zar: data.monthly_price_zar ?? plan.monthly_price_zar,
    features: [...features].filter((f): f is Feature => (FEATURES as readonly string[]).includes(f)),
  };
  cache.set(slug, { at: Date.now(), plan: out });
  return out;
}

/**
 * Does this client's plan include the feature? A client with no plan row is
 * refused (and an alert says so). If the plans tables can't be read at all,
 * the feature is allowed, so running this code before supabase/plans.sql
 * can't switch off what is live today.
 */
export async function clientHas(slug: string, feature: Feature, what?: string): Promise<boolean> {
  const plan = await getClientPlan(slug);
  if (plan === 'unavailable') return true;
  const ok = !!plan && plan.features.includes(feature);
  if (!ok) {
    await alert({
      kind: 'plan_blocked',
      severity: 'info',
      client: slug,
      key: `plan_blocked:${slug}:${feature}`,
      title: `${what ?? feature} was not done: the plan doesn't include it`,
      detail: plan
        ? `${slug} is on ${plan.plan_name}, which doesn't include "${feature}". Change the plan or add the add-on in client_plans if this is wrong.`
        : `${slug} has no plan in client_plans. Give them one (supabase/plans.sql shows how).`,
    });
  }
  return ok;
}

/** Records or changes a client's plan (used by the agency's onboarding tools). */
export async function setClientPlan(slug: string, change: {
  plan_code: PlanCode;
  addons?: string[];
  price_type?: 'full' | 'founding';
  monthly_price_zar?: number | null;
}): Promise<void> {
  const addons = (change.addons ?? []).filter((a) => (ADDON_CODES as readonly string[]).includes(a));
  const { error } = await getSupabase().from('client_plans').upsert({
    client_slug: slug,
    plan_code: change.plan_code,
    addons,
    price_type: change.price_type ?? 'full',
    monthly_price_zar: change.monthly_price_zar ?? null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'client_slug' });
  if (error) throw new Error(`save plan: ${error.message}`);
  cache.delete(slug);
}
