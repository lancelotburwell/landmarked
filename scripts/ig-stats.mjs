// How the Instagram posts did (user, 2026-12-10: "check the reels every day and lean into what
// gets views, likes and comments"). Asks landmarked.land/api/instagram for every post of the
// last 45 days (likes, comments and their text, views, reach, saves, shares, reel watch time),
// merges it into data/social-stats.json (one line per post, newest numbers win, older posts
// kept) and prints a summary per format that the nightly Claude run reads before choosing
// the next reels.
//   CRON_SECRET=… node scripts/ig-stats.mjs        (the fill and stats Actions pass it)
//   node scripts/ig-stats.mjs --summary            (just print the summary of the saved file)
import fs from 'node:fs';

const FILE = 'data/social-stats.json';
const URL_ = process.env.IG_API ?? 'https://landmarked.land/api/instagram';
const old = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : [];
const byKey = new Map(old.map((r) => [r.key, r]));

if (!process.argv.includes('--summary')) {
  if (!process.env.CRON_SECRET) { console.error('CRON_SECRET is not set'); process.exit(1); }
  // First match the profile with what we think went out (Instagram can publish and still answer an error).
  const rec = await fetch(URL_, { method: 'POST', headers: { Authorization: `Bearer ${process.env.CRON_SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reconcile' }) }).then((r) => r.json()).catch((e) => ({ error: e.message }));
  console.log('Profile check:', JSON.stringify(rec));
  if (rec.duplicates?.length) console.log(`::warning::Duplicate Instagram posts: ${rec.duplicates.map((d) => `${d.post} ×${d.copies.length}`).join(', ')}`);
  const res = await fetch(URL_, { method: 'POST', headers: { Authorization: `Bearer ${process.env.CRON_SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'insights' }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { console.error(`insights failed (${res.status}): ${j.error ?? ''}`); process.exit(1); }
  for (const r of j.posts) byKey.set(r.key, { ...byKey.get(r.key), ...r });
  const rows = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  fs.writeFileSync(FILE, '[\n' + rows.map((r) => '  ' + JSON.stringify(r)).join(',\n') + '\n]\n');
  const errs = j.posts.filter((r) => r.error || Object.keys(r).some((k) => k.endsWith('_error')));
  if (j.posts.some((r) => /permission/.test(r.views_error ?? ''))) {
    const w = await fetch(URL_, { method: 'POST', headers: { Authorization: `Bearer ${process.env.CRON_SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'whoami' }) }).then((r) => r.json()).catch((e) => ({ error: e.message }));
    console.log('Views are refused. Connected token:', JSON.stringify(w));
  }
  if (errs.length) console.log(`Note: ${errs.length} post(s) answered with errors, e.g. ${JSON.stringify(errs[0]).slice(0, 300)}`);
}

// ---------- summary ----------
const rows = [...byKey.values()].filter((r) => !r.error);
const n = (v) => (typeof v === 'number' ? v : 0);
const score = (r) => n(r.comments) * 5 + n(r.shares) * 4 + n(r.saved) * 3 + n(r.likes); // comments are what the game asks for
// null when Instagram gave no number (views, reach, saves and shares need the token's insights permission)
const avg = (xs, f) => { const v = xs.map(f).filter((x) => typeof x === 'number'); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const cell = (v, d, w) => (v == null ? '–' : v.toFixed(d)).padStart(w);
if (rows.length && !rows.some((r) => typeof r.views === 'number')) console.log('\nNo views, reach, saves or shares yet: the Instagram token lacks the insights permission (owner to fix). Judge by likes and comments for now.');
// Join each post's plan (slot time, experiment tag) from data/social.json.
const plan = new Map((fs.existsSync('data/social.json') ? JSON.parse(fs.readFileSync('data/social.json', 'utf8')) : [])
  .map((p) => [p.kind !== 'reel' && (p.time ?? '08:00') === '08:00' ? p.date : `${p.date}-${(p.time ?? '08:00').replace(':', '')}`, p]));
for (const r of rows) { const p = plan.get(r.key); r.slot = p?.time ?? '08:00'; r.experiment = p?.experiment ?? null; r.ageDays = r.postedAt ? (Date.now() - Date.parse(r.postedAt)) / 86_400_000 : null; }
const groups = {};
for (const r of rows) (groups[r.kind === 'reel' ? `reel · ${r.format ?? '?'}` : 'carousel'] ??= []).push(r);
console.log(`\n${rows.length} posts with numbers (${FILE})\n`);
console.log('format'.padEnd(24), 'posts', '  views', '  reach', ' likes', ' comm.', ' saves', 'shares', ' score');
for (const [g, xs] of Object.entries(groups).sort((a, b) => (avg(b[1], score) ?? 0) - (avg(a[1], score) ?? 0)))
  console.log(g.padEnd(24), String(xs.length).padStart(5), ...[(r) => r.views, (r) => r.reach, (r) => r.likes, (r) => r.comments, (r) => r.saved, (r) => r.shares, score].map((f, i) => cell(avg(xs, f), i < 2 ? 0 : 1, i < 2 ? 7 : 6)));
const table = (title, by) => {
  const gs = {};
  for (const r of rows) { const k = by(r); if (k) (gs[k] ??= []).push(r); }
  if (!Object.keys(gs).length) return;
  console.log(`\n${title}`);
  for (const [g, xs] of Object.entries(gs).sort((a, b) => (avg(b[1], score) ?? 0) - (avg(a[1], score) ?? 0)))
    console.log('  ' + g.padEnd(22), String(xs.length).padStart(5), ...[(r) => r.views, (r) => r.likes, (r) => r.comments, score].map((f, i) => cell(avg(xs, f), i ? 1 : 0, 7)), xs.some((r) => r.ageDays != null && r.ageDays < 2) ? '  (some under 2 days old)' : '');
};
table('By slot (Zurich time)          posts   views   likes  comm.   score', (r) => r.slot);
table('By experiment                  posts   views   likes  comm.   score', (r) => r.experiment);
const week = (r) => r.postedAt && Date.now() - Date.parse(r.postedAt) < 7 * 86_400_000;
table('Last 7 days vs before          posts   views   likes  comm.   score', (r) => (r.postedAt ? (week(r) ? 'last 7 days' : 'before') : null));
console.log('\nBest 8 posts (score = 5·comments + 4·shares + 3·saves + likes):');
for (const r of [...rows].sort((a, b) => score(b) - score(a)).slice(0, 8))
  console.log(`  ${r.key.padEnd(16)} ${(r.kind === 'reel' ? r.format ?? 'reel' : 'carousel').padEnd(12)} ${String(r.id ?? '').padEnd(24)} views ${r.views ?? '–'} · ♥ ${n(r.likes)} · 💬 ${n(r.comments)} · saves ${r.saved ?? '–'} · shares ${r.shares ?? '–'}  "${String(r.hook ?? '').slice(0, 70)}"`);
const talk = rows.filter((r) => r.commentText?.length).slice(-10);
if (talk.length) {
  console.log('\nRecent comments (what viewers answered):');
  for (const r of talk) console.log(`  ${r.key} ${r.format ?? r.kind}: ${r.commentText.slice(0, 6).map((t) => JSON.stringify(t)).join(' | ')}`);
}
