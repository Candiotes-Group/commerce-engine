import { getSupabase } from '../supabase';
import { randomToken, sha256 } from '../connector/oauth';
import { ALL_FIELDS, accessSteps, SECTIONS } from './questions';
import { alert } from '../alerts';

/** Reads and writes for onboarding_clients (supabase/onboarding.sql). Service role only. */

export const STAGES = [
  'invited', 'intake_started', 'intake_submitted', 'interview_done',
  'pack_sent', 'pack_approved', 'setup_done', 'test_week', 'live', 'paused',
] as const;
export type Stage = (typeof STAGES)[number];

export const MODULES = ['research', 'marketing', 'ecommerce', 'customer', 'reporting'] as const;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const LINK_DAYS = 30;

/** Stages in which the client may still change their answers. */
export const EDITABLE: Stage[] = ['invited', 'intake_started', 'intake_submitted'];

const NEXT_STEP: Record<Stage, string> = {
  invited: 'Waiting for the owner to open the intake link. Send it again or make a new link if it is lost or expired.',
  intake_started: 'The owner has started the intake page but not sent it yet.',
  intake_submitted: 'Read the answers, check the access they marked done, then hold the interview on what is left.',
  interview_done: 'Run the onboarding skill to fill the Client Pack and build the setup kit.',
  pack_sent: 'Waiting for the owner to approve the Client Pack.',
  pack_approved: 'Work down the setup kit\'s 00-start-here.md.',
  setup_done: 'Start the test week.',
  test_week: 'Finish the test week and hold the review with the owner.',
  live: 'Live.',
  paused: 'Paused.',
};

export interface OnboardingRow {
  id: string;
  slug: string;
  business_name: string;
  owner_name: string | null;
  track: 'remote' | 'in_person';
  stage: Stage;
  modules: string[];
  agency_notes: string | null;
  intake_expires_at: string | null;
  answers: Record<string, string>;
  access: Record<string, { client?: string; client_at?: string; verified_at?: string | null }>;
  intake_started_at: string | null;
  intake_submitted_at: string | null;
  created_at: string;
  updated_at: string;
}

const COLS = 'id, slug, business_name, owner_name, track, stage, modules, agency_notes, intake_expires_at, answers, access, intake_started_at, intake_submitted_at, created_at, updated_at';

export function agencyEmail(): string {
  return process.env.AGENCY_ACCESS_EMAIL?.trim() || 'hello@candiotesgroup.com';
}
export function agencyMetaId(): string | null {
  const v = process.env.AGENCY_META_BUSINESS_ID?.trim();
  return v && /^\d{5,25}$/.test(v) ? v : null;
}

export async function logEvent(clientId: string, who: 'client' | 'agency', kind: string, detail?: string) {
  await getSupabase().from('onboarding_events').insert({ client_id: clientId, who, kind, detail: detail ?? null });
}

function newLink() {
  const token = randomToken(32);
  return { token, hash: sha256(token), expires: new Date(Date.now() + LINK_DAYS * 86_400_000).toISOString() };
}

export const intakeUrl = (base: string, token: string) => `${base}/intake/${token}`;

export async function createClient(input: {
  slug: string; business_name: string; owner_name?: string; track?: string; modules?: string[]; agency_notes?: string;
}) {
  const link = newLink();
  const { data, error } = await getSupabase().from('onboarding_clients').insert({
    slug: input.slug,
    business_name: input.business_name,
    owner_name: input.owner_name ?? null,
    track: input.track ?? 'remote',
    modules: input.modules ?? [],
    agency_notes: input.agency_notes ?? null,
    answers: { business_name: input.business_name },
    intake_token_hash: link.hash,
    intake_expires_at: link.expires,
  }).select(COLS).single();
  if (error) throw new Error(error.code === '23505' ? `A client with short name ${input.slug} already exists.` : error.message);
  await logEvent(data.id, 'agency', 'added', 'intake link made');
  return { row: data as OnboardingRow, token: link.token };
}

