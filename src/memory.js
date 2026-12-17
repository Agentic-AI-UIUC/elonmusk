// Semantic memory: conversation windows over the messages table, embedded locally with bge-small (CPU, ONNX q8).
import path from 'node:path';
import fs from 'node:fs';
import { cfg } from './config.js';
import { db, q } from './db.js';

const MODEL = 'Xenova/bge-small-en-v1.5';
const DIM = 384;
const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
const GAP_MS = 10 * 60 * 1000;
const MAX_MSGS = 12;
const MAX_CHARS = 1200;
const MSG_CLIP = 1000;
const MIN_CONTENT = 20;
const BATCH = 1;

db.exec(`
CREATE TABLE IF NOT EXISTS mem_windows (
  id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, parent_id TEXT, thread_private INTEGER DEFAULT 0,
  first_msg_id TEXT, last_msg_id TEXT, start_at INTEGER, end_at INTEGER, text TEXT, vec BLOB, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memw_channel ON mem_windows(channel_id, start_at);
`);

const log = (...a) => console.log('[memory]', ...a);
const yieldLoop = () => new Promise((r) => setImmediate(r));

// ---- model ----
let extractor = null;
let extractorP = null;
async function getExtractor() {
  if (extractor) return extractor;
  if (!extractorP) {
    extractorP = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      const cacheDir = process.env.MODEL_CACHE_DIR || path.join(path.dirname(path.resolve(cfg.dbPath)), 'models');
      fs.mkdirSync(cacheDir, { recursive: true });
      env.cacheDir = cacheDir;
      env.allowLocalModels = true;
      const t0 = Date.now();
      const p = await pipeline('feature-extraction', MODEL, {
        dtype: 'q8', device: 'cpu',
        session_options: { intra_op_num_threads: 2, inter_op_num_threads: 1, enableCpuMemArena: false, enableMemPattern: false },
      });
      log(`model loaded in ${Date.now() - t0}ms (cache ${cacheDir})`);
      extractor = p;
      return p;
    })().catch((e) => { extractorP = null; throw e; });
  }
  return extractorP;
}

export async function embed(texts) {
  const ex = await getExtractor();
  const out = await ex(texts, { pooling: 'cls', normalize: true });
  const flat = out.data; // Float32Array [n * DIM]
  const res = [];
  for (let i = 0; i < texts.length; i++) res.push(Float32Array.from(flat.subarray(i * DIM, (i + 1) * DIM)));
  if (typeof out.dispose === 'function') out.dispose();
  return res;
}

const toBlob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b) => {
  const ab = new ArrayBuffer(b.byteLength);
  new Uint8Array(ab).set(b);
  return new Float32Array(ab);
};

// ---- in-memory index ----
const index = new Map(); // id -> { meta, vec }
let loaded = false;
let lastSync = null;
let syncing = null;
const chanCounts = new Map();

function loadIndex() {
  if (loaded) return;
  index.clear();
  const rows = db.prepare(`SELECT id, channel_id, parent_id, thread_private, first_msg_id, last_msg_id, start_at, end_at, text, vec
                           FROM mem_windows WHERE vec IS NOT NULL`).iterate();
  for (const r of rows) {
    const { vec, ...meta } = r;
    if (vec && vec.byteLength === DIM * 4) index.set(r.id, { meta, vec: fromBlob(vec) });
  }
  loaded = true;
}

// ---- windowing ----
function buildWindows(msgs) {
  const wins = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.contentLen >= MIN_CONTENT) wins.push(cur);
    cur = null;
  };
  for (const m of msgs) {
    const content = (m.content || '').trim().slice(0, MSG_CLIP);
    if (!content) continue;
    const line = `[${m.author_name || 'unknown'}]: ${content}`;
    if (cur && (m.created_at - cur.lastAt >= GAP_MS || cur.n >= MAX_MSGS || cur.text.length + 1 + line.length > MAX_CHARS)) flush();
    if (!cur) {
      cur = {
        channel_id: m.channel_id, parent_id: m.parent_id ?? null, thread_private: m.thread_private ? 1 : 0,
        first_msg_id: m.id, last_msg_id: m.id, start_at: m.created_at, end_at: m.created_at, lastAt: m.created_at,
        text: `#${m.channel_name || m.channel_id}\n${line}`, n: 1, contentLen: content.length,
      };
    } else {
      cur.text += `\n${line}`; cur.n++; cur.contentLen += content.length;
      cur.last_msg_id = m.id; cur.end_at = m.created_at; cur.lastAt = m.created_at;
    }
  }
  flush();
  return wins;
}

