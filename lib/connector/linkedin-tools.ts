import { getSupabase } from '../supabase';
import { ToolError, type Json, type Tool } from './tools';
import { createConnectLink } from '../linkedin/connect';
import { accessTokenFor } from '../linkedin/tokens';
import { li, restliQuery, urnKey } from '../linkedin/api';
import * as ads from '../linkedin/ads';

/**
 * LinkedIn tools for the connector. Posting to LinkedIn goes through the
 * shared schedule_post / delete_live_post tools (platform "linkedin"); these
 * cover connecting LinkedIn, choosing accounts, Page and post statistics,
 * comments, and ads. Everything is scoped to the signed-in business.
 */

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const obj = (properties: Json, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const approval = { type: 'string', description: 'Where the business owner\'s approval of this exact change is recorded, e.g. "Approvals Log 031"' };
const adAccount = { type: 'string', description: 'LinkedIn ad account id (number), from linkedin_list_ad_accounts' };

async function activePage(slug: string, urn: string) {
  const { data } = await getSupabase().from('social_accounts').select('account_id, label, active, linkedin_connection_id')
    .eq('client_slug', slug).eq('platform', 'linkedin').eq('account_id', urn).maybeSingle();
  if (!data?.active || !data.linkedin_connection_id) throw new ToolError(`${urn} is not a switched-on LinkedIn Page for this business. See linkedin_status.`);
  if (!urn.startsWith('urn:li:organization:')) throw new ToolError('Statistics are only available for company Pages, not personal profiles.');
  return { ...data, token: await accessTokenFor(data.linkedin_connection_id) };
}

/** A post must belong to one of the business's Pages before we read or act on it. */
async function ownPostPage(slug: string, postUrn: string) {
  const { data: pages } = await getSupabase().from('social_accounts').select('id, account_id')
    .eq('client_slug', slug).eq('platform', 'linkedin').eq('active', true);
  const ids = (pages ?? []).map((p) => p.id);
  if (!ids.length) throw new ToolError('No LinkedIn Page is switched on for this business.');
  const { data: seen } = await getSupabase().from('social_recent_media').select('account_id').in('account_id', ids).eq('external_id', postUrn).limit(1);
  const { data: ours } = await getSupabase().from('social_posts').select('account_id').in('account_id', ids).eq('external_id', postUrn).limit(1);
  const accountId = seen?.[0]?.account_id ?? ours?.[0]?.account_id;
  const page = (pages ?? []).find((p) => p.id === accountId);
  if (!page) throw new ToolError('That post was not found on this business\'s LinkedIn Pages. Run refresh_status, then list_recent_media.');
  return activePage(slug, page.account_id);
}

const dateMs = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ToolError('Dates must be YYYY-MM-DD');
  return Date.parse(`${s}T00:00:00Z`);
};

