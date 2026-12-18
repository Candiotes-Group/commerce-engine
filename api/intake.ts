import type { VercelRequest, VercelResponse } from '@vercel/node';
import { ACCESS_CHOICES, ALL_FIELDS, accessSteps, looksLikeSecret } from '../lib/onboarding/questions';
import { agencyEmail, agencyMetaId, EDITABLE, getByToken, saveIntake } from '../lib/onboarding/store';
import { intakePage, messagePage } from '../lib/onboarding/page';

/**
 * The intake page a new client fills in before the interview.
 * Served at /intake/<token> (rewrite in vercel.json). The token in the link
 * is the only key: only its hash is stored, it expires after 30 days, and
 * Candiotes Group can replace or close it. See docs/onboarding.md.
 */

const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : v == null ? '' : String(v));

function headers(res: VercelResponse) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
}

function sameOrigin(req: VercelRequest): boolean {
  const origin = str(req.headers.origin);
  if (!origin || origin === 'null') return !origin; // browsers send Origin on form posts; "null" is refused
  const host = str(req.headers['x-forwarded-host']) || str(req.headers.host);
  try { return new URL(origin).host === host; } catch { return false; }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  headers(res);
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).setHeader('Allow', 'GET, POST').end();

  const token = str(req.query.t);
  const row = await getByToken(token);
  if (!row) {
    await new Promise((r) => setTimeout(r, 800)); // slow down guessing
    return res.status(404).send(messagePage('This link does not work',
      `It may have expired or been replaced. Ask Candiotes Group for a new one at ${agencyEmail()}.`));
  }

  if (req.method === 'GET') return res.status(200).send(intakePage(row));

  if (!sameOrigin(req)) return res.status(403).send(messagePage('Not sent', 'Please submit the form from its own page.'));
  if (!EDITABLE.includes(row.stage)) return res.status(200).send(intakePage(row));

  const body = (typeof req.body === 'object' && req.body) ? req.body as Record<string, unknown> : {};
  const answers: Record<string, string> = {};
  for (const f of ALL_FIELDS) {
    const raw = body[`a_${f.key}`];
    if (raw === undefined) continue;
    let v = str(raw).replace(/\r\n/g, '\n').trim().slice(0, f.max);
    if (f.kind === 'choice' && v && !(f.choices ?? []).includes(v)) v = '';
    if (f.kind === 'url' && v && !/^https?:\/\//i.test(v)) v = `https://${v}`;
    answers[f.key] = v;
  }
  const access: Record<string, string> = {};
  for (const s of accessSteps(agencyEmail(), agencyMetaId())) {
    const v = str(body[`x_${s.key}`]);
    if ((ACCESS_CHOICES as readonly string[]).includes(v) && !(s.notYet && v === 'done')) access[s.key] = v;
  }

  const secret = ALL_FIELDS.find((f) => answers[f.key] && looksLikeSecret(answers[f.key], f.kind));
  if (secret) {
    const values = { ...answers, [secret.key]: '' };
    return res.status(422).send(intakePage(row, {
      values, access,
      error: `Nothing was saved. Your answer to "${secret.label}" looked like a password or login code, so we cleared it. Please never send us passwords: we get access by invite only.`,
    }));
  }

  const submit = str(body.action) === 'send';
  try {
    await saveIntake(row, answers, access, submit);
  } catch {
    return res.status(500).send(intakePage(row, { values: answers, access, error: 'Something went wrong and your answers were not saved. Please try again.' }));
  }
  const fresh = await getByToken(token);
  return res.status(200).send(intakePage(fresh ?? row, { saved: submit ? 'sent' : 'saved' }));
}
