import { getSupabase } from '../supabase';
import {
  adAccountUrn, campaignGroupUrn, campaignUrn, li, LinkedInError, restliQuery, urnId, urnKey,
} from './api';
import { accessTokenFor } from './tokens';
import { escapeCommentary, permalinkFor, uploadImage } from './posts';

/**
 * LinkedIn ads (Advertising API) for one business. Rules the code enforces,
 * not just the tool descriptions:
 *  - only ad accounts the business switched on (linkedin_ad_accounts.active)
 *  - everything new is created as DRAFT; nothing spends until a separate
 *    set_status call makes it ACTIVE
 *  - every write needs an approval_ref and is logged in linkedin_ad_changes
 *  - a daily budget above the account's daily_budget_cap is refused
 */

export class AdsToolError extends Error {}

interface AdAccountRow {
  ad_account_id: string;
  name: string | null;
  currency: string | null;
  daily_budget_cap: number | null;
  linkedin_connection_id: string;
}

async function account(slug: string, adAccountId: string): Promise<AdAccountRow & { token: string }> {
  const { data } = await getSupabase().from('linkedin_ad_accounts')
    .select('ad_account_id, name, currency, daily_budget_cap, linkedin_connection_id, active')
    .eq('client_slug', slug).eq('ad_account_id', String(adAccountId)).maybeSingle();
  if (!data) throw new AdsToolError('That ad account is not connected for this business. See linkedin_list_ad_accounts.');
  if (!data.active) throw new AdsToolError('That ad account is switched off for this business. Switch it on with linkedin_choose_accounts first.');
  return { ...(data as AdAccountRow), token: await accessTokenFor(data.linkedin_connection_id) };
}

async function logChange(slug: string, adAccountId: string, action: string, target: string | null, request: unknown, result: unknown, ok: boolean, approvalRef: string) {
  const { error } = await getSupabase().from('linkedin_ad_changes').insert({
    client_slug: slug, ad_account_id: adAccountId, action, target, request, result, ok, approval_ref: approvalRef,
  });
  if (error) console.error('log linkedin ad change', error);
}

/** Runs a write, logging it whatever happens. */
async function write<T>(slug: string, acc: string, action: string, target: string | null, request: unknown, approvalRef: string, fn: () => Promise<T>): Promise<T> {
  if (!approvalRef?.trim()) throw new AdsToolError('approval_ref is required for every ad change.');
  try {
    const r = await fn();
    await logChange(slug, acc, action, target, request, r, true, approvalRef.trim());
    return r;
  } catch (err) {
    await logChange(slug, acc, action, target, request, { error: (err as Error).message }, false, approvalRef.trim());
    throw err;
  }
}

const money = (amount: number | string, currency: string | null) => {
  if (!currency) throw new AdsToolError('The ad account currency is unknown; reconnect LinkedIn so it is read.');
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) throw new AdsToolError(`Invalid amount ${amount}`);
  return { amount: n.toFixed(2), currencyCode: currency };
};

function checkCap(acc: AdAccountRow, daily: number | undefined) {
  if (daily === undefined) return;
  if (acc.daily_budget_cap != null && Number(daily) > Number(acc.daily_budget_cap)) {
    throw new AdsToolError(`A daily budget of ${daily} ${acc.currency} is above this account's cap of ${acc.daily_budget_cap}. The cap can only be raised in the database by the business owner.`);
  }
}

const ms = (iso: string) => {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) throw new AdsToolError(`Invalid date ${iso}`);
  return t;
};

// --- read ----------------------------------------------------------------------
export async function listAdAccounts(slug: string) {
  const { data } = await getSupabase().from('linkedin_ad_accounts')
    .select('ad_account_id, name, currency, role, active, daily_budget_cap').eq('client_slug', slug).order('name');
  return data ?? [];
}

export async function listCampaignGroups(slug: string, adAccountId: string, statuses?: string[]) {
  const acc = await account(slug, adAccountId);
  const r = await li('GET', `/adAccounts/${acc.ad_account_id}/adCampaignGroups`, acc.token, {
    query: restliQuery({ q: 'search', ...(statuses?.length ? { search: { status: { values: statuses } } } : {}), pageSize: 100 }),
  });
  return (r.data?.elements ?? []).map((g: any) => ({
    id: g.id, name: g.name, status: g.status, total_budget: g.totalBudget ?? null, run_schedule: g.runSchedule ?? null,
  }));
}

