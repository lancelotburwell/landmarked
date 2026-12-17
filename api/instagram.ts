// Posts to Instagram straight from the site (replaced Metricool on 2026-11-25): carousels
// and reels, several a day, each at its time (Europe/Zurich). Automatic mode posts every
// post unless it is held; otherwise only posts approved in the planner go out
// (/planner.html#instagram).
//
// The posts come from the repo: data/social.json (date, optional "time" HH:MM, default
// 08:00, optional "kind": "reel") and data/social-captions.json, written by the Actions:
// carousels' images are served from landmarked.land, reels' videos from the GitHub release
// "reels". A post's key is its date for the 08:00 carousel, else <date>-<HHMM>
// (postKey in scripts/lib/plan.mjs); the state below is kept per key.
//
// State lives in Upstash (no repo commits, so approving doesn't redeploy):
//   lm:ig:auth       { token, host, userId, username, savedAt, refreshedAt, expiresAt }
//   lm:ig:approved   hash key → { at }        posts approved by hand
//   lm:ig:auto       { on, since }             automatic mode: every post from `since` on goes out
//   lm:ig:held       hash key → { at }        posts kept back (in either mode)
//   lm:ig:posted     hash key → { state: publishing|posted|error, at, mediaId?, permalink?, container?, error?, tries?, attemptedAt?, force? }
//                    attemptedAt: media_publish was called. From then on the post is never sent again by itself:
//                    Instagram can answer an error and publish anyway (15 and 17 Dec 2026: three copies each).
//   lm:ig:stats      hash key → { at, likes, comments, views, reach, saved, shares, ... }  how each post did
//   lm:ig:lock:<key> short lock so two runs never post the same thing twice
//   lm:ig:replied    hash comment id → { at, reply?, skipped? }  comments already answered (or passed over)
//
// Two kinds of token work. Apps made since 2026 use "Unified login": a Business Integration
// System User token (starts EAA, never expires) on graph.facebook.com, generated in the app's
// Instagram API setup → Generate access tokens. Older apps' Instagram Login tokens (start IG,
// 60 days, refreshed weekly here) use graph.instagram.com. The publishing calls are the same.
//
// GET  /api/instagram?key=<STATS_KEY>          the planner's list: account, posts and their state
// POST /api/instagram { key, action, ... }    approve { post, approved }, hold { post, held },
//                                              auto { on, since? }, publish { post } (post now),
//                                              retry { post }, token { token }, disconnect,
//                                              check { post }: uploads a reel and waits for
//                                              Instagram to process it, without publishing
// POST { action: "comments" } / { action: "reply", replies } (CRON_SECRET or the key): the
//   unanswered comments of the last 10 days, and posting the replies to them; used by the
//   "Reply to Instagram comments" Action (scripts/ig-comments.mjs). After each post goes out
//   the account adds a first comment (firstCommentFor) to start the thread.
// POST /api/instagram { action: "run" } with Authorization: Bearer <CRON_SECRET>, or the key:
//   posts everything due today (Zurich time) and not posted yet, and refreshes an expiring
//   token weekly. A reel can take a few minutes to process: it is uploaded in one run and
//   published in a later one.
// GET  /api/instagram with Authorization: Bearer <CRON_SECRET>: the same run. Vercel's timed
//   jobs (vercel.json "crons") call it once in every hour 05:00–21:59 UTC (Hobby: each job runs
//   once a day, somewhere in its hour); the "Publish Instagram posts" Action (every 15
//   minutes on GitHub's unreliable timer) stays as a backup.
//
// Environment (Vercel): STATS_KEY, CRON_SECRET, the Upstash vars, GITHUB_TOKEN (optional,
// for reading the repo without the raw-file cache).
import { redis } from './_lib.js';

const HOSTS = { facebook: 'https://graph.facebook.com', instagram: 'https://graph.instagram.com' } as const;
type Host = keyof typeof HOSTS;
export interface Cred { token: string; host?: Host }
const TZ = 'Europe/Zurich';
const DEFAULT_TIME = '08:00';
const MAX_TRIES = 3;
const K = { auth: 'lm:ig:auth', approved: 'lm:ig:approved', posted: 'lm:ig:posted', lock: 'lm:ig:lock:', auto: 'lm:ig:auto', held: 'lm:ig:held', stats: 'lm:ig:stats', replied: 'lm:ig:replied' };

type Json = Record<string, any>;
class Fail extends Error { status: number; constructor(msg: string, status = 400) { super(msg); this.status = status; } }

export interface IgStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, opts?: { nx?: boolean; ex?: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  hset(key: string, values: Record<string, string>): Promise<unknown>;
  hdel(key: string, field: string): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, unknown> | null>;
}
// Upstash turns JSON strings back into objects on read; accept either.
const parse = (v: unknown): any => { if (typeof v !== 'string') return v ?? null; try { return JSON.parse(v); } catch { return v; } };
const hall = async (s: IgStore, k: string): Promise<Record<string, any>> => Object.fromEntries(Object.entries((await s.hgetall(k)) ?? {}).map(([f, v]) => [f, parse(v)]));