export async function replaceLink(slug: string) {
  const row = await getBySlug(slug);
  if (!row) return null;
  const link = newLink();
  const { error } = await getSupabase().from('onboarding_clients')
    .update({ intake_token_hash: link.hash, intake_expires_at: link.expires, updated_at: new Date().toISOString() }).eq('id', row.id);
  if (error) throw new Error(error.message);
  await logEvent(row.id, 'agency', 'new_link', 'old link stopped working');
  return { row, token: link.token, expires: link.expires };
}

export async function getBySlug(slug: string): Promise<OnboardingRow | null> {
  const { data, error } = await getSupabase().from('onboarding_clients').select(COLS).eq('slug', slug).maybeSingle();
  if (error) throw new Error(error.message);
  return (data as OnboardingRow) ?? null;
}

export async function listAll(): Promise<OnboardingRow[]> {
  const { data, error } = await getSupabase().from('onboarding_clients').select(COLS).order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []) as OnboardingRow[];
}

export async function recentEvents(clientId: string, limit = 20) {
  const { data } = await getSupabase().from('onboarding_events').select('at, who, kind, detail')
    .eq('client_id', clientId).order('at', { ascending: false }).limit(limit);
  return data ?? [];
}

/** The row an intake link opens, or null if the link is wrong or has expired. */
export async function getByToken(token: string): Promise<OnboardingRow | null> {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const { data, error } = await getSupabase().from('onboarding_clients').select(COLS)
    .eq('intake_token_hash', sha256(token)).maybeSingle();
  if (error || !data) return null;
  const row = data as OnboardingRow;
  if (!row.intake_expires_at || new Date(row.intake_expires_at).getTime() < Date.now()) return null;
  return row;
}

/** Saves the client's answers from the intake page. `submit` sends them to Candiotes Group. */
export async function saveIntake(row: OnboardingRow, answers: Record<string, string>, access: Record<string, string>, submit: boolean) {
  const now = new Date().toISOString();
  const mergedAccess = { ...row.access };
  for (const [k, v] of Object.entries(access)) {
    const prev = mergedAccess[k] ?? {};
    if (prev.client === v) continue;
    mergedAccess[k] = { ...prev, client: v, client_at: now, verified_at: v === 'done' ? prev.verified_at ?? null : null };
  }
  const patch: Record<string, unknown> = { answers: { ...row.answers, ...answers }, access: mergedAccess, updated_at: now };
  if (!row.intake_started_at) patch.intake_started_at = now;
  if (row.stage === 'invited') patch.stage = 'intake_started';
  if (submit) {
    patch.intake_submitted_at = now;
    if (row.stage === 'invited' || row.stage === 'intake_started') patch.stage = 'intake_submitted';
  }
  const { error } = await getSupabase().from('onboarding_clients').update(patch).eq('id', row.id);
  if (error) throw new Error(error.message);
  await logEvent(row.id, 'client', submit ? 'intake_sent' : 'intake_saved');
  if (submit) {
    await alert({
      kind: 'intake_submitted', severity: 'info', client: row.slug,
      key: `intake_submitted:${row.slug}:${now.slice(0, 13)}`,
      title: `${row.business_name} sent their intake page`,
      detail: 'Next: read the answers with onboarding_status, check the access they marked done, then book the interview.',
    });
  }
}

