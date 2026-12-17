// Builds the voice corpus: Elon's real X posts, tagged, so each answer can see how he actually wrote about the same
// kind of thing (src/voice-corpus.js picks them). Run from the repo root:
//   AWS_PROFILE=... node --env-file-if-exists=deploy/bot.env scripts/build-voice.js [--since 2025-10-01] [--cache /tmp/xt.json]
// 1. Pulls his posts from Polymarket's XTracker (public, keyless; 16,375 posts from Oct 31 2025 on Dec 17 2026).
// 2. Claude Haiku 4.5 tags each one: his own words or someone else's (XTracker lists reposts as plain text), political
//    or not (the bot stays out of politics), fine to show a student club or not, topic, and what kind of post it is.
// 3. Checks each candidate's author with X's public embed endpoint (reposts show up as plain text; 633 of 3,223
//    candidates on Dec 17 were someone else's) and drops anything not by @elonmusk.
// 4. Keeps his own, non-political, club-safe posts and writes knowledge/elon-posts.json, then embeds them with the same
//    local model the memory layer uses (bge-small) into knowledge/elon-posts.vec (int8, 384 dims per post).
import fs from 'node:fs';
import { chatOnce, MODELS } from '../src/llm-client.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const since = arg('--since', '2025-01-01');
const cache = arg('--cache', '');
const OUT = 'knowledge/elon-posts.json';
const VEC = 'knowledge/elon-posts.vec';
// Usage: node --env-file-if-exists=deploy/bot.env scripts/build-voice.js [--cache xt.json] [--skip-authors] [--author-ms 350]
const TAGS = 'data/elon-posts-tags.json'; // resumable tag cache (gitignored)

async function pull() {
  if (cache && fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8')).data;
  const r = await fetch(`https://xtracker.polymarket.com/api/users/elonmusk/posts?platform=X&startDate=${encodeURIComponent(new Date(since).toISOString())}`, { headers: { accept: 'application/json', 'user-agent': 'elon-musk-bot (voice corpus)' } });
  if (!r.ok) throw new Error(`xtracker HTTP ${r.status}`);
  return (await r.json()).data;
}

const clean = (t) => String(t || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
const TOPICS = ['ai', 'grok_xai', 'space', 'tesla', 'robots', 'x_platform', 'neuralink', 'engineering', 'physics_science', 'business', 'work_ethic', 'humor', 'gaming', 'personal', 'other'];
const KINDS = ['reaction', 'quip', 'statement', 'explanation', 'hype', 'prediction', 'question'];
const SYSTEM = `You tag X posts from @elonmusk's account for a style dataset. The account's feed export mixes his own posts with reposts that show only the other person's text, so judge authorship from the text.
For each post return [id, own, pol, ok, topic, kind]:
- own: 1 if it reads as Elon's own words (his reactions, replies, quips, statements, his usual one-worders like "True", "Exactly", "Wow", "!!", "😂"); 0 if it reads as someone else's text he reposted (news-wire style "BREAKING:", third-person reports about Elon or his companies, long threads by commentators, "This is huge" accounts, quotes attributed to others, stat dumps by fan accounts).
- pol: 1 if it touches politics, government, elections, parties, politicians, immigration, crime-and-policy, race, gender, religion, wars, countries' leaders, culture-war, media-bias, censorship debates, DOGE/government spending, legal fights; else 0. When unsure, 1.
- ok: 1 if it's fine to show a university student club as an example of his voice (no slurs, insults about groups, sexual content, harassment of named private people, crude violence); else 0.
- topic: one of ${TOPICS.join(', ')}.
- kind: one of ${KINDS.join(', ')} (reaction = 1-4 words or emoji only).
Reply with only a JSON array of arrays, one per post, in order, no prose.`;

async function tagBatch(batch) {
  const user = batch.map((p) => `${p.i}|${clean(p.content).slice(0, 500)}`).join('\n');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await chatOnce(MODELS.fallback, { messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }], max_tokens: 4000 }, { timeoutMs: 90_000, maxWaitMs: 60_000 });
      const m = String(r.message.content || '').match(/\[[\s\S]*\]/);
      const rows = JSON.parse(m[0]);
      return rows.filter((x) => Array.isArray(x) && x.length >= 6);
    } catch (e) { if (attempt === 2) { console.warn('[voice] batch failed:', e.message); return []; } }
  }
  return [];
}

const raw = await pull();
console.log(`[voice] ${raw.length} posts from XTracker`);
const seen = new Set();
const posts = [];
for (const p of raw) {
  const t = clean(p.content);
  if (!t || /^RT @/.test(p.content) || seen.has(t.toLowerCase())) continue;
  seen.add(t.toLowerCase());
  posts.push({ i: posts.length, id: p.platformId, at: p.createdAt, content: p.content });
}
console.log(`[voice] ${posts.length} after dropping RT-prefixed and duplicate posts`);