export async function listCampaigns(slug: string, adAccountId: string, statuses?: string[], campaignGroupId?: string) {
  const acc = await account(slug, adAccountId);
  const search: Record<string, unknown> = {};
  if (statuses?.length) search.status = { values: statuses };
  if (campaignGroupId) search.campaignGroup = { values: [campaignGroupUrn(campaignGroupId)] };
  const r = await li('GET', `/adAccounts/${acc.ad_account_id}/adCampaigns`, acc.token, {
    query: restliQuery({ q: 'search', ...(Object.keys(search).length ? { search } : {}), pageSize: 100 }),
  });
  return (r.data?.elements ?? []).map((c: any) => ({
    id: c.id, name: c.name, status: c.status, campaign_group: c.campaignGroup, objective: c.objectiveType,
    cost_type: c.costType, daily_budget: c.dailyBudget ?? null, total_budget: c.totalBudget ?? null, unit_cost: c.unitCost ?? null,
    run_schedule: c.runSchedule ?? null, targeting: c.targetingCriteria ?? null,
  }));
}

export async function listAds(slug: string, adAccountId: string, campaignId?: string) {
  const acc = await account(slug, adAccountId);
  const r = await li('GET', `/adAccounts/${acc.ad_account_id}/creatives`, acc.token, {
    query: restliQuery({ q: 'criteria', ...(campaignId ? { campaigns: [campaignUrn(campaignId)] } : {}), pageSize: 100 }),
  });
  return (r.data?.elements ?? []).map((c: any) => ({
    id: c.id, campaign: c.campaign, status: c.intendedStatus, review: c.review?.status ?? null,
    post: c.content?.reference ?? null, serving_hold_reasons: c.servingHoldReasons ?? null,
  }));
}

const REPORT_FIELDS = [
  'dateRange', 'pivotValues', 'impressions', 'clicks', 'landingPageClicks', 'costInLocalCurrency',
  'externalWebsiteConversions', 'conversionValueInLocalCurrency', 'oneClickLeads', 'likes', 'comments', 'shares', 'follows', 'videoViews',
];

export async function report(slug: string, adAccountId: string, a: { from: string; to: string; pivot?: string; granularity?: string; campaign_ids?: string[] }) {
  const acc = await account(slug, adAccountId);
  const d = (iso: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!m) throw new AdsToolError('Dates must be YYYY-MM-DD');
    return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  };
  const params: Record<string, unknown> = {
    q: 'analytics',
    pivot: a.pivot ?? 'CAMPAIGN',
    timeGranularity: a.granularity ?? 'ALL',
    dateRange: { start: d(a.from), end: d(a.to) },
    fields: REPORT_FIELDS.join(','),
  };
  if (a.campaign_ids?.length) params.campaigns = a.campaign_ids.map(campaignUrn);
  else params.accounts = [adAccountUrn(acc.ad_account_id)];
  // "fields" is a plain comma list, not a Rest.li list.
  const { fields, ...rest } = params;
  const r = await li('GET', '/adAnalytics', acc.token, { query: `${restliQuery(rest)}&fields=${fields}` });
  return { currency: acc.currency, rows: r.data?.elements ?? [] };
}

// --- write ---------------------------------------------------------------------
export async function createCampaignGroup(slug: string, a: { ad_account_id: string; name: string; start: string; end?: string; total_budget?: number; approval_ref: string }) {
  const acc = await account(slug, a.ad_account_id);
  const body = {
    account: adAccountUrn(acc.ad_account_id),
    name: a.name,
    status: 'DRAFT',
    runSchedule: { start: ms(a.start), ...(a.end ? { end: ms(a.end) } : {}) },
    ...(a.total_budget ? { totalBudget: money(a.total_budget, acc.currency) } : {}),
  };
  return write(slug, acc.ad_account_id, 'create_campaign_group', null, body, a.approval_ref, async () => {
    const r = await li('POST', `/adAccounts/${acc.ad_account_id}/adCampaignGroups`, acc.token, { body });
    return { id: r.createdId, status: 'DRAFT' };
  });
}

