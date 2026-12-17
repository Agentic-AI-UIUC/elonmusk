import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Elon's real X posts as voice references (scripts/build-voice.js builds knowledge/elon-posts.json and .vec from
// Polymarket's XTracker; only his own posts, author checked against 𝕏, non-political and club-safe, are kept). Each answer gets a handful picked
// for the message: the closest by meaning (the memory layer's local bge-small model; embeddings are precomputed),
// plus a spread of his short reactions and quips so the model sees how short he usually is. They're examples of
// rhythm and attitude, never facts or news to repeat.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIM = 384;
let corpus = null;

function load() {
  if (corpus) return corpus;
  corpus = { posts: [], vec: null };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, 'knowledge/elon-posts.json'), 'utf8'));
    // Every post's author was checked against 𝕏 when the corpus was built (scripts/build-voice.js), so only empty
    // lines (a bare link or @mention) are dropped here.
    const keep = (p) => !!p.t.replace(/^(?:@\w+\s+)+/, '').trim();
    const vecBuf = (() => { try { return fs.readFileSync(path.join(root, 'knowledge/elon-posts.vec')); } catch { return null; } })();
    const posts = [];
    const rows = [];
    j.posts.forEach((p, i) => { if (keep(p)) { posts.push({ ...p, t: p.t.replace(/^(?:@\w+\s+)+/, '').trim() }); rows.push(i); } });
    corpus.posts = posts;
    if (vecBuf && vecBuf.length === j.posts.length * DIM) {
      const v = new Int8Array(rows.length * DIM);
      rows.forEach((r, k) => { for (let d = 0; d < DIM; d++) v[k * DIM + d] = (vecBuf[r * DIM + d] << 24) >> 24; });
      corpus.vec = v;
    }
  } catch (e) { if (e.code !== 'ENOENT') console.warn('[voice] corpus not loaded:', e.message); }
  return corpus;
}

export const corpusSize = () => load().posts.length;

const words = (t) => new Set(String(t || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []);
const STOP = new Set('the and for you your that this with what have are was were but not can how why who when where does did just like about from they them then than will would could should elon musk bot please'.split(' '));
// Topic hints from the message, matched to the corpus tags.
const TOPIC_HINTS = [
  [/\b(?:grok|xai|x\.ai)\b/i, 'grok_xai'], [/\b(?:ai|agi|llm|model|gpt|claude|openai|anthropic|gemini|agent|agents|neural)\b/i, 'ai'],
  [/\b(?:spacex|starship|rocket|mars|launch|falcon|orbit|space|moon|starlink)\b/i, 'space'], [/\b(?:tesla|cybertruck|fsd|robotaxi|car|cars|ev|battery)\b/i, 'tesla'],
  [/\b(?:optimus|robot|robots|humanoid)\b/i, 'robots'], [/\b(?:twitter|𝕏|x\.com|tweet|posts?)\b/i, 'x_platform'], [/\bneuralink\b/i, 'neuralink'],
  [/\b(?:code|coding|engineer|engineering|build|ship|bug|deploy|hardware|software|design)\b/i, 'engineering'],
  [/\b(?:physics|science|math|universe|simulation|quantum)\b/i, 'physics_science'], [/\b(?:startup|company|business|money|invest|job|hire|work|grind)\b/i, 'business'],
  [/\b(?:game|games|gaming|play|diablo|elden|krillion|wordle)\b/i, 'gaming'], [/\b(?:lol|lmao|joke|meme|funny|😂|🤣|roast)\b/i, 'humor'],
];

function cosineTop(qv, k) {
  const { vec, posts } = load();
  const scores = new Float32Array(posts.length);
  for (let i = 0; i < posts.length; i++) {
    let s = 0;
    const o = i * DIM;
    for (let d = 0; d < DIM; d++) s += qv[d] * vec[o + d];
    scores[i] = s;
  }
  return [...scores.keys()].sort((a, b) => scores[b] - scores[a]).slice(0, k);
}

function keywordTop(question, k) {
  const { posts } = load();
  const q = [...words(question)].filter((w) => !STOP.has(w));
  const topics = TOPIC_HINTS.filter(([re]) => re.test(question)).map(([, t]) => t);
  const scored = posts.map((p, i) => {
    const pw = words(p.t);
    let s = 0;
    for (const w of q) if (pw.has(w)) s += 2;
    if (topics.includes(p.tp)) s += 1.5;
    return { i, s: s + Math.random() * 0.4 };
  }).filter((x) => x.s >= 1.5);
  return scored.sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.i);
}

const pickRandom = (arr, n) => { const a = [...arr]; const out = []; while (out.length < n && a.length) out.push(a.splice(Math.floor(Math.random() * a.length), 1)[0]); return out; };

// n real posts for this message: about half close in meaning, the rest a spread of reactions, quips and statements.
// embedFn (optional) turns the question into a vector (memory.js embed); without it, keyword overlap picks.
export async function voiceExamples(question, { n = 14, embedFn = null } = {}) {
  const c = load();
  if (!c.posts.length) return [];
  const want = Math.max(4, Math.round(n * 0.55));
  let near = [];
  const q = String(question || '').replace(/<@!?\d+>/g, ' ').trim();
  if (q && c.vec && embedFn) {
    try {
      const [v] = await embedFn([`Represent this sentence for searching relevant passages: ${q.slice(0, 500)}`]);
      if (v?.length === DIM) near = cosineTop(Float32Array.from(v, (x) => x * 127), want * 3);
    } catch {}
  }
  if (!near.length && q) near = keywordTop(q, want * 3);
  const chosen = new Set(pickRandom(near.slice(0, want * 2), want));
  const byKind = (k) => c.posts.map((p, i) => (p.k === k ? i : -1)).filter((i) => i >= 0 && !chosen.has(i));
  const reactions = byKind('reaction').filter((i) => c.posts[i].t.split(/\s+/).length <= 4);
  for (const i of pickRandom(reactions, Math.max(2, Math.round((n - chosen.size) * 0.45)))) chosen.add(i);
  const rest = [...byKind('quip'), ...byKind('statement')];
  for (const i of pickRandom(rest, n - chosen.size)) chosen.add(i);
  return [...chosen].slice(0, n).map((i) => c.posts[i]);
}

export function formatExamples(posts) {
  return posts.map((p) => `- "${p.t.replace(/\s+/g, ' ').slice(0, 280)}" (${p.d})`).join('\n');
}
