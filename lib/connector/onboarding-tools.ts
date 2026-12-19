import { ToolError, type Json, type Tool } from './tools';
import {
  agencyEmail, agencyMetaId, createClient, deleteClient, detail, getBySlug, intakeUrl, listAll, MODULES,
  recentEvents, replaceLink, SLUG_RE, STAGES, summary, updateClient, type Stage,
} from '../onboarding/store';
import { accessSteps } from '../onboarding/questions';
import { ADDON_CODES, getClientPlan, PLAN_CODES, setClientPlan, type PlanCode } from '../plans';

/**
 * Agency-only tools: new-client onboarding (intake links and where each
 * client stands). Served only to a seat signed in as an agency business
 * (AGENCY_SLUGS, default "candiotes-group"), never to a client's own seat.
 */

export function isAgency(slug: string): boolean {
  const list = (process.env.AGENCY_SLUGS ?? 'candiotes-group').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.includes(slug.toLowerCase());
}

const obj = (properties: Json, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const slugProp = { type: 'string', description: 'The client\'s short name: lowercase letters, digits and hyphens, e.g. acme-shoes. Use the same one for their connector sign-in later.' };
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function cleanSlug(v: unknown): string {
  const s = String(v ?? '').trim().toLowerCase();
  if (!SLUG_RE.test(s)) throw new ToolError('Short name: 2-40 lowercase letters, digits or hyphens, starting with a letter or digit.');
  return s;
}

function cleanModules(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ToolError('modules must be a list.');
  const bad = v.filter((m) => !(MODULES as readonly string[]).includes(m));
  if (bad.length) throw new ToolError(`Unknown module(s): ${bad.join(', ')}. Choose from ${MODULES.join(', ')}.`);
  return v as string[];
}

const stepKeys = () => accessSteps(agencyEmail(), agencyMetaId()).map((s) => s.key);
function cleanSteps(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ToolError('Access steps must be a list.');
  const keys = stepKeys();
  const bad = v.filter((k) => !keys.includes(k));
  if (bad.length) throw new ToolError(`Unknown access step(s): ${bad.join(', ')}. Steps: ${keys.join(', ')}.`);
  return v as string[];
}

const planProps = {
  plan: { type: 'string', enum: PLAN_CODES.filter((p) => p !== 'internal'), description: 'Essentials R2 450, Growth R5 700 or Scale from R8 450 a month (website prices). Decides what the app switches on for them.' },
  addons: { type: 'array', items: { type: 'string', enum: [...ADDON_CODES] }, description: 'Add-ons on top of the plan' },
  price_type: { type: 'string', enum: ['full', 'founding'], description: 'full = list price; founding = launch price for founding clients' },
  monthly_price_zar: { type: 'number', minimum: 0, description: 'What they actually pay a month, only if it differs from the list price' },
};

async function savePlan(slug: string, a: Json): Promise<unknown> {
  if (a.plan === undefined) {
    if (a.addons !== undefined || a.price_type !== undefined || a.monthly_price_zar !== undefined) {
      const current = await getClientPlan(slug);
      if (!current || current === 'unavailable') throw new ToolError('Give a plan as well: this client has none yet.');
      a = { ...a, plan: current.plan_code };
    } else return undefined;
  }
  if (!(PLAN_CODES as readonly string[]).includes(a.plan) || a.plan === 'internal') throw new ToolError('plan must be essentials, growth or scale.');
  await setClientPlan(slug, {
    plan_code: a.plan as PlanCode,
    addons: Array.isArray(a.addons) ? a.addons : undefined,
    price_type: a.price_type,
    monthly_price_zar: typeof a.monthly_price_zar === 'number' ? a.monthly_price_zar : null,
  });
  return getClientPlan(slug);
}

const LINK_NOTE = 'This link opens the client\'s intake page without a sign-in, so send it only to the business owner, yourself. It is shown once (only its hash is kept) and works for 30 days; onboarding_new_intake_link replaces it.';

export const ONBOARDING_TOOLS: Tool[] = [
  {
    name: 'onboarding_status',
    title: 'Onboarding: where each client stands',
    description: 'Without slug: every client in onboarding with their stage, intake progress, which access they say they gave and which Candiotes Group has checked, and the next step. With slug: that client\'s full intake answers (by question), access steps, notes and recent history, for the onboarding skill to fill the Client Pack.',
    inputSchema: obj({ slug: slugProp }),
    annotations: READ,
    async run(_agency, a) {
      if (!a.slug) {
        const rows = await listAll();
        return { clients: rows.map(summary), stages: STAGES };
      }
      const row = await getBySlug(cleanSlug(a.slug));
      if (!row) throw new ToolError('No client in onboarding with that short name.');
      return { ...detail(row), history: await recentEvents(row.id) };
    },
  },
  {
    name: 'onboarding_add_client',
    title: 'Onboarding: add a client and make their intake link',
    description: `Adds a new client to onboarding and returns their intake page link. ${LINK_NOTE}`,
    inputSchema: obj({
      slug: slugProp,
      business_name: { type: 'string', maxLength: 120 },
      owner_name: { type: 'string', maxLength: 80, description: 'First name used to greet the owner on the page' },
      track: { type: 'string', enum: ['remote', 'in_person'] },
      modules: { type: 'array', items: { type: 'string', enum: [...MODULES] }, description: 'Modules discussed so far (core is always on)' },
      agency_notes: { type: 'string', maxLength: 2000, description: 'Candiotes Group\'s own notes; never shown to the client' },
      ...planProps,
    }, ['slug', 'business_name']),
    annotations: WRITE,
    async run(_agency, a, ctx) {
      const name = String(a.business_name ?? '').trim();
      if (!name) throw new ToolError('business_name is needed.');
      const { row, token } = await createClient({
        slug: cleanSlug(a.slug), business_name: name.slice(0, 120),
        owner_name: a.owner_name ? String(a.owner_name).slice(0, 80) : undefined,
        track: a.track, modules: cleanModules(a.modules), agency_notes: a.agency_notes,
      });
      const plan = await savePlan(row.slug, a);
      return { added: row.slug, plan, intake_url: intakeUrl(ctx.baseUrl, token), expires: row.intake_expires_at, note: LINK_NOTE };
    },
  },
  {
    name: 'onboarding_new_intake_link',
    title: 'Onboarding: replace a client\'s intake link',
    description: `Makes a new intake link for a client (the old one stops working at once). Their saved answers stay. ${LINK_NOTE}`,
    inputSchema: obj({ slug: slugProp }, ['slug']),
    annotations: WRITE,
    async run(_agency, a, ctx) {
      const r = await replaceLink(cleanSlug(a.slug));
      if (!r) throw new ToolError('No client in onboarding with that short name.');
      return { client: r.row.slug, intake_url: intakeUrl(ctx.baseUrl, r.token), expires: r.expires, note: LINK_NOTE };
    },
  },
  {
    name: 'onboarding_update',
    title: 'Onboarding: move a client on',
    description: 'Records progress for one client: a new stage, access steps Candiotes Group has checked (or unchecked), modules, plan and add-ons, owner name or notes, or closing the intake link. Stages: ' + STAGES.join(', ') + '. Apart from the plan (client_plans), changes nothing outside this onboarding record.',
    inputSchema: obj({
      slug: slugProp,
      stage: { type: 'string', enum: [...STAGES] },
      verify_access: { type: 'array', items: { type: 'string' }, description: 'Access steps you checked really arrived, e.g. meta_partner' },
      unverify_access: { type: 'array', items: { type: 'string' } },
      modules: { type: 'array', items: { type: 'string', enum: [...MODULES] } },
      owner_name: { type: 'string', maxLength: 80 },
      agency_notes: { type: 'string', maxLength: 2000 },
      close_link: { type: 'boolean', description: 'Stop the intake link working (answers stay)' },
      ...planProps,
    }, ['slug']),
    annotations: WRITE,
    async run(_agency, a) {
      const row = await updateClient(cleanSlug(a.slug), {
        stage: a.stage as Stage | undefined,
        verify_access: cleanSteps(a.verify_access),
        unverify_access: cleanSteps(a.unverify_access),
        modules: a.modules === undefined ? undefined : cleanModules(a.modules),
        owner_name: a.owner_name, agency_notes: a.agency_notes, close_link: a.close_link === true,
      });
      if (!row) throw new ToolError('No client in onboarding with that short name.');
      const plan = await savePlan(row.slug, a);
      return plan ? { ...summary(row), plan } : summary(row);
    },
  },
  {
    name: 'onboarding_delete_client',
    title: 'Onboarding: delete a client\'s intake record',
    description: 'Permanently deletes one client\'s onboarding record, their intake answers and history (for a client who did not go ahead or has left). Cannot be undone. Pass the short name twice.',
    inputSchema: obj({ slug: slugProp, confirm_slug: { type: 'string', description: 'The same short name again' } }, ['slug', 'confirm_slug']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(_agency, a) {
      const slug = cleanSlug(a.slug);
      if (String(a.confirm_slug ?? '').trim().toLowerCase() !== slug) throw new ToolError('confirm_slug does not match slug; nothing deleted.');
      const gone = await deleteClient(slug);
      if (!gone) throw new ToolError('No client in onboarding with that short name.');
      return { deleted: slug };
    },
  },
];