export interface Post {
  key: string; date: string; time: string; kind: 'carousel' | 'reel'; id: string; name: string;
  images: string[]; video: string | null; template: string | null; format: string | null; text: string | null; clue: string | null; first: string;
}
export interface Auth extends Cred { userId: string; username: string; savedAt: string; refreshedAt: string; expiresAt: string | null }

/** Automatic mode: every post dated on or after `since` goes out unless it is held. */
export interface Auto { on: boolean; since: string; at?: string }
const readAuto = async (s: IgStore): Promise<Auto | null> => parse(await s.get(K.auto));
/** Will this post go out at its time? Approved by hand, or automatic and not held. */
export const willPost = (p: { key: string; date: string }, approved: Json, held: Json, auto: Auto | null) =>
  !held[p.key] && (!!approved[p.key] || (!!auto?.on && p.date >= auto.since));

// ---------- time ----------
/** Today's date and the time of day in Zurich. */
export function zurichNow(now = new Date()): { date: string; hm: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

// ---------- the posts, from the repo ----------
async function readRepo(path: string): Promise<any> {
  const repo = process.env.GITHUB_REPO ?? 'lancelotburwell/landmarked';
  const branch = process.env.GITHUB_BRANCH ?? 'main';
  const res = process.env.GITHUB_TOKEN
    ? await fetch(`https://api.github.com/repos/${repo}/contents/${path}?ref=${branch}`, { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' } })
    : await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/${path}`);
  if (!res.ok) throw new Fail(`could not read ${path} from GitHub (${res.status})`, 502);
  return res.json();
}

/** Same as postKey in scripts/lib/plan.mjs. */
export const postKey = (s: Json) => {
  const time = /^\d{2}:\d{2}$/.test(s.time ?? '') ? s.time : DEFAULT_TIME;
  return s.kind !== 'reel' && time === DEFAULT_TIME ? s.date : `${s.date}-${time.replace(':', '')}`;
};
export function mergePosts(social: Json[], captions: Json[]): Post[] {
  const cap = new Map(captions.map((c) => [c.key ?? c.date, c]));
  return social.map((s): Post => {
    const key = postKey(s), c = cap.get(key);
    return {
      key, date: s.date, time: /^\d{2}:\d{2}$/.test(s.time ?? '') ? s.time : DEFAULT_TIME, kind: s.kind === 'reel' ? 'reel' : 'carousel',
      id: s.id, name: c?.name ?? s.id, images: c?.images ?? [], video: c?.video ?? null, template: s.template ?? null, format: s.format ?? null,
      text: c?.text ?? null, clue: c?.clue ?? null, first: c?.first ?? s.first ?? 'clue',
    };
  }).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
}
const loadPosts = async () => mergePosts(await readRepo('data/social.json'), await readRepo('data/social-captions.json'));

// ---------- Instagram Graph API ----------
async function graph(method: 'GET' | 'POST', path: string, params: Record<string, string>, cred: Cred): Promise<Json> {
  const GRAPH = HOSTS[cred.host ?? 'instagram'];
  const q = new URLSearchParams({ ...params, access_token: cred.token });
  const res = method === 'GET'
    ? await fetch(`${GRAPH}${path}?${q}`)
    : await fetch(`${GRAPH}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: q });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) {
    const e = j.error ?? {};
    throw new Fail(`Instagram: ${e.error_user_msg || e.message || `HTTP ${res.status}`}${e.code ? ` (code ${e.code}${e.error_subcode ? '/' + e.error_subcode : ''})` : ''}`, 502);
  }
  return j;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const statusOf = async (id: string, cred: Cred): Promise<string> => (await graph('GET', `/${id}`, { fields: 'status_code' }, cred)).status_code;
/** Waits until a container is ready. Returns false if it is still processing after `tries`. */
async function waitFinished(id: string, cred: Cred, wait = 2000, tries = 20): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const s = await statusOf(id, cred);
    if (s === 'FINISHED' || s === 'PUBLISHED') return true;
    if (s === 'ERROR' || s === 'EXPIRED') throw new Fail(`Instagram could not process the media (${s})`, 502);
    await sleep(wait);
  }
  return false;
}

/** One slide (or a single-image post). Alt text is newer API; drop it if Instagram refuses it. */
async function createImage(auth: Auth, url: string, extra: Record<string, string>, alt: string): Promise<string> {
  try {
    return (await graph('POST', `/${auth.userId}/media`, { image_url: url, ...extra, alt_text: alt }, auth)).id;
  } catch (e) {
    if (!/alt_text/i.test((e as Error).message)) throw e;
    return (await graph('POST', `/${auth.userId}/media`, { image_url: url, ...extra }, auth)).id;
  }
}
const altFor = (post: Post, url: string) => /-1\.jpg$/.test(url) && post.clue ? `Clue: ${post.clue}` : 'A close-up architectural detail of one of today\'s buildings';