export interface NewCampaign {
  ad_account_id: string;
  campaign_group_id: string;
  name: string;
  objective: string;            // e.g. WEBSITE_VISIT, ENGAGEMENT, BRAND_AWARENESS, WEBSITE_CONVERSION, LEAD_GENERATION
  cost_type: string;            // CPM, CPC, CPV
  daily_budget: number;
  unit_cost?: number;           // bid, when not using automated bidding
  targeting_criteria: unknown;  // LinkedIn targetingCriteria object
  locale_country: string;       // e.g. ZA
  locale_language: string;      // e.g. en
  start: string;
  end?: string;
  format?: string;              // e.g. SINGLE_IMAGE, CAROUSEL, VIDEO, TEXT_AD
  type?: string;                // SPONSORED_UPDATES (default), TEXT_AD, ...
  offsite_delivery?: boolean;
  approval_ref: string;
}

export async function createCampaign(slug: string, a: NewCampaign) {
  const acc = await account(slug, a.ad_account_id);
  checkCap(acc, a.daily_budget);
  if (!a.targeting_criteria || typeof a.targeting_criteria !== 'object') throw new AdsToolError('targeting_criteria is required (LinkedIn targetingCriteria object).');
  const body = {
    account: adAccountUrn(acc.ad_account_id),
    campaignGroup: campaignGroupUrn(a.campaign_group_id),
    name: a.name,
    type: a.type ?? 'SPONSORED_UPDATES',
    ...(a.format ? { format: a.format } : {}),
    objectiveType: a.objective,
    costType: a.cost_type,
    dailyBudget: money(a.daily_budget, acc.currency),
    ...(a.unit_cost ? { unitCost: money(a.unit_cost, acc.currency) } : {}),
    targetingCriteria: a.targeting_criteria,
    locale: { country: a.locale_country, language: a.locale_language },
    runSchedule: { start: ms(a.start), ...(a.end ? { end: ms(a.end) } : {}) },
    offsiteDeliveryEnabled: a.offsite_delivery ?? false,
    politicalIntent: 'NOT_POLITICAL',
    status: 'DRAFT',
  };
  return write(slug, acc.ad_account_id, 'create_campaign', campaignGroupUrn(a.campaign_group_id), body, a.approval_ref, async () => {
    const r = await li('POST', `/adAccounts/${acc.ad_account_id}/adCampaigns`, acc.token, { body });
    return { id: r.createdId, status: 'DRAFT' };
  });
}

/**
 * An ad post: a Page post that is not shown on the Page's feed, only as an
 * ad (LinkedIn's "direct sponsored content"). Not public until an ad using it runs.
 */
export async function createAdPost(slug: string, a: { ad_account_id: string; page_urn: string; text: string; image_url?: string; link?: string; link_title?: string; approval_ref: string }) {
  const acc = await account(slug, a.ad_account_id);
  const { data: page } = await getSupabase().from('social_accounts').select('account_id, active, linkedin_connection_id')
    .eq('client_slug', slug).eq('platform', 'linkedin').eq('account_id', a.page_urn).maybeSingle();
  if (!page?.active || !page.linkedin_connection_id || !a.page_urn.startsWith('urn:li:organization:')) throw new AdsToolError('page_urn must be one of this business\'s switched-on LinkedIn Pages.');
  // The post is written as the Page, so it uses the Page sign-in (Community Management scopes).
  const pageToken = await accessTokenFor(page.linkedin_connection_id);

  let content: unknown;
  if (a.image_url && a.link) throw new AdsToolError('Give image_url or link, not both.');
  if (a.image_url) content = { media: { id: await uploadImage(a.page_urn, pageToken, a.image_url) } };
  if (a.link) content = { article: { source: a.link, title: a.link_title ?? a.link } };
  const body = {
    author: a.page_urn,
    commentary: escapeCommentary(a.text),
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'NONE', targetEntities: [], thirdPartyDistributionChannels: [] },
    adContext: { dscAdAccount: adAccountUrn(acc.ad_account_id), dscAdType: 'STANDARD' },
    ...(content ? { content } : {}),
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };
  return write(slug, acc.ad_account_id, 'create_ad_post', a.page_urn, body, a.approval_ref, async () => {
    const r = await li('POST', '/posts', pageToken, { body });
    return { post_urn: r.createdId, preview: r.createdId ? permalinkFor(r.createdId) : null };
  });
}