const tags = fs.existsSync(TAGS) ? JSON.parse(fs.readFileSync(TAGS, 'utf8')) : {};
const todo = posts.filter((p) => !tags[p.id]);
const BATCH = 50;
const batches = [];
for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
console.log(`[voice] tagging ${todo.length} posts in ${batches.length} batches`);
let done = 0;
const conc = Number(arg('--conc', '12'));
async function worker() {
  while (batches.length) {
    const b = batches.shift();
    const rows = await tagBatch(b);
    for (const [i, own, pol, ok, topic, kind] of rows) { const p = posts[i]; if (p) tags[p.id] = { own: +own, pol: +pol, ok: +ok, topic, kind }; }
    done++;
    if (done % 20 === 0) { fs.mkdirSync('data', { recursive: true }); fs.writeFileSync(TAGS, JSON.stringify(tags)); console.log(`[voice] ${done} batches done`); }
  }
}
await Promise.all(Array.from({ length: conc }, worker));
fs.mkdirSync('data', { recursive: true });
fs.writeFileSync(TAGS, JSON.stringify(tags));

// Authorship check: XTracker's export lists reposts with only the other person's text, and the tagger can't always
// tell. X's public embed endpoint names each post's author; anything not by @elonmusk is dropped. Resumable cache.
const AUTHORS = 'data/elon-posts-authors.json';
const authors = fs.existsSync(AUTHORS) ? JSON.parse(fs.readFileSync(AUTHORS, 'utf8')) : {};
const candidates = posts.filter((p) => { const t = tags[p.id]; return t && t.own === 1 && t.pol === 0 && t.ok === 1; });
const unchecked = candidates.filter((p) => !(p.id in authors));
if (unchecked.length && !process.argv.includes('--skip-authors')) {
  console.log(`[voice] checking the author of ${unchecked.length} posts`);
  let n = 0;
  const pace = Number(arg('--author-ms', '350'));
  for (const p of unchecked) {
    const token = ((Number(p.id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    let who = null;
    for (let attempt = 0; attempt < 4 && who === null; attempt++) {
      try {
        const r = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${p.id}&token=${token}&lang=en`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15_000) });
        if (r.status === 429) { await new Promise((res) => setTimeout(res, 60_000)); continue; }
        if (r.status === 404 || r.status === 400) { who = ''; break; }
        const j = await r.json().catch(() => ({}));
        who = j?.user?.screen_name ?? (j?.__typename === 'TweetTombstone' ? '' : null);
      } catch { await new Promise((res) => setTimeout(res, 3000)); }
    }
    if (who !== null) authors[p.id] = who;
    if (++n % 100 === 0) { fs.writeFileSync(AUTHORS, JSON.stringify(authors)); console.log(`[voice] authors: ${n}/${unchecked.length}`); }
    await new Promise((res) => setTimeout(res, pace));
  }
  fs.writeFileSync(AUTHORS, JSON.stringify(authors));
}
const kept = candidates.filter((p) => !(p.id in authors) || String(authors[p.id]).toLowerCase() === 'elonmusk')
  .map((p) => ({ t: String(p.content).replace(/https?:\/\/\S+/g, '').trim(), d: p.at.slice(0, 10), tp: tags[p.id].topic, k: tags[p.id].kind, id: p.id }))
  .filter((p) => p.t);
kept.sort((a, b) => (a.d < b.d ? 1 : -1));
fs.writeFileSync(OUT, JSON.stringify({ source: 'Polymarket XTracker, @elonmusk on X', builtAt: new Date().toISOString(), tagged: Object.keys(tags).length, kept: kept.length, posts: kept }));
console.log(`[voice] kept ${kept.length} of ${posts.length} (own, not political, club-safe) -> ${OUT}`);

// Embeddings, the same model as the memory layer.
const { pipeline, env } = await import('@huggingface/transformers');
env.cacheDir = process.env.MODEL_CACHE_DIR || 'data/models';
env.allowLocalModels = true;
const ex = await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5', { dtype: 'q8', device: 'cpu' });
const buf = Buffer.alloc(kept.length * 384);
for (let i = 0; i < kept.length; i += 64) {
  const slice = kept.slice(i, i + 64).map((p) => p.t.slice(0, 600));
  const out = await ex(slice, { pooling: 'cls', normalize: true });
  const data = out.data;
  for (let j = 0; j < slice.length; j++) for (let d = 0; d < 384; d++) buf[(i + j) * 384 + d] = Math.max(-127, Math.min(127, Math.round(data[j * 384 + d] * 127))) & 0xff;
  if (i % 1280 === 0) console.log(`[voice] embedded ${i}/${kept.length}`);
}
fs.writeFileSync(VEC, buf);
console.log(`[voice] wrote ${VEC} (${buf.length} bytes)`);