export const LINKEDIN_TOOLS: Tool[] = [
  // --- connection ---------------------------------------------------------------
  {
    name: 'linkedin_connect',
    title: 'Connect LinkedIn',
    description: 'Gives one-time links (valid 15 minutes) for a person to sign in to LinkedIn for this business. They should use a LinkedIn account that is an admin of the business\'s company Page and/or ad accounts. LinkedIn may need two links (company Pages run on a separate LinkedIn app); open each. Pages and ad accounts found are added switched off; then use linkedin_choose_accounts. Also used to renew a sign-in before it expires. purpose: all (default), pages, or main (sign-in, personal profile and ads).',
    inputSchema: obj({ purpose: { type: 'string', enum: ['all', 'pages', 'main'] } }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (slug, a, ctx) => createConnectLink(slug, ctx.baseUrl, a.purpose ?? 'all'),
  },
  {
    name: 'linkedin_status',
    title: 'LinkedIn status',
    description: 'Shows who is signed in to LinkedIn for this business and until when, which Pages/profiles and ad accounts were found and which are switched on, and the last check result.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(slug) {
      const db = getSupabase();
      const [{ data: conns }, { data: pages }, adAccounts] = await Promise.all([
        db.from('linkedin_connections').select('id, app, member_name, scopes, expires_at, refresh_expires_at, active, last_check_at, last_check_ok, last_check_error, connected_at').eq('client_slug', slug),
        db.from('social_accounts').select('account_id, label, active, last_check_ok, last_check_error, last_check_at').eq('client_slug', slug).eq('platform', 'linkedin'),
        ads.listAdAccounts(slug),
      ]);
      return { sign_ins: conns ?? [], pages_and_profiles: pages ?? [], ad_accounts: adAccounts };
    },
  },
  {
    name: 'linkedin_choose_accounts',
    title: 'Switch LinkedIn Pages and ad accounts on or off',
    description: 'Chooses which of the found LinkedIn Pages/profiles (for posting and stats) and ad accounts (for ads) this business uses. Only switch on accounts that belong to this business, with the owner\'s approval.',
    inputSchema: obj({
      pages: { type: 'array', items: obj({ urn: { type: 'string' }, active: { type: 'boolean' } }, ['urn', 'active']) },
      ad_accounts: { type: 'array', items: obj({ id: { type: 'string' }, active: { type: 'boolean' } }, ['id', 'active']) },
      approval_ref: approval,
    }, ['approval_ref']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(slug, a) {
      if (!a.approval_ref?.trim()) throw new ToolError('approval_ref is required.');
      const db = getSupabase();
      const done: Json[] = [];
      for (const p of a.pages ?? []) {
        const { data } = await db.from('social_accounts').update({ active: !!p.active })
          .eq('client_slug', slug).eq('platform', 'linkedin').eq('account_id', p.urn).not('linkedin_connection_id', 'is', null).select('account_id, label, active');
        done.push(data?.[0] ?? { urn: p.urn, error: 'not found for this business' });
      }
      for (const x of a.ad_accounts ?? []) {
        const { data } = await db.from('linkedin_ad_accounts').update({ active: !!x.active })
          .eq('client_slug', slug).eq('ad_account_id', String(x.id)).select('ad_account_id, name, active');
        done.push(data?.[0] ?? { id: x.id, error: 'not found for this business' });
      }
      return done;
    },
  },
  {
    name: 'linkedin_disconnect',
    title: 'Disconnect LinkedIn',
    description: 'Switches off this business\'s LinkedIn sign-ins, Pages and ad accounts in this app. Scheduled LinkedIn posts stay queued but will not go out. To revoke the app on LinkedIn itself, the person removes it under LinkedIn Settings > Data privacy > Permitted services.',
    inputSchema: obj({ approval_ref: approval }, ['approval_ref']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(slug, a) {
      if (!a.approval_ref?.trim()) throw new ToolError('approval_ref is required.');
      const db = getSupabase();
      await db.from('linkedin_connections').update({ active: false }).eq('client_slug', slug);
      await db.from('social_accounts').update({ active: false }).eq('client_slug', slug).eq('platform', 'linkedin');
      await db.from('linkedin_ad_accounts').update({ active: false }).eq('client_slug', slug);
      return { disconnected: true };
    },
  },

  // --- organic statistics and comments --------------------------------------------
  {
    name: 'linkedin_page_stats',
    title: 'LinkedIn Page statistics',
    description: 'Follower count and post engagement (impressions, unique impressions, clicks, reactions, comments, shares, engagement rate) for one of this business\'s LinkedIn Pages: lifetime, or per day between from and to (YYYY-MM-DD, within the last 12 months).',
    inputSchema: obj({ page_urn: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } }, ['page_urn']),
    annotations: READ,
    async run(slug, a) {
      const page = await activePage(slug, a.page_urn);
      const params: Json = { q: 'organizationalEntity', organizationalEntity: page.account_id };
      if (a.from || a.to) {
        if (!a.from || !a.to) throw new ToolError('Give both from and to, or neither.');
        params.timeIntervals = { timeRange: { start: dateMs(a.from), end: dateMs(a.to) + 86400_000 }, timeGranularityType: 'DAY' };
      }
      const [followers, shares] = await Promise.all([
        li('GET', `/networkSizes/${urnKey(page.account_id)}`, page.token, { query: 'edgeType=COMPANY_FOLLOWED_BY_COMPANY' }).then((r) => r.data?.firstDegreeSize ?? null).catch((e) => `unavailable: ${e.message}`),
        li('GET', '/organizationalEntityShareStatistics', page.token, { query: restliQuery(params) }),
      ]);
      return {
        page: page.label ?? page.account_id,
        followers,
        statistics: (shares.data?.elements ?? []).map((e: any) => ({ time_range: e.timeRange ?? 'lifetime', ...e.totalShareStatistics })),
      };
    },
  },
  {
    name: 'linkedin_post_stats',
    title: 'LinkedIn post statistics',
    description: 'Lifetime impressions, clicks, reactions, comments, shares and engagement for up to 20 posts on one of this business\'s LinkedIn Pages. Post ids are urn:li:share:... or urn:li:ugcPost:... (from list_posts or list_recent_media).',
    inputSchema: obj({ page_urn: { type: 'string' }, post_urns: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 } }, ['page_urn', 'post_urns']),
    annotations: READ,
    async run(slug, a) {
      const page = await activePage(slug, a.page_urn);
      const urns: string[] = a.post_urns;
      const params: Json = { q: 'organizationalEntity', organizationalEntity: page.account_id };
      const shares = urns.filter((u) => u.startsWith('urn:li:share:'));
      const ugc = urns.filter((u) => u.startsWith('urn:li:ugcPost:'));
      if (shares.length + ugc.length !== urns.length) throw new ToolError('Post ids must start with urn:li:share: or urn:li:ugcPost:');
      if (shares.length) params.shares = shares;
      if (ugc.length) params.ugcPosts = ugc;
      const r = await li('GET', '/organizationalEntityShareStatistics', page.token, { query: restliQuery(params) });
      return (r.data?.elements ?? []).map((e: any) => ({ post: e.share ?? e.ugcPost, ...e.totalShareStatistics }));
    },
  },
  {
    name: 'linkedin_list_comments',
    title: 'Comments on a LinkedIn post',
    description: 'Lists comments on one of this business\'s LinkedIn Page posts, newest first. Read only: replies are written by a person, or drafted for the owner to approve.',
    inputSchema: obj({ post_urn: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 } }, ['post_urn']),
    annotations: READ,
    async run(slug, a) {
      const page = await ownPostPage(slug, a.post_urn);
      const r = await li('GET', `/socialActions/${urnKey(a.post_urn)}/comments`, page.token, { query: `count=${Math.min(a.limit ?? 50, 100)}` });
      return (r.data?.elements ?? []).map((c: any) => ({
        id: c.id ?? c['$URN'], actor: c.actor, text: c.message?.text ?? null, created: c.created?.time ? new Date(c.created.time).toISOString() : null,
      }));
    },
  },

  // --- ads: read --------------------------------------------------------------------
  {
    name: 'linkedin_list_ad_accounts',
    title: 'LinkedIn ad accounts',
    description: 'LinkedIn ad accounts found for this business, whether each is switched on, its currency, and its daily budget cap if one is set.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (slug) => ads.listAdAccounts(slug),
  },
  {
    name: 'linkedin_list_campaign_groups',
    title: 'LinkedIn campaign groups',
    description: 'Campaign groups in one of this business\'s switched-on LinkedIn ad accounts, optionally filtered by status (ACTIVE, PAUSED, DRAFT, ARCHIVED, COMPLETED, CANCELED).',
    inputSchema: obj({ ad_account_id: adAccount, statuses: { type: 'array', items: { type: 'string' } } }, ['ad_account_id']),
    annotations: READ,
    run: (slug, a) => ads.listCampaignGroups(slug, a.ad_account_id, a.statuses),
  },
  {
    name: 'linkedin_list_campaigns',
    title: 'LinkedIn campaigns',
    description: 'Campaigns in a LinkedIn ad account with status, objective, budget, bid, schedule and targeting. Optional filters: statuses, campaign_group_id.',
    inputSchema: obj({ ad_account_id: adAccount, statuses: { type: 'array', items: { type: 'string' } }, campaign_group_id: { type: 'string' } }, ['ad_account_id']),
    annotations: READ,
    run: (slug, a) => ads.listCampaigns(slug, a.ad_account_id, a.statuses, a.campaign_group_id),
  },
  {
    name: 'linkedin_list_ads',
    title: 'LinkedIn ads',
    description: 'Ads (creatives) in a LinkedIn ad account, optionally for one campaign: status, review status, and the post each ad runs.',
    inputSchema: obj({ ad_account_id: adAccount, campaign_id: { type: 'string' } }, ['ad_account_id']),
    annotations: READ,
    run: (slug, a) => ads.listAds(slug, a.ad_account_id, a.campaign_id),
  },
  {
    name: 'linkedin_ad_report',
    title: 'LinkedIn ads report',
    description: 'Ad results between two dates (YYYY-MM-DD, inclusive): impressions, clicks, landing page clicks, spend, conversions, conversion value, leads, social actions, video views. pivot: CAMPAIGN (default), CAMPAIGN_GROUP, CREATIVE or ACCOUNT. granularity: ALL (default), DAILY or MONTHLY. Optionally limit to campaign_ids.',
    inputSchema: obj({
      ad_account_id: adAccount, from: { type: 'string' }, to: { type: 'string' },
      pivot: { type: 'string', enum: ['CAMPAIGN', 'CAMPAIGN_GROUP', 'CREATIVE', 'ACCOUNT'] },
      granularity: { type: 'string', enum: ['ALL', 'DAILY', 'MONTHLY'] },
      campaign_ids: { type: 'array', items: { type: 'string' } },
    }, ['ad_account_id', 'from', 'to']),
    annotations: READ,
    run: (slug, a) => ads.report(slug, a.ad_account_id, a as any),
  },
  {
    name: 'linkedin_ad_change_log',
    title: 'LinkedIn ad change log',
    description: 'The latest LinkedIn ad changes this app made for this business, with the approval each was made under and whether it worked.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (slug, a) => ads.recentChanges(slug, a.limit ?? 30),
  },

  // --- ads: write (all DRAFT, all approval-gated and logged) ------------------------
  {
    name: 'linkedin_create_campaign_group',
    title: 'Create a LinkedIn campaign group (draft)',
    description: 'Creates a campaign group as DRAFT. Spends nothing. start/end are ISO 8601 date-times with timezone; total_budget is in the ad account\'s currency.',
    inputSchema: obj({ ad_account_id: adAccount, name: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, total_budget: { type: 'number' }, approval_ref: approval }, ['ad_account_id', 'name', 'start', 'approval_ref']),
    annotations: WRITE,
    run: (slug, a) => ads.createCampaignGroup(slug, a as any),
  },
  {
    name: 'linkedin_create_campaign',
    title: 'Create a LinkedIn campaign (draft)',
    description: 'Creates a campaign as DRAFT in a campaign group. Spends nothing until made ACTIVE with linkedin_set_ad_status. objective: e.g. BRAND_AWARENESS, ENGAGEMENT, WEBSITE_VISIT, WEBSITE_CONVERSION, LEAD_GENERATION, VIDEO_VIEW. cost_type: CPM, CPC or CPV. daily_budget (and optional unit_cost bid) in the account currency; refused above the account\'s daily cap. targeting_criteria is LinkedIn\'s targetingCriteria object, e.g. {"include":{"and":[{"or":{"urn:li:adTargetingFacet:locations":["urn:li:geo:104035573"]}}]}}. locale e.g. ZA / en.',
    inputSchema: obj({
      ad_account_id: adAccount, campaign_group_id: { type: 'string' }, name: { type: 'string' },
      objective: { type: 'string' }, cost_type: { type: 'string', enum: ['CPM', 'CPC', 'CPV'] },
      daily_budget: { type: 'number' }, unit_cost: { type: 'number' },
      targeting_criteria: { type: 'object' }, locale_country: { type: 'string' }, locale_language: { type: 'string' },
      start: { type: 'string' }, end: { type: 'string' }, format: { type: 'string' }, type: { type: 'string' },
      offsite_delivery: { type: 'boolean' }, approval_ref: approval,
    }, ['ad_account_id', 'campaign_group_id', 'name', 'objective', 'cost_type', 'daily_budget', 'targeting_criteria', 'locale_country', 'locale_language', 'start', 'approval_ref']),
    annotations: WRITE,
    run: (slug, a) => ads.createCampaign(slug, a as any),
  },
  {
    name: 'linkedin_create_ad_post',
    title: 'Create a LinkedIn ad post',
    description: 'Creates a post for one of this business\'s Pages that appears only as an ad (not on the Page feed): text plus an image_url or a link. Returns its post URN for linkedin_create_ad. Use only approved ad copy and visuals.',
    inputSchema: obj({ ad_account_id: adAccount, page_urn: { type: 'string' }, text: { type: 'string' }, image_url: { type: 'string' }, link: { type: 'string' }, link_title: { type: 'string' }, approval_ref: approval }, ['ad_account_id', 'page_urn', 'text', 'approval_ref']),
    annotations: WRITE,
    run: (slug, a) => ads.createAdPost(slug, a as any),
  },
  {
    name: 'linkedin_create_ad',
    title: 'Create a LinkedIn ad (draft)',
    description: 'Creates an ad as DRAFT in a campaign, running an existing post (an ad post from linkedin_create_ad_post, or a Page post). Spends nothing until made ACTIVE.',
    inputSchema: obj({ ad_account_id: adAccount, campaign_id: { type: 'string' }, post_urn: { type: 'string' }, approval_ref: approval }, ['ad_account_id', 'campaign_id', 'post_urn', 'approval_ref']),
    annotations: WRITE,
    run: (slug, a) => ads.createAd(slug, a as any),
  },
  {
    name: 'linkedin_set_ad_status',
    title: 'Start, pause or archive LinkedIn ads',
    description: 'Changes the status of a campaign group, campaign or ad. ACTIVE STARTS SPENDING MONEY: only with the owner\'s approval of that exact launch. PAUSED stops spend. ARCHIVED hides it.',
    inputSchema: obj({ ad_account_id: adAccount, entity: { type: 'string', enum: ['campaign_group', 'campaign', 'ad'] }, id: { type: 'string' }, status: { type: 'string', enum: ['ACTIVE', 'PAUSED', 'ARCHIVED', 'DRAFT'] }, approval_ref: approval }, ['ad_account_id', 'entity', 'id', 'status', 'approval_ref']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    run: (slug, a) => ads.setStatus(slug, a as any),
  },
  {
    name: 'linkedin_update_campaign_budget',
    title: 'Change a LinkedIn campaign budget',
    description: 'Changes a campaign\'s daily budget, total budget, bid (unit_cost) and/or end date (ISO 8601). Amounts in the account currency; a daily budget above the account cap is refused. Changes spend: only with the owner\'s approval of the new amounts.',
    inputSchema: obj({ ad_account_id: adAccount, campaign_id: { type: 'string' }, daily_budget: { type: 'number' }, total_budget: { type: 'number' }, unit_cost: { type: 'number' }, end: { type: 'string' }, approval_ref: approval }, ['ad_account_id', 'campaign_id', 'approval_ref']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    run: (slug, a) => ads.updateCampaignBudget(slug, a as any),
  },
];