export async function createAd(slug: string, a: { ad_account_id: string; campaign_id: string; post_urn: string; approval_ref: string }) {
  const acc = await account(slug, a.ad_account_id);
  const body = { campaign: campaignUrn(a.campaign_id), content: { reference: a.post_urn }, intendedStatus: 'DRAFT' };
  return write(slug, acc.ad_account_id, 'create_ad', campaignUrn(a.campaign_id), body, a.approval_ref, async () => {
    const r = await li('POST', `/adAccounts/${acc.ad_account_id}/creatives`, acc.token, { body });
    return { id: r.createdId, status: 'DRAFT' };
  });
}

const ENTITY = {
  campaign_group: { path: 'adCampaignGroups', field: 'status', urn: campaignGroupUrn, allowed: ['ACTIVE', 'PAUSED', 'ARCHIVED', 'DRAFT'] },
  campaign: { path: 'adCampaigns', field: 'status', urn: campaignUrn, allowed: ['ACTIVE', 'PAUSED', 'ARCHIVED', 'DRAFT'] },
  ad: { path: 'creatives', field: 'intendedStatus', urn: (id: string) => id, allowed: ['ACTIVE', 'PAUSED', 'ARCHIVED', 'DRAFT'] },
} as const;
export type AdEntity = keyof typeof ENTITY;

export async function setStatus(slug: string, a: { ad_account_id: string; entity: AdEntity; id: string; status: string; approval_ref: string }) {
  const e = ENTITY[a.entity];
  if (!e) throw new AdsToolError('entity must be campaign_group, campaign or ad');
  if (!(e.allowed as readonly string[]).includes(a.status)) throw new AdsToolError(`status must be one of ${e.allowed.join(', ')}`);
  const acc = await account(slug, a.ad_account_id);
  // Ads are keyed by their full URN (urn:li:sponsoredCreative:<id>); groups and campaigns by number.
  const key = a.entity === 'ad'
    ? urnKey(a.id.startsWith('urn:') ? a.id : `urn:li:sponsoredCreative:${a.id}`)
    : urnId(String(a.id));
  const body = { patch: { $set: { [e.field]: a.status } } };
  return write(slug, acc.ad_account_id, `set_status_${a.entity}`, String(a.id), body, a.approval_ref, async () => {
    await li('POST', `/adAccounts/${acc.ad_account_id}/${e.path}/${key}`, acc.token, { body, restliMethod: 'PARTIAL_UPDATE' });
    return { id: a.id, [e.field]: a.status };
  });
}

export async function updateCampaignBudget(slug: string, a: { ad_account_id: string; campaign_id: string; daily_budget?: number; total_budget?: number; unit_cost?: number; end?: string; approval_ref: string }) {
  const acc = await account(slug, a.ad_account_id);
  checkCap(acc, a.daily_budget);
  const set: Record<string, unknown> = {};
  if (a.daily_budget !== undefined) set.dailyBudget = money(a.daily_budget, acc.currency);
  if (a.total_budget !== undefined) set.totalBudget = money(a.total_budget, acc.currency);
  if (a.unit_cost !== undefined) set.unitCost = money(a.unit_cost, acc.currency);
  if (a.end) {
    const current = (await li('GET', `/adAccounts/${acc.ad_account_id}/adCampaigns/${urnId(a.campaign_id)}`, acc.token)).data;
    set.runSchedule = { ...(current?.runSchedule ?? {}), end: ms(a.end) };
  }
  if (!Object.keys(set).length) throw new AdsToolError('Nothing to change.');
  const body = { patch: { $set: set } };
  return write(slug, acc.ad_account_id, 'update_campaign_budget', campaignUrn(urnId(a.campaign_id)), body, a.approval_ref, async () => {
    await li('POST', `/adAccounts/${acc.ad_account_id}/adCampaigns/${urnId(a.campaign_id)}`, acc.token, { body, restliMethod: 'PARTIAL_UPDATE' });
    return { campaign_id: a.campaign_id, changed: set };
  });
}

export async function recentChanges(slug: string, limit = 30) {
  const { data } = await getSupabase().from('linkedin_ad_changes')
    .select('created_at, ad_account_id, action, target, ok, approval_ref, result')
    .eq('client_slug', slug).order('created_at', { ascending: false }).limit(Math.min(limit, 100));
  return data ?? [];
}

export { LinkedInError };
