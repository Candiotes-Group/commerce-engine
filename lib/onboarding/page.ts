import { ACCESS_CHOICES, accessSteps, SECTIONS, type Field } from './questions';
import { agencyEmail, agencyMetaId, EDITABLE, type OnboardingRow } from './store';

/** HTML for the intake page. Plain server-rendered form, no scripts. */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const CHOICE_LABEL: Record<string, string> = { not_yet: 'Not yet', done: 'Done', not_applicable: 'Doesn\'t apply to us' };

function field(f: Field, value: string): string {
  const name = `a_${f.key}`;
  const hint = f.hint ? `<small>${esc(f.hint)}</small>` : '';
  if (f.kind === 'choice') {
    const opts = ['', ...(f.choices ?? [])].map((c) => `<option value="${esc(c)}"${c === value ? ' selected' : ''}>${c ? esc(c) : 'Choose'}</option>`).join('');
    return `<label>${esc(f.label)}${hint}<select name="${name}">${opts}</select></label>`;
  }
  if (f.kind === 'textarea') {
    return `<label>${esc(f.label)}${hint}<textarea name="${name}" maxlength="${f.max}" rows="3">${esc(value)}</textarea></label>`;
  }
  const type = f.kind === 'url' ? 'url' : 'text';
  return `<label>${esc(f.label)}${hint}<input type="${type}" name="${name}" maxlength="${f.max}" value="${esc(value)}" autocomplete="off"></label>`;
}

export function intakePage(row: OnboardingRow, opts: { saved?: 'saved' | 'sent'; error?: string; values?: Record<string, string>; access?: Record<string, string> } = {}): string {
  if (!EDITABLE.includes(row.stage)) {
    return shell('Thank you', `<h1>Thank you, ${esc(row.business_name)}</h1>
      <p>We have your answers and are working on your setup. If something has changed, tell us on WhatsApp or at ${esc(agencyEmail())}.</p>`);
  }
  const values = { ...row.answers, ...(opts.values ?? {}) };
  const steps = accessSteps(agencyEmail(), agencyMetaId());
  const notice = opts.error
    ? `<p class="err" role="alert">${esc(opts.error)}</p>`
    : opts.saved === 'sent'
      ? '<p class="ok" role="status">Thank you. Your answers are with Candiotes Group. You can still change them here until our call.</p>'
      : opts.saved === 'saved'
        ? '<p class="ok" role="status">Saved. Open this same link to carry on later.</p>'
        : '';

  const sections = SECTIONS.map((s) => `<fieldset><legend>${esc(s.title)}</legend>${s.intro ? `<p class="intro">${esc(s.intro)}</p>` : ''}
    ${s.fields.map((f) => field(f, values[f.key] ?? '')).join('')}</fieldset>`).join('');

  const access = steps.map((st) => {
    const current = opts.access?.[st.key] ?? row.access?.[st.key]?.client ?? 'not_yet';
    const disabled = Boolean(st.notYet);
    const radios = ACCESS_CHOICES.map((c) => `<label class="inline"><input type="radio" name="x_${st.key}" value="${c}"${c === current ? ' checked' : ''}${disabled && c === 'done' ? ' disabled' : ''}> ${CHOICE_LABEL[c]}</label>`).join('');
    return `<div class="step"><h3>${esc(st.title)}</h3><p>${esc(st.notYet ?? st.how)}</p><div class="choices">${radios}</div></div>`;
  }).join('');

  return shell(`${row.business_name}: getting started`, `
    <h1>Getting started with Candiotes Group</h1>
    <p>Hi${row.owner_name ? ` ${esc(row.owner_name)}` : ''}. These questions help us set up ${esc(row.business_name)} before our call. Answer what you can and skip the rest. You can save and come back with this same link.</p>
    <p class="warn"><b>Never type a password or login code here.</b> We get access to your accounts by invite only, as shown in the last section.</p>
    ${notice}
    <form method="post">
      ${sections}
      <fieldset><legend>Give us access, by invite</legend>
        <p class="intro">Do the steps that apply to you and mark them done. We check each one on our side. You can remove our access at any time.</p>
        ${access}
      </fieldset>
      <div class="actions">
        <button name="action" value="send">Send to Candiotes Group</button>
        <button name="action" value="save" class="secondary">Save and finish later</button>
      </div>
      <p class="small">We use your answers only to set up and run our work for ${esc(row.business_name)}, and delete them if you don't go ahead. Questions: ${esc(agencyEmail())}.</p>
    </form>`);
}

export function messagePage(title: string, msg: string): string {
  return shell(title, `<h1>${esc(title)}</h1><p>${esc(msg)}</p>`);
}

const shell = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;color:#222}
h1{font-size:22px}h3{font-size:16px;margin:0 0 4px}
fieldset{border:1px solid #ddd;border-radius:8px;margin:20px 0;padding:8px 16px 16px}
legend{font-weight:700;padding:0 6px}
label{display:block;margin:14px 0;font-weight:600}
label small{display:block;font-weight:400;color:#666}
label.inline{display:inline-block;margin:6px 14px 6px 0;font-weight:400}
input[type=text],input[type=url],textarea,select{display:block;width:100%;padding:10px;margin-top:6px;font:inherit;border:1px solid #bbb;border-radius:6px;box-sizing:border-box}
.step{border-top:1px solid #eee;padding-top:12px;margin-top:12px}.step p{margin:4px 0}
.intro,.small{color:#555}.small{font-size:14px}
.warn{background:#fff7e0;border:1px solid #f0d58a;border-radius:6px;padding:10px}
.ok{background:#e8f6ec;border:1px solid #9fd3ad;border-radius:6px;padding:10px}
.err{background:#fdecee;border:1px solid #e5a1aa;border-radius:6px;padding:10px;color:#8a1020}
.actions{margin:24px 0}
button{padding:12px 20px;font:inherit;border:0;border-radius:6px;background:#222;color:#fff;margin:0 8px 8px 0}
.secondary{background:#eee;color:#222}</style></head><body>${body}</body></html>`;
