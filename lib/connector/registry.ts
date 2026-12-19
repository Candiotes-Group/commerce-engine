import { GraphError } from '../social/graph';
import { AdsToolError } from '../linkedin/ads';
import { TOOLS, ToolError, type Json, type Tool, type ToolContext } from './tools';
import { LINKEDIN_TOOLS } from './linkedin-tools';
import { isAgency, ONBOARDING_TOOLS } from './onboarding-tools';
import { clientHas, type Feature } from '../plans';

/**
 * Tools that only work when the business's plan includes the feature
 * (supabase/plans.sql). Reading tools stay open on every plan.
 */
const NEEDS_FEATURE: Record<string, Feature> = {
  schedule_post: 'content',
  reschedule_post: 'content',
  process_queue_now: 'content',
  linkedin_create_campaign_group: 'ads',
  linkedin_create_campaign: 'ads',
  linkedin_create_ad_post: 'ads',
  linkedin_create_ad: 'ads',
  linkedin_set_ad_status: 'ads',
  linkedin_update_campaign_budget: 'ads',
};

/** Every tool the connector serves: Instagram/Facebook/LinkedIn posting, then LinkedIn pages and ads. */
export const ALL_TOOLS: Tool[] = [...TOOLS, ...LINKEDIN_TOOLS];

/** The tools one signed-in business may see: agency businesses also get the onboarding tools. */
export function toolsFor(slug: string): Tool[] {
  return isAgency(slug) ? [...ALL_TOOLS, ...ONBOARDING_TOOLS] : ALL_TOOLS;
}

export async function callTool(slug: string, name: string, args: Json, ctx: ToolContext) {
  const tool = toolsFor(slug).find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] };
  const feature = NEEDS_FEATURE[name];
  if (feature && !(await clientHas(slug, feature, `The connector tool ${name}`))) {
    return { isError: true, content: [{ type: 'text', text: `This business's plan doesn't include "${feature}", so ${name} is switched off. Candiotes Group can change the plan.` }] };
  }
  try {
    const result = await tool.run(slug, args ?? {}, ctx);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    // Our own checks and refusals from Meta/LinkedIn are worth showing as they are.
    const plain = err instanceof ToolError || err instanceof AdsToolError || err instanceof GraphError;
    const msg = plain ? (err as Error).message : `Server error: ${(err as Error).message}`;
    return { isError: true, content: [{ type: 'text', text: msg }] };
  }
}

