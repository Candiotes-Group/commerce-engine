import type { ReviewGroup, ReviewRow } from './review';

/** HTML for the approval page. Server-rendered forms, no scripts. */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const TZ = () => process.env.SOCIAL_TIMEZONE?.trim() || 'Africa/Johannesburg';

const when = (iso: string) => new Intl.DateTimeFormat('en-ZA', { timeZone: TZ(), weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
const day = (iso: string) => new Intl.DateTimeFormat('en-ZA', { timeZone: TZ(), weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso));

const PLATFORM: Record<string, string> = { instagram: 'Instagram', facebook: 'Facebook', linkedin: 'LinkedIn' };
const KIND: Record<string, string> = { image: 'Picture post', carousel: 'Carousel', story: 'Story', reel: 'Reel', text: 'Text post' };
const STATE: Record<ReviewGroup['status'], string> = {
  waiting: 'Waiting for your approval', approved: 'Approved', declined: 'Not posting', posted: 'Posted', mixed: 'Partly done', passed: 'Time passed, not approved',
};

function media(tok: string, r: ReviewRow): string {
  const src = (which: string) => `/api/review-media?t=${encodeURIComponent(tok)}&p=${encodeURIComponent(r.id)}&f=${which}`;
  const out: string[] = [];
  if (r.video_path) out.push(`<video controls playsinline preload="metadata" src="${src('v')}"></video>`);
  (r.media_paths ?? []).forEach((_, i) => out.push(`<img loading="lazy" alt="Picture ${i + 1}" src="${src(String(i))}">`));
  return out.length ? `<div class="media${out.length > 1 ? ' many' : ''}">${out.join('')}</div>` : '';
}

function card(tok: string, g: ReviewGroup): string {
  const r = g.first;
  const platforms = g.rows.map((x) => PLATFORM[x.platform] ?? x.platform).join(' and ');
  const live = g.rows.filter((x) => x.permalink).map((x) => `<a href="${esc(x.permalink!)}" rel="noopener noreferrer" target="_blank">${esc(PLATFORM[x.platform] ?? x.platform)}</a>`).join(' · ');
  const failed = g.rows.filter((x) => ['failed', 'needs_check'].includes(x.status)).map((x) => `${PLATFORM[x.platform] ?? x.platform}: ${x.status === 'needs_check' ? 'needs a check' : 'did not post'}`);
  const btn = (action: string, label: string, cls = '') => `<button name="action" value="${action}" class="${cls}">${label}</button>`;
  let actions = '';
  if (g.status === 'waiting') actions = btn('approve', 'Approve', 'primary') + btn('decline', 'Not this one');
  else if (g.status === 'approved' || g.status === 'declined') actions = btn('undo', 'Undo');
  return `<section class="card ${g.status}">
  <div class="top"><b>${esc(when(r.scheduled_at))}</b><span class="state">${STATE[g.status]}</span></div>
  <div class="what">${esc(KIND[r.kind] ?? r.kind)} on ${esc(platforms)}</div>
  ${r.review_note ? `<p class="note">${esc(r.review_note)}</p>` : ''}
  ${media(tok, r)}
  ${r.caption ? `<p class="caption">${esc(r.caption)}</p>` : ''}
  ${r.link ? `<p class="link">Link: ${esc(r.link)}</p>` : ''}
  ${live ? `<p class="live">Live on ${live}</p>` : ''}
  ${failed.length ? `<p class="warn">${esc(failed.join('; '))}</p>` : ''}
  ${actions ? `<form method="post"><input type="hidden" name="g" value="${esc(g.id)}">${actions}</form>` : ''}
</section>`;
}

export function reviewPage(tok: string, business: string, groups: ReviewGroup[], problems: { folder: string; key: string; error: string }[], flash: string[] = []): string {
  const waiting = groups.filter((g) => g.status === 'waiting');
  const byDay = new Map<string, ReviewGroup[]>();
  for (const g of groups) byDay.set(day(g.first.scheduled_at), [...(byDay.get(day(g.first.scheduled_at)) ?? []), g]);
  const days = [...byDay].map(([d, gs]) => `<h2>${esc(d)}</h2>${gs.map((g) => card(tok, g)).join('')}`).join('');
  const all = waiting.length > 1 ? `<form method="post" class="all">${waiting.map((g) => `<input type="hidden" name="g" value="${esc(g.id)}">`).join('')}<button name="action" value="approve" class="primary">Approve all ${waiting.length} waiting posts</button></form>` : '';
  return shell(`${business}: posts to approve`, `
<h1>${esc(business)}: posts to approve</h1>
<p class="lead">${waiting.length ? `${waiting.length} post${waiting.length === 1 ? '' : 's'} waiting for your approval. Nothing goes out until you approve it.` : 'Nothing is waiting for approval right now.'} Times are ${esc(TZ().replace('_', ' '))} time.</p>
${flash.map((m) => `<p class="flash">${esc(m)}</p>`).join('')}
${problems.length ? `<div class="problems"><b>Posts in the plan that couldn't be read</b><ul>${problems.slice(0, 30).map((p) => `<li>${esc(p.folder)} · ${esc(p.key)}: ${esc(p.error)}</li>`).join('')}</ul></div>` : ''}
${all}
${days || ''}
<p class="foot">Approving schedules the post for its time. You can undo an approval until shortly before then.</p>`);
}

export function messagePage(title: string, msg: string): string {
  return shell(title, `<h1>${esc(title)}</h1><p>${esc(msg)}</p>`);
}

const shell = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:680px;margin:24px auto;padding:0 14px;color:#222;background:#faf8f5}
h1{font-size:1.4em;margin:.2em 0}h2{font-size:1.05em;margin:1.6em 0 .4em;color:#555}
.lead{color:#444}.foot{color:#777;font-size:.9em;margin:2em 0}
.card{background:#fff;border:1px solid #e5e0d8;border-radius:12px;padding:14px;margin:10px 0}
.card.approved{border-color:#9ccfa5}.card.declined,.card.passed{opacity:.65}.card.posted{border-color:#bbb}
.top{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}.state{font-size:.9em;color:#666}
.approved .state{color:#1d7a33}.what{color:#555;font-size:.95em}
.note{background:#fff7e0;border-radius:8px;padding:6px 10px;font-size:.95em}
.caption{white-space:pre-wrap}.warn{color:#a33}.flash{background:#eef6ff;border-radius:8px;padding:8px 12px}
.problems{background:#fff0f0;border-radius:8px;padding:8px 12px;margin:12px 0}
.media{display:grid;gap:6px;margin:10px 0}.media.many{grid-template-columns:repeat(auto-fill,minmax(140px,1fr))}
.media img,.media video{width:100%;border-radius:8px;background:#eee}.media video{max-height:70vh}
form{margin-top:10px;display:flex;gap:8px;flex-wrap:wrap}.all{margin:14px 0}
button{font:inherit;padding:9px 16px;border-radius:8px;border:1px solid #bbb;background:#fff;cursor:pointer}
button.primary{background:#222;color:#fff;border-color:#222}
</style></head><body>${body}</body></html>`;