/** A reel: a resumable-upload container, then the video's bytes (from the GitHub release).
 *  share_to_feed false keeps reels off the profile's main grid (user, 2026-11-25): they show in the Reels tab only. */
async function createReel(auth: Auth, post: Post): Promise<string> {
  const c = await graph('POST', `/${auth.userId}/media`, { media_type: 'REELS', upload_type: 'resumable', caption: post.text!, share_to_feed: 'false' }, auth);
  const vid = await fetch(post.video!);
  if (!vid.ok) throw new Fail(`the video ${post.video} answered ${vid.status}: not rendered yet?`, 502);
  const bytes = new Uint8Array(await vid.arrayBuffer());
  const up = await fetch(c.uri ?? `https://rupload.facebook.com/ig-api-upload/${c.id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${auth.token}`, offset: '0', file_size: String(bytes.length) }, body: bytes,
  });
  if (!up.ok) throw new Fail(`Instagram refused the video upload (${up.status}): ${(await up.text()).slice(0, 200)}`, 502);
  return c.id as string;
}

/** The copies of a post on the profile since `since`, oldest first, matched by caption. Throws if Instagram can't say. */
const sameText = (a: unknown, b: unknown) => { const t = (x: unknown) => String(x ?? '').normalize('NFC').replace(/\s+/g, ' ').trim(); return !!t(a) && t(a) === t(b); };
const recentMedia = async (auth: Auth): Promise<Json[]> => (await graph('GET', `/${auth.userId}/media`, { fields: 'id,caption,permalink,timestamp,media_type', limit: '50' }, auth)).data ?? [];
const copiesOf = (media: Json[], post: Post, since: string): Json[] => media
  .filter((m) => sameText(m.caption, post.text) && Date.parse(m.timestamp) >= Date.parse(since) - 600_000)
  .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
const asPosted = (m: Json): Json => ({ state: 'posted', at: new Date(m.timestamp).toISOString(), mediaId: m.id, permalink: m.permalink, recovered: true });

/**
 * Publishes one post, or carries on with one a previous run started. A reel Instagram is
 * still processing comes back as { state: 'processing' } and the next run publishes it.
 * With dryRun, it stops before publishing (to check a reel uploads and processes).
 * Once media_publish has been called, later runs only look for the post on the profile; they never
 * send it again unless the owner asks (`force`: Post now or Retry), and then only if it isn't there.
 */