export async function updateClient(slug: string, change: {
  stage?: Stage; modules?: string[]; agency_notes?: string; owner_name?: string;
  verify_access?: string[]; unverify_access?: string[]; close_link?: boolean;
}) {
  const row = await getBySlug(slug);
  if (!row) return null;
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { updated_at: now };
  const notes: string[] = [];
  if (change.stage && change.stage !== row.stage) { patch.stage = change.stage; notes.push(`stage ${row.stage} -> ${change.stage}`); }
  if (change.modules) { patch.modules = change.modules; notes.push(`modules ${change.modules.join(', ') || 'none'}`); }
  if (change.agency_notes !== undefined) { patch.agency_notes = change.agency_notes; notes.push('notes changed'); }
  if (change.owner_name !== undefined) { patch.owner_name = change.owner_name; notes.push('owner name changed'); }
  if (change.verify_access?.length || change.unverify_access?.length) {
    const acc = { ...row.access };
    for (const k of change.verify_access ?? []) acc[k] = { ...(acc[k] ?? {}), verified_at: now };
    for (const k of change.unverify_access ?? []) acc[k] = { ...(acc[k] ?? {}), verified_at: null };
    patch.access = acc;
    if (change.verify_access?.length) notes.push(`access checked: ${change.verify_access.join(', ')}`);
    if (change.unverify_access?.length) notes.push(`access unchecked: ${change.unverify_access.join(', ')}`);
  }
  if (change.close_link) { patch.intake_token_hash = null; patch.intake_expires_at = null; notes.push('intake link closed'); }
  const { error } = await getSupabase().from('onboarding_clients').update(patch).eq('id', row.id);
  if (error) throw new Error(error.message);
  await logEvent(row.id, 'agency', 'updated', notes.join('; ') || 'no change');
  return getBySlug(slug);
}

export async function deleteClient(slug: string): Promise<boolean> {
  const { data, error } = await getSupabase().from('onboarding_clients').delete().eq('slug', slug).select('id');
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

const filled = (v: unknown) => typeof v === 'string' && v.trim().length > 0;

/** A short summary of where one client stands. */
export function summary(row: OnboardingRow) {
  const steps = accessSteps(agencyEmail(), agencyMetaId());
  const answered = ALL_FIELDS.filter((f) => filled(row.answers?.[f.key])).length;
  const access = steps.map((s) => ({
    step: s.key,
    client_says: row.access?.[s.key]?.client ?? 'not_yet',
    checked_by_agency: Boolean(row.access?.[s.key]?.verified_at),
  }));
  const linkOpen = Boolean(row.intake_expires_at) && new Date(row.intake_expires_at!).getTime() > Date.now();
  const toCheck = access.filter((a) => a.client_says === 'done' && !a.checked_by_agency).map((a) => a.step);
  return {
    slug: row.slug,
    business_name: row.business_name,
    stage: row.stage,
    days_since_added: Math.floor((Date.now() - new Date(row.created_at).getTime()) / 86_400_000),
    last_change: row.updated_at,
    intake: `${answered} of ${ALL_FIELDS.length} questions answered`,
    intake_sent: row.intake_submitted_at,
    intake_link: linkOpen ? `open until ${row.intake_expires_at!.slice(0, 10)}` : 'closed or expired',
    access_done: access.filter((a) => a.client_says === 'done').length,
    access_checked: access.filter((a) => a.checked_by_agency).length,
    access_to_check: toCheck,
    modules: row.modules,
    next_step: NEXT_STEP[row.stage] + (toCheck.length ? ` Check access: ${toCheck.join(', ')}.` : ''),
  };
}

/** Everything about one client, answers labelled by question, for the onboarding skill. */
export function detail(row: OnboardingRow) {
  const steps = accessSteps(agencyEmail(), agencyMetaId());
  return {
    ...summary(row),
    owner_name: row.owner_name,
    track: row.track,
    agency_notes: row.agency_notes,
    answers: SECTIONS.map((s) => ({
      section: s.title,
      answers: s.fields.map((f) => ({ question: f.label, answer: row.answers?.[f.key]?.trim() || null })),
    })),
    access: steps.map((s) => ({
      step: s.key,
      title: s.title,
      client_says: row.access?.[s.key]?.client ?? 'not_yet',
      client_said_at: row.access?.[s.key]?.client_at ?? null,
      checked_by_agency_at: row.access?.[s.key]?.verified_at ?? null,
    })),
  };
}
