// Replies to Instagram comments (user, 2026-12-13: "reply to comments"; and keep no reveal).
// The "Reply to Instagram comments" Action runs it around Claude:
//   CRON_SECRET=… node scripts/ig-comments.mjs fetch    the unanswered comments of the last 10 days,
//        with each post's format, question, answer and buildings, into data/.cache/ig-comments.json;
//        prints how many (and writes count=N to $GITHUB_OUTPUT)
//   CRON_SECRET=… node scripts/ig-comments.mjs send     posts data/.cache/ig-replies.json:
//        [{ "comment": "<id>", "replyTo": "<id>", "message": "…" | null }] (null: pass over it)
//   node scripts/ig-comments.mjs km <lat,lon> <lat,lon> great-circle distance, for judging guesses
// Claude writes the replies by .github/comments-prompt.md: hints only, never the answer.
import fs from 'node:fs';

const API = process.env.IG_API ?? 'https://landmarked.land/api/instagram';
const IN = 'data/.cache/ig-comments.json', OUT = 'data/.cache/ig-replies.json';
const km = (a, b) => {
  const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))));
};
async function call(body) {
  if (!process.env.CRON_SECRET) { console.error('CRON_SECRET is not set'); process.exit(1); }
  const res = await fetch(API, { method: 'POST', headers: { Authorization: `Bearer ${process.env.CRON_SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { console.error(`${body.action} failed (${res.status}): ${j.error ?? ''}`); process.exit(1); }
  return j;
}
const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'km') {
  const [a, b] = args.map((s) => s.split(',').map(Number));
  console.log(`${km(a, b)} km`);
} else if (cmd === 'fetch') {
  const { comments } = await call({ action: 'comments' });
  const social = readJson('data/social.json', []);
  const caps = new Map(readJson('data/social-captions.json', []).map((c) => [c.key ?? c.date, c]));
  const byId = new Map(readJson('data/buildings.json', []).map((b) => [b.id, b]));
  const keyOf = (p) => (p.kind !== 'reel' && (p.time ?? '08:00') === '08:00' ? p.date : `${p.date}-${(p.time ?? '08:00').replace(':', '')}`);
  const posts = new Map(social.map((p) => [keyOf(p), p]));
  const open = comments.filter((c) => c.comment);
  for (const e of comments.filter((c) => c.error)) console.warn(`${e.key}: ${e.error}`);
  const out = open.map((c) => {
    const p = posts.get(c.key) ?? {};
    const cap = caps.get(c.key) ?? {};
    const ids = p.ids ?? (p.id ? [p.id] : []);
    const buildings = ids.map((id) => { const b = byId.get(id); return b ? { id, name: b.name, city: b.city, country: b.country, lat: b.lat, lon: b.lon } : { id }; });
    const answer = (cap.notes ?? '').match(/Answer: ([^\n]*)/)?.[1] ?? p.answer ?? (p.kind === 'reel' ? null : buildings[0] && `${buildings[0].name}, ${buildings[0].city}`);
    return {
      ...c,
      post: { kind: p.kind ?? 'carousel', format: p.format ?? p.template ?? null, question: p.question ?? null, hook: p.line ?? null, caption: cap.text?.split('\n').slice(0, 3).join(' / ') ?? null, answer, buildings },
      ...(p.format === 'distance' && buildings.length === 2 && buildings.every((b) => b.lat != null) ? { trueKm: km([buildings[0].lat, buildings[0].lon], [buildings[1].lat, buildings[1].lon]) } : {}),
    };
  });
  fs.mkdirSync('data/.cache', { recursive: true });
  fs.writeFileSync(IN, JSON.stringify(out, null, 1));
  if (fs.existsSync(OUT)) fs.rmSync(OUT);
  console.log(`${out.length} comment(s) to answer`);
  for (const c of out) console.log(`  ${c.key} ${c.post.format ?? c.post.kind}: "${c.text.slice(0, 100)}"`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `count=${out.length}\n`);
} else if (cmd === 'send') {
  const replies = readJson(OUT, null);
  if (!Array.isArray(replies)) { console.log(`No ${OUT}: nothing to send.`); process.exit(0); }
  const open = new Map(readJson(IN, []).map((c) => [c.comment, c]));
  const ok = replies.filter((r) => open.has(r.comment)).map((r) => ({ comment: r.comment, replyTo: open.get(r.comment).replyTo, message: r.message ?? null }));
  if (ok.length < replies.length) console.warn(`${replies.length - ok.length} reply(s) to unknown comments dropped`);
  if (!ok.length) process.exit(0);
  const { results } = await call({ action: 'reply', replies: ok });
  const said = new Map(ok.map((r) => [r.comment, r]));
  for (const r of results) { const c = open.get(r.comment); console.log(r.error ? `  ${r.comment}: ERROR ${r.error}` : r.skipped ? `  ${c?.key}: passed over "${c?.text.slice(0, 80)}"` : `  ${c?.key}: "${c?.text.slice(0, 80)}" → "${said.get(r.comment)?.message}"`); }
  if (results.some((r) => r.error)) process.exit(1);
} else {
  console.error('usage: node scripts/ig-comments.mjs fetch | send | km <lat,lon> <lat,lon>');
  process.exit(1);
}