export async function publish(store: IgStore, auth: Auth, post: Post, opts: { wait?: number; dryRun?: boolean; force?: boolean } = {}): Promise<Json> {
  const reel = post.kind === 'reel';
  if (!post.text || (reel ? !post.video : !post.images.length)) throw new Fail(`the ${post.key} post isn't rendered yet (no caption or ${reel ? 'video' : 'images'})`);
  if (post.images.length > 10) throw new Fail('a carousel takes at most 10 images');
  const prev = parse(await store.hgetall(K.posted).then((h) => h?.[post.key]));
  if (prev?.state === 'posted') return prev;
  const save = (v: Json) => store.hset(K.posted, { [post.key]: JSON.stringify(v) });

  if (prev?.attemptedAt) {
    const live = copiesOf(await recentMedia(auth), post, prev.attemptedAt)[0];
    if (live) { const done = asPosted(live); await save(done); return done; }
    if (!opts.force && !prev.force) throw new Fail(`Instagram answered an error when this was published and it isn't on the profile. Not sent again, to avoid duplicates: check Instagram, then use Post now. (${prev.publishError ?? 'no answer'})`, 502);
  }

  let container: string | undefined = prev?.state === 'publishing' ? prev.container : undefined;
  if (container) {
    // An earlier run made it: did it go out, is it ready, or still processing?
    const s = await statusOf(container, auth).catch(() => 'GONE');
    if (s === 'PUBLISHED') { const done = { state: 'posted', at: new Date().toISOString(), container }; await save(done); return done; }
    if (s === 'IN_PROGRESS' && !(await waitFinished(container, auth, opts.wait ?? 5000, 6))) return { state: 'processing', container };
    if (s !== 'FINISHED' && s !== 'IN_PROGRESS') container = undefined;
  }
  if (!container) {
    if (reel) {
      container = await createReel(auth, post);
    } else {
      for (const u of post.images) {
        const r = await fetch(u, { method: 'HEAD' });
        if (!r.ok) throw new Fail(`${u} answered ${r.status}: not deployed yet?`, 502);
      }
      if (post.images.length === 1) {
        container = await createImage(auth, post.images[0], { caption: post.text }, altFor(post, post.images[0]));
      } else {
        const children: string[] = [];
        for (const u of post.images) children.push(await createImage(auth, u, { is_carousel_item: 'true' }, altFor(post, u)));
        for (const c of children) if (!(await waitFinished(c, auth, opts.wait))) throw new Fail('Instagram is still processing a slide; the next run tries again', 504);
        container = (await graph('POST', `/${auth.userId}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption: post.text }, auth)).id as string;
      }
    }
    await save({ state: 'publishing', at: new Date().toISOString(), container, tries: prev?.tries ?? 0 });
    // Images are ready in seconds; a video can take minutes, so a reel may finish next run.
    if (!(await waitFinished(container, auth, reel ? (opts.wait ?? 5000) : opts.wait, reel ? 12 : 20))) {
      if (reel) return { state: 'processing', container };
      throw new Fail('Instagram is still processing the media; the next run tries again', 504);
    }
  }
  if (opts.dryRun) return { state: 'ready', container };
  const attemptedAt = new Date().toISOString();
  const attempt: Json = { state: 'publishing', at: attemptedAt, attemptedAt, container, tries: prev?.tries ?? 0 };
  await save(attempt); // before the call, so a crash or timeout can't lead to a second copy
  let media: Json;
  try { media = await graph('POST', `/${auth.userId}/media_publish`, { creation_id: container }, auth); } catch (e) {
    const msg = (e as Error).message;
    // "Not ready yet" is the one refusal that surely published nothing: the next run may try again.
    if (/2207027/.test(msg)) { await save({ ...attempt, attemptedAt: undefined }); throw e; }
    await save({ ...attempt, publishError: msg });
    for (let i = 0; i < 4; i++) {
      await sleep(opts.wait ?? 5000);
      const live = copiesOf(await recentMedia(auth).catch(() => []), post, attemptedAt)[0];
      if (live) { const done = asPosted(live); await save(done); return done; }
    }
    throw e;
  }
  let permalink: string | undefined;
  try { permalink = (await graph('GET', `/${media.id}`, { fields: 'permalink' }, auth)).permalink; } catch { /* posted anyway */ }
  const done: Json = { state: 'posted', at: new Date().toISOString(), mediaId: media.id, permalink };
  await save(done);
  // The account's own first comment, to start the thread (user, 2026-12-13). Never fails the post.
  try { done.firstComment = (await graph('POST', `/${media.id}/comments`, { message: firstCommentFor(post) }, auth)).id; }
  catch (e) { done.firstComment_error = (e as Error).message.slice(0, 200); }
  await save(done);
  return done;
}

/** Compares the last days' posts with the profile: marks the ones that did go out as posted, lists duplicates. */
export async function reconcile(store: IgStore, posts: Post[], now = new Date(), days = 10): Promise<Json> {
  const auth = parse(await store.get(K.auth)) as Auth | null;
  if (!auth) throw new Fail('no Instagram account connected');
  const media = await recentMedia(auth), posted = await hall(store, K.posted);
  const from = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10), today = zurichNow(now).date;
  const out = { fixed: [] as string[], missing: [] as Json[], duplicates: [] as Json[] };
  // Two posts may share a caption: a copy recorded for another post isn't this one's.
  const owner = new Map(Object.entries(posted).filter(([, st]) => st?.mediaId).map(([key, st]) => [st.mediaId, key]));
  for (const p of posts.filter((x) => x.date >= from && x.date <= today && x.text)) {
    const st = posted[p.key];
    if (!st) continue; // never attempted
    const live = copiesOf(media, p, new Date(Date.parse(p.date) - 2 * 86_400_000).toISOString()).filter((m) => (owner.get(m.id) ?? p.key) === p.key);
    if (live.length > 1) out.duplicates.push({ post: p.key, copies: live.map((m) => ({ permalink: m.permalink, at: m.timestamp })) });
    if (live.length && st?.state !== 'posted') { await store.hset(K.posted, { [p.key]: JSON.stringify(asPosted(live[0])) }); owner.set(live[0].id, p.key); out.fixed.push(p.key); }
    if (!live.length && st.state !== 'posted') out.missing.push({ post: p.key, error: st.error ?? null, tries: st.tries ?? 0 });
  }
  return out;
}

// ---------- comments (user, 2026-12-13: reply to every comment, hints only, never the answer) ----------
const FIRST_COMMENT: Record<string, string> = {
  stop: 'Where would you stop it? Drop your guess 👇',
  distance: 'Your guess in km 👇 Closest one gets a shout-out.',
  who: 'Name the building 👇',
  where: 'Your guess: city, country or building 👇',
  ladder: 'How many clues did you need? Guess 👇',
  pins: 'Which pin? Drop the number 👇',
  mistake: 'Which pin is in the wrong place? 👇',
  speed: 'How many out of five? 👇',
};
export const firstCommentFor = (p: Post) => FIRST_COMMENT[p.format ?? p.template ?? ''] ?? (p.kind === 'reel' ? 'Drop your guess 👇' : 'Where in the world is it? Your guess 👇');

/** Comments by others on the posts of the last `days` days that the account hasn't answered yet. */
export async function openComments(store: IgStore, now = new Date(), days = 10): Promise<Json[]> {
  const auth = parse(await store.get(K.auth)) as Auth | null;
  if (!auth) throw new Fail('no Instagram account connected');
  const posted = await hall(store, K.posted);
  const replied = await hall(store, K.replied);
  const from = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const me = (u: unknown) => typeof u === 'string' && u.toLowerCase() === auth.username.toLowerCase();
  const out: Json[] = [];
  for (const [key, st] of Object.entries(posted)) {
    if (st?.state !== 'posted' || !st.mediaId || key.slice(0, 10) < from) continue;
    let data: Json[] = [];
    try { data = (await graph('GET', `/${st.mediaId}/comments`, { fields: 'id,text,username,timestamp,replies{id,text,username,timestamp}', limit: '50' }, auth)).data ?? []; }
    catch (e) { out.push({ key, error: (e as Error).message.slice(0, 200) }); continue; }
    for (const c of data) {
      const thread = [c, ...(c.replies?.data ?? [])].sort((a: Json, b: Json) => String(a.timestamp).localeCompare(String(b.timestamp)));
      for (const m of thread) {
        if (me(m.username) || replied[m.id]) continue;
        // Already answered in the thread after it? Then it's handled.
        if (thread.some((r: Json) => me(r.username) && String(r.timestamp) > String(m.timestamp))) continue;
        out.push({
          key, comment: m.id, replyTo: c.id, text: String(m.text ?? '').slice(0, 500), at: m.timestamp,
          thread: thread.filter((r: Json) => r.id !== m.id).map((r: Json) => ({ mine: me(r.username), text: String(r.text ?? '').slice(0, 300) })),
        });
      }
    }
  }
  return out;
}

/** Posts the replies (`message` null: pass over it) and remembers each comment as handled. */
export async function sendReplies(store: IgStore, replies: Json[]): Promise<Json[]> {
  const auth = parse(await store.get(K.auth)) as Auth | null;
  if (!auth) throw new Fail('no Instagram account connected');
  const out: Json[] = [];
  for (const r of replies.slice(0, 50)) {
    if (typeof r?.comment !== 'string' || !/^\d+$/.test(r.comment)) { out.push({ error: 'bad comment id' }); continue; }
    const to = typeof r.replyTo === 'string' && /^\d+$/.test(r.replyTo) ? r.replyTo : r.comment;
    if (r.message == null) { await store.hset(K.replied, { [r.comment]: JSON.stringify({ at: new Date().toISOString(), skipped: true }) }); out.push({ comment: r.comment, skipped: true }); continue; }
    const message = String(r.message).trim().slice(0, 300);
    if (!message) { out.push({ comment: r.comment, error: 'empty message' }); continue; }
    try {
      const j = await graph('POST', `/${to}/replies`, { message }, auth);
      await store.hset(K.replied, { [r.comment]: JSON.stringify({ at: new Date().toISOString(), reply: j.id, message }) });
      out.push({ comment: r.comment, reply: j.id });
    } catch (e) { out.push({ comment: r.comment, error: (e as Error).message.slice(0, 200) }); }
  }
  return out;
}

// ---------- token ----------
const preferred = 'landmarked.land';
export async function saveToken(store: IgStore, token: string): Promise<Auth> {
  token = token.trim();
  if (!/^[A-Za-z0-9_|.-]{40,}$/.test(token)) throw new Fail("that doesn't look like an Instagram access token");
  const now = new Date();
  let auth: Auth;
  if (/^IG/.test(token)) {
    const me = await graph('GET', '/me', { fields: 'user_id,username' }, { token, host: 'instagram' });
    auth = { token, host: 'instagram', userId: String(me.user_id ?? me.id), username: me.username, savedAt: now.toISOString(), refreshedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60 * 86_400_000).toISOString() };
  } else {
    // Unified login: the token belongs to a system user; the Instagram accounts are assigned to it.
    const cred: Cred = { token, host: 'facebook' };
    let accounts: Json[] = [];
    try { accounts = (await graph('GET', '/me/assigned_instagram_accounts', { fields: 'id,username' }, cred)).data ?? []; } catch { /* a user token: try its Pages below */ }
    if (!accounts.length) {
      const pages = (await graph('GET', '/me/accounts', { fields: 'instagram_business_account{id,username}' }, cred)).data ?? [];
      accounts = pages.map((p: Json) => p.instagram_business_account).filter(Boolean);
    }
    const ig = accounts.find((a) => a.username === preferred) ?? accounts[0];
    if (!ig) throw new Fail('that token has no Instagram account attached');
    auth = { token, host: 'facebook', userId: String(ig.id), username: ig.username, savedAt: now.toISOString(), refreshedAt: now.toISOString(), expiresAt: null };
  }
  await store.set(K.auth, JSON.stringify(auth));
  return auth;
}

/** Long-lived tokens last 60 days; refresh once a week (it must be at least a day old). */
async function maybeRefresh(store: IgStore, auth: Auth, now = new Date()): Promise<Auth> {
  if ((auth.host ?? 'instagram') !== 'instagram' || !auth.expiresAt) return auth; // system-user tokens never expire
  if (now.getTime() - Date.parse(auth.refreshedAt) < 7 * 86_400_000) return auth;
  const j = await graph('GET', '/refresh_access_token', { grant_type: 'ig_refresh_token' }, auth);
  const next = { ...auth, token: j.access_token, refreshedAt: now.toISOString(), expiresAt: new Date(now.getTime() + (Number(j.expires_in) || 60 * 86_400) * 1000).toISOString() };
  await store.set(K.auth, JSON.stringify(next));
  return next;
}

// ---------- the scheduled run ----------
export async function run(store: IgStore, posts: Post[], now = new Date(), opts: { wait?: number } = {}): Promise<{ posted: string[]; processing: string[]; failed: Json[]; refreshed?: boolean; note?: string }> {
  let auth = parse(await store.get(K.auth)) as Auth | null;
  if (!auth) return { posted: [], processing: [], failed: [], note: 'no Instagram account connected' };
  const out = { posted: [] as string[], processing: [] as string[], failed: [] as Json[], refreshed: false };
  try { const a = await maybeRefresh(store, auth, now); out.refreshed = a !== auth; auth = a; } catch (e) { out.failed.push({ post: 'token', error: (e as Error).message }); }

  const { date, hm } = zurichNow(now);
  const approved = await hall(store, K.approved);
  const held = await hall(store, K.held);
  const auto = await readAuto(store);
  const posted = await hall(store, K.posted);
  // Due today, or already started (a reel posted early with "Post now" that Instagram was still processing).
  const started = (p: Post) => posted[p.key]?.state === 'publishing' && !posted[p.key]?.error && !held[p.key];
  const due = posts.filter((p) => ((p.date === date && p.time <= hm && willPost(p, approved, held, auto)) || started(p)) && posted[p.key]?.state !== 'posted' && (posted[p.key]?.tries ?? 0) < MAX_TRIES);
  for (const p of due) {
    const lock = await store.set(K.lock + p.key, '1', { nx: true, ex: 300 });
    if (!lock) continue; // another run is on it
    try {
      const r = await publish(store, auth!, p, opts);
      (r.state === 'processing' ? out.processing : out.posted).push(p.key);
    } catch (e) {
      const tries = (posted[p.key]?.tries ?? 0) + 1;
      const fresh = parse((await store.hgetall(K.posted))?.[p.key]);
      await store.hset(K.posted, { [p.key]: JSON.stringify({ ...(fresh?.state === 'publishing' ? fresh : {}), state: fresh?.state === 'publishing' ? 'publishing' : 'error', at: new Date().toISOString(), error: (e as Error).message, tries }) });
      out.failed.push({ post: p.key, error: (e as Error).message, tries });
    } finally {
      await store.del(K.lock + p.key);
    }
  }
  return out;
}

// ---------- how the posts did ----------
// Read back by the nightly fill Action (scripts/ig-stats.mjs) so Claude can lean into the
// formats that work (user, 2026-12-10), and shown in the planner's Instagram tab.
const METRICS = ['views', 'reach', 'saved', 'shares', 'total_interactions'];
const REEL_METRICS = ['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time'];
async function metricsOf(mediaId: string, reel: boolean, cred: Cred): Promise<Json> {
  const want = reel ? [...METRICS, ...REEL_METRICS] : METRICS;
  const read = (j: Json) => Object.fromEntries((j.data ?? []).map((m: Json) => [m.name, m.values?.[0]?.value ?? m.total_value?.value ?? null]));
  try { return read(await graph('GET', `/${mediaId}/insights`, { metric: want.join(',') }, cred)); } catch (e) {
    // No permission: every metric fails the same way, so don't ask one by one.
    if (/code 10\b|permission/i.test((e as Error).message)) return Object.fromEntries(want.map((m) => [`${m}_error`, (e as Error).message.slice(0, 120)]));
    /* one unsupported metric fails the lot: ask one by one */
  }
  const out: Json = {};
  for (const m of want) { try { Object.assign(out, read(await graph('GET', `/${mediaId}/insights`, { metric: m }, cred))); } catch (e) { out[`${m}_error`] = (e as Error).message.slice(0, 120); } }
  return out;
}
/** Likes, comments (their text, without names), views, reach, saves and shares of every post from the last `days` days. */
export async function insights(store: IgStore, posts: Post[], now = new Date(), days = 45): Promise<Json[]> {
  const auth = parse(await store.get(K.auth)) as Auth | null;
  if (!auth) throw new Fail('no Instagram account connected');
  const posted = await hall(store, K.posted);
  const from = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const byKey = new Map(posts.map((p) => [p.key, p]));
  const out: Json[] = [];
  const todo = Object.entries(posted).filter(([key, st]) => st?.state === 'posted' && st.mediaId && key.slice(0, 10) >= from);
  const one = async ([key, st]: [string, Json]) => {
    const p = byKey.get(key);
    const reel = p?.kind === 'reel';
    const row: Json = { key, kind: p?.kind ?? null, id: p?.id ?? null, format: p?.format ?? p?.template ?? null, hook: p?.text?.split('\n')[0] ?? null, permalink: st.permalink ?? null, at: new Date().toISOString() };
    try {
      const m = await graph('GET', `/${st.mediaId}`, { fields: 'like_count,comments_count,timestamp' }, auth);
      Object.assign(row, { likes: m.like_count ?? null, comments: m.comments_count ?? null, postedAt: m.timestamp ?? null });
      Object.assign(row, await metricsOf(st.mediaId, reel, auth));
      if (m.comments_count) {
        // Since 2026-12-13 the account comments and replies itself: count and quote only other people.
        try {
          const mine = (u: unknown) => typeof u === 'string' && u.toLowerCase() === auth.username.toLowerCase();
          const all = ((await graph('GET', `/${st.mediaId}/comments`, { fields: 'text,username,replies{text,username}', limit: '50' }, auth)).data ?? [])
            .flatMap((c: Json) => [c, ...(c.replies?.data ?? [])]).filter((c: Json) => !mine(c.username));
          row.commentsTotal = row.comments;
          row.comments = all.length;
          row.commentText = all.slice(0, 25).map((c: Json) => String(c.text ?? '').slice(0, 200));
        }
        catch (e) { row.commentText_error = (e as Error).message.slice(0, 120); }
      }
    } catch (e) { row.error = (e as Error).message.slice(0, 200); }
    out.push(row);
    await store.hset(K.stats, { [key]: JSON.stringify(row) });
  };
  for (let i = 0; i < todo.length; i += 8) await Promise.all(todo.slice(i, i + 8).map(one));
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

// ---------- HTTP ----------
const noStore = { 'Cache-Control': 'no-store' };
const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isKey = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}(-\d{4})?$/.test(s);

export async function GET(request: Request): Promise<Response> {
  // Vercel's timed jobs (vercel.json "crons", 2026-11-26) call with GET and the CRON_SECRET as a
  // Bearer token: post whatever is due, like POST { action: "run" }. They replaced GitHub's
  // timer as the main trigger, which dropped almost every run on 25–26 Nov.
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get('authorization') === `Bearer ${secret}`) {
    // ?fill=1 (one timed job a night): start the "Fill Instagram queue" Action, which writes the
    // coming days' posts (Claude, with a mechanical fallback) and renders them. GitHub's own
    // timer drops runs, so Vercel starts it.
    const dispatch = (workflow: string) => fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO ?? 'lancelotburwell/landmarked'}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST', body: JSON.stringify({ ref: process.env.GITHUB_BRANCH ?? 'main' }),
      headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (new URL(request.url).searchParams.get('fill')) {
      const res = await dispatch('fill.yml');
      return Response.json({ fill: res.status === 204 ? 'started' : `GitHub answered ${res.status}: ${(await res.text()).slice(0, 200)}` }, { status: res.status === 204 ? 200 : 502, headers: noStore });
    }
    // Every hourly job also starts "Reply to Instagram comments" (it stops at once when there are none).
    const replies = await dispatch('comments.yml').then((r) => r.status === 204 ? 'started' : `GitHub answered ${r.status}`).catch((e) => `failed: ${(e as Error).message}`);
    try {
      const r = { ...(await run(redis() as unknown as IgStore, await loadPosts())), replies };
      return Response.json(r, { status: r.failed.length ? 500 : 200, headers: noStore });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 500 });
    }
  }
  const key = process.env.STATS_KEY;
  if (!key || new URL(request.url).searchParams.get('key') !== key) return Response.json({ error: 'wrong key' }, { status: 403 });
  try {
    const store = redis() as unknown as IgStore;
    const [auth, approved, posted, posts, held, auto, stats] = await Promise.all([store.get(K.auth).then(parse), hall(store, K.approved), hall(store, K.posted), loadPosts(), hall(store, K.held), readAuto(store), hall(store, K.stats)]);
    const today = zurichNow();
    let quota: Json | null = null;
    if (auth) quota = await graph('GET', `/${auth.userId}/content_publishing_limit`, { fields: 'quota_usage,config' }, auth).then((j) => j.data?.[0] ?? null).catch((e) => ({ error: (e as Error).message }));
    const from = new Date(Date.parse(today.date + 'T12:00:00Z') - 7 * 86_400_000).toISOString().slice(0, 10);
    return Response.json({
      account: auth ? { host: auth.host ?? 'instagram', username: auth.username, savedAt: auth.savedAt, refreshedAt: auth.refreshedAt, expiresAt: auth.expiresAt } : null,
      quota, cron: !!process.env.CRON_SECRET, now: today, auto,
      posts: posts.filter((p) => p.date >= from).map((p) => ({ ...p, approved: approved[p.key] ?? null, held: held[p.key] ?? null, willPost: willPost(p, approved, held, auto), status: posted[p.key] ?? null, stats: stats[p.key] ?? null })),
    }, { headers: noStore });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: e instanceof Fail ? e.status : 500 });
  }
}

export async function POST(request: Request): Promise<Response> {
  let body: Json;
  try { body = await request.json(); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  const cron = process.env.CRON_SECRET && request.headers.get('authorization') === `Bearer ${process.env.CRON_SECRET}`;
  const owner = process.env.STATS_KEY && body?.key === process.env.STATS_KEY;
  if (!owner && !(cron && ['run', 'insights', 'comments', 'reply', 'whoami', 'reconcile'].includes(body?.action))) return Response.json({ error: 'wrong key' }, { status: 403 });
  const post = body.post ?? body.date; // older planner pages sent { date }
  try {
    const store = redis() as unknown as IgStore;
    const needPost = () => { if (!isKey(post)) throw new Fail('need a post key (YYYY-MM-DD or YYYY-MM-DD-HHMM)'); return post; };
    switch (body.action) {
      case 'run': {
        const r = await run(store, await loadPosts());
        // A failure answers 500 so the Action fails and GitHub emails the owner (at most MAX_TRIES times a post).
        return Response.json(r, { status: r.failed.length ? 500 : 200, headers: noStore });
      }
      case 'insights':
        return Response.json({ ok: true, posts: await insights(store, await loadPosts()) }, { headers: noStore });
      case 'reconcile':
        return Response.json({ ok: true, ...(await reconcile(store, await loadPosts())) }, { headers: noStore });
      case 'whoami': { // which token is connected and what it may do (no secrets in the answer)
        const auth = parse(await store.get(K.auth)) as Auth | null;
        if (!auth) return Response.json({ ok: false, note: 'no Instagram account connected' }, { headers: noStore });
        const perms = await graph('GET', '/me/permissions', {}, auth).then((j) => j.data ?? j).catch((e) => ({ error: (e as Error).message }));
        return Response.json({ ok: true, host: auth.host ?? 'instagram', prefix: auth.token.slice(0, 4), username: auth.username, savedAt: auth.savedAt, permissions: perms }, { headers: noStore });
      }
      case 'comments':
        return Response.json({ ok: true, comments: await openComments(store) }, { headers: noStore });
      case 'reply':
        if (!Array.isArray(body.replies)) throw new Fail('need replies: [{ comment, replyTo?, message | null }]');
        return Response.json({ ok: true, results: await sendReplies(store, body.replies) }, { headers: noStore });
      case 'approve': {
        const k = needPost();
        if (body.approved === false) await store.hdel(K.approved, k);
        else await store.hset(K.approved, { [k]: JSON.stringify({ at: new Date().toISOString() }) });
        return Response.json({ ok: true }, { headers: noStore });
      }
      case 'publish': case 'check': { // "Post now" from the planner, whatever the time; check stops before publishing
        const k = needPost();
        const auth = parse(await store.get(K.auth)) as Auth | null;
        if (!auth) throw new Fail('connect an Instagram account first');
        const p = (await loadPosts()).find((x) => x.key === k);
        if (!p) throw new Fail(`no post ${k} in data/social.json`);
        const lock = await store.set(K.lock + p.key, '1', { nx: true, ex: 300 });
        if (!lock) throw new Fail('this post is being published right now', 409);
        try {
          if (body.action === 'publish') await store.hset(K.approved, { [p.key]: JSON.stringify({ at: new Date().toISOString(), now: true }) });
          return Response.json({ ok: true, ...(await publish(store, auth, p, { dryRun: body.action === 'check', force: body.action === 'publish' })) }, { headers: noStore });
        } finally { await store.del(K.lock + p.key); }
      }
      case 'auto': { // automatic posting on/off; it starts with tomorrow's posts (today's may have gone out elsewhere)
        const next = zurichNow(new Date(Date.now() + 86_400_000)).date;
        if (body.on) await store.set(K.auto, JSON.stringify({ on: true, since: isDate(body.since) ? body.since : next, at: new Date().toISOString() }));
        else await store.del(K.auto);
        return Response.json({ ok: true, auto: await readAuto(store) }, { headers: noStore });
      }
      case 'hold': {
        const k = needPost();
        if (body.held === false) await store.hdel(K.held, k);
        else await store.hset(K.held, { [k]: JSON.stringify({ at: new Date().toISOString() }) });
        return Response.json({ ok: true }, { headers: noStore });
      }
      case 'retry': { // clear a failed post's error so the next run tries again
        const k = needPost();
        const cur = parse((await store.hgetall(K.posted))?.[k]);
        if (cur?.state === 'posted') throw new Fail('already posted');
        if (cur?.state === 'publishing') await store.hset(K.posted, { [k]: JSON.stringify({ ...cur, tries: 0, error: undefined, force: true }) });
        else await store.hdel(K.posted, k);
        return Response.json({ ok: true }, { headers: noStore });
      }
      case 'token': {
        const auth = await saveToken(store, String(body.token ?? ''));
        return Response.json({ ok: true, username: auth.username, expiresAt: auth.expiresAt }, { headers: noStore });
      }
      case 'disconnect':
        await store.del(K.auth);
        return Response.json({ ok: true }, { headers: noStore });
      default:
        throw new Fail('unknown action');
    }
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    if (status === 500) console.error(e);
    return Response.json({ error: (e as Error).message }, { status });
  }
}