// Rebuild a channel's windows from `fromAt` (null = whole channel). Returns windows needing embedding.
function rebuildChannel(channelId, fromAt) {
  const msgs = fromAt == null
    ? q(`SELECT id, channel_id, parent_id, thread_private, channel_name, author_name, created_at, content FROM messages
         WHERE channel_id = ? ORDER BY created_at, id`).all(channelId)
    : q(`SELECT id, channel_id, parent_id, thread_private, channel_name, author_name, created_at, content FROM messages
         WHERE channel_id = ? AND created_at >= ? ORDER BY created_at, id`).all(channelId, fromAt);
  const fresh = buildWindows(msgs);
  const old = fromAt == null
    ? q('SELECT id, first_msg_id, last_msg_id, text, vec IS NOT NULL AS has_vec FROM mem_windows WHERE channel_id = ?').all(channelId)
    : q('SELECT id, first_msg_id, last_msg_id, text, vec IS NOT NULL AS has_vec FROM mem_windows WHERE channel_id = ? AND start_at >= ?').all(channelId, fromAt);
  const oldByKey = new Map(old.map((o) => [`${o.first_msg_id}|${o.last_msg_id}|${o.text}`, o]));
  const keep = new Set();
  const toEmbed = [];
  const now = Date.now();
  db.exec('BEGIN');
  try {
    for (const w of fresh) {
      const hit = oldByKey.get(`${w.first_msg_id}|${w.last_msg_id}|${w.text}`);
      if (hit && hit.has_vec) { keep.add(hit.id); continue; }
      if (hit) { keep.add(hit.id); toEmbed.push({ id: hit.id, text: w.text }); continue; }
      const r = q(`INSERT INTO mem_windows (channel_id, parent_id, thread_private, first_msg_id, last_msg_id, start_at, end_at, text, vec, updated_at)
                   VALUES (?,?,?,?,?,?,?,?,NULL,?)`)
        .run(w.channel_id, w.parent_id, w.thread_private, w.first_msg_id, w.last_msg_id, w.start_at, w.end_at, w.text, now);
      const id = Number(r.lastInsertRowid);
      keep.add(id);
      toEmbed.push({ id, text: w.text });
    }
    for (const o of old) if (!keep.has(o.id)) { q('DELETE FROM mem_windows WHERE id = ?').run(o.id); index.delete(o.id); }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return toEmbed;
}

async function runSync() {
  loadIndex();
  const t0 = Date.now();
  // Decide per channel: nothing / incremental / full rebuild.
  const chans = q(`SELECT m.channel_id AS channel_id, MAX(m.created_at) AS last_msg, COUNT(*) AS cnt, MAX(COALESCE(m.edited_at, 0)) AS last_edit
                   FROM messages m GROUP BY m.channel_id`).all();
  const wins = new Map(q('SELECT channel_id, MAX(end_at) AS end_at, MAX(updated_at) AS upd FROM mem_windows GROUP BY channel_id').all().map((r) => [r.channel_id, r]));
  const orphan = new Set(q(`SELECT DISTINCT w.channel_id AS c FROM mem_windows w WHERE
      NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = w.first_msg_id) OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = w.last_msg_id)`)
    .all().map((r) => r.c));
  const live = new Set(chans.map((c) => c.channel_id));
  for (const [cid] of wins) if (!live.has(cid)) orphan.add(cid); // channel fully deleted

  const pending = []; // {id, text}
  let touched = 0;
  for (const cid of orphan) if (!live.has(cid)) {
    q('DELETE FROM mem_windows WHERE channel_id = ?').run(cid);
    for (const [id, e] of index) if (e.meta.channel_id === cid) index.delete(id);
  }
  for (const c of chans) {
    const w = wins.get(c.channel_id);
    const prevCount = chanCounts.get(c.channel_id);
    const shrank = prevCount !== undefined && c.cnt < prevCount;
    const edited = w && c.last_edit > (w.upd || 0);
    const full = orphan.has(c.channel_id) || shrank || edited;
    const newer = !w || c.last_msg > w.end_at;
    chanCounts.set(c.channel_id, c.cnt);
    if (!full && !newer) continue;
    let from = null;
    if (!full && w) from = q('SELECT MAX(start_at) AS s FROM mem_windows WHERE channel_id = ?').get(c.channel_id).s;
    pending.push(...rebuildChannel(c.channel_id, from));
    touched++;
    await yieldLoop();
  }
  // Windows rebuilt but still unembedded from an earlier interrupted run.
  const stray = q('SELECT id, text FROM mem_windows WHERE vec IS NULL').all();
  const seen = new Set(pending.map((p) => p.id));
  for (const s of stray) if (!seen.has(s.id)) pending.push(s);

  pending.sort((a, b) => a.text.length - b.text.length);
  if (pending.length) log(`embedding ${pending.length} windows from ${touched} channels`);
  let done = 0;
  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const vecs = await embed(batch.map((b) => b.text));
    const now = Date.now();
    db.exec('BEGIN');
    try {
      for (let j = 0; j < batch.length; j++) q('UPDATE mem_windows SET vec = ?, updated_at = ? WHERE id = ?').run(toBlob(vecs[j]), now, batch[j].id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    for (let j = 0; j < batch.length; j++) {
      const m = q(`SELECT id, channel_id, parent_id, thread_private, first_msg_id, last_msg_id, start_at, end_at, text FROM mem_windows WHERE id = ?`).get(batch[j].id);
      if (m) index.set(m.id, { meta: m, vec: vecs[j] });
    }
    done += batch.length;
    if (done % (BATCH * 10) === 0 || done === pending.length) log(`embedded ${done}/${pending.length}`);
    await yieldLoop();
  }
  lastSync = Date.now();
  if (pending.length) log(`sync done: ${pending.length} embedded in ${Date.now() - t0}ms, ${index.size} windows indexed`);
  return { embedded: pending.length, windows: index.size, ms: Date.now() - t0 };
}

export async function syncMemory() {
  if (syncing) return syncing;
  syncing = runSync().finally(() => { syncing = null; });
  return syncing;
}

export async function semanticSearch(query, { k = 30, filter } = {}) {
  loadIndex();
  if (!index.size) return [];
  const [qv] = await embed([QUERY_PREFIX + String(query).slice(0, 1000)]);
  const scored = [];
  for (const e of index.values()) {
    let s = 0;
    const v = e.vec;
    for (let i = 0; i < DIM; i++) s += v[i] * qv[i];
    scored.push([s, e.meta]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const out = [];
  for (const [score, meta] of scored) {
    const row = { ...meta, score };
    if (filter) { try { if (!(await filter(row))) continue; } catch { continue; } }
    out.push(row);
    if (out.length >= k) break;
  }
  return out;
}

let timer = null;
export function startMemory() {
  if (process.env.MEMORY_DISABLED === '1' || timer) return;
  const tick = async () => {
    try { await syncMemory(); } catch (e) { log('sync failed:', e.message); }
    timer = setTimeout(tick, 5 * 60 * 1000);
    timer.unref?.();
  };
  timer = setTimeout(tick, 60 * 1000);
  timer.unref?.();
}

export function memoryStats() {
  const windows = q('SELECT COUNT(*) AS n FROM mem_windows').get().n;
  return { windows, embedded: index.size, lastSync, modelLoaded: !!extractor };
}
