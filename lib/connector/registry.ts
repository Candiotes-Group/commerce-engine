import { GraphError } from '../social/graph';
import { AdsToolError } from '../linkedin/ads';
import { TOOLS, ToolError, type Json, type Tool, type ToolContext } from './tools';
import { LINKEDIN_TOOLS } from './linkedin-tools';
import { META_TOOLS } from './meta-tools';
import { isAgency, ONBOARDING_TOOLS } from './onboarding-tools';

/** Every tool the connector serves: Instagram/Facebook/LinkedIn posting, connecting Facebook/Instagram, then LinkedIn pages and ads. */
export const ALL_TOOLS: Tool[] = [...TOOLS, ...META_TOOLS, ...LINKEDIN_TOOLS];

/** The tools one signed-in business may see: agency businesses also get the onboarding tools. */
export function toolsFor(slug: string): Tool[] {
  return isAgency(slug) ? [...ALL_TOOLS, ...ONBOARDING_TOOLS] : ALL_TOOLS;
}

export async function callTool(slug: string, name: string, args: Json, ctx: ToolContext) {
  const tool = toolsFor(slug).find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] };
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

