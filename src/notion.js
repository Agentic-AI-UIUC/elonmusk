import crypto from 'node:crypto';
import { cfg } from './config.js';
import { db, q } from './db.js';
import { docKey, docsFor, findDoc, refreshDoc } from './docs.js';
import { truncate, fmtTime } from './util.js';

// Notion edits. docs.js reads every Notion doc shared in the server through Notion's public page API; this module
// changes them. With NOTION_TOKEN set (a Notion web session, kept in SSM like the Discord token) the bot works in
// Notion as the account NOTION_ACT_AS names: it moves cards, fills in fields, adds rows, comments and appends to
// pages, and every change is logged here so "undo that" works.
//
// Limits: only Notion docs this place's audience can read (the same scoping as read_doc, or a link in the ask
// itself), only what that Notion account may edit (pages shared with it, or public links that allow editing), and
// in public channels only for operators. Built Dec 11 after "update the notion" got "Notion updated." with no
// change behind it, then "drag the card yourself".

db.exec(`CREATE TABLE IF NOT EXISTS notion_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, asker_id TEXT, asker_name TEXT, channel_id TEXT, place TEXT,
  action TEXT, block_id TEXT, space_id TEXT, parent_id TEXT, title TEXT, doc_key TEXT, changes TEXT, undone_at INTEGER
)`);

const BASE = 'https://app.notion.com/api/v3';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const uuid = () => crypto.randomUUID();
const val = (rec) => rec?.value?.value || rec?.value || null;
const roleOf = (rec) => rec?.value?.role || rec?.role || null;
const hexId = (s) => { const m = String(s || '').replace(/-/g, '').match(/([0-9a-f]{32})(?![0-9a-f])/i); return m ? m[1].toLowerCase() : null; };
const dashed = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
export const pageUrl = (id) => `https://app.notion.com/p/${String(id).replace(/-/g, '')}`;
const CAN_EDIT = new Set(['editor', 'read_and_write']);

export const notionWritable = () => !!cfg.notion?.token && cfg.notion.write !== false;

// ---------- API ----------

let actor = null; // { id, email, name } of the account the bot acts as
async function call(path, body, { uid = actor?.id, timeout = 20000 } = {}) {
  const r = await fetch(`${BASE}/${path}`, {
    method: 'POST', signal: AbortSignal.timeout(timeout), body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'user-agent': UA, cookie: `token_v2=${cfg.notion.token}`, ...(uid ? { 'x-notion-active-user-header': uid } : {}) },
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (!r.ok) {
    const why = j?.debugMessage || j?.message || `HTTP ${r.status}`;
    throw new Error(r.status === 401 ? 'the bot\'s Notion login has expired (a maintainer has to refresh NOTION_TOKEN)' : `Notion said: ${why}`);
  }
  if (!j) throw new Error(`Notion sent back something that isn't JSON (HTTP ${r.status})`);
  return j;
}

export async function whoAmI() {
  if (actor) return actor;
  const j = await call('getSpaces', {}, { uid: null, timeout: 15000 });
  const users = Object.entries(j).map(([id, v]) => { const u = val(v?.notion_user?.[id]); return { id, email: u?.email || '', name: u?.name || '' }; });
  const want = String(cfg.notion.actAs || '').toLowerCase().trim();
  const pick = want ? users.find((u) => u.email.toLowerCase() === want || u.id === want) : users.length === 1 ? users[0] : null;
  // The session may hold more than one account; the bot only ever acts as the one named here.
  if (!pick) throw new Error(want ? `the bot's Notion login has no account ${want}` : 'the Notion login holds several accounts; set NOTION_ACT_AS');
  actor = pick;
  return actor;
}
const api = async (path, body, opts) => { await whoAmI(); return call(path, body, opts); };

async function records(table, ids, spaceId) {
  const j = await api('syncRecordValuesMain', { requests: ids.map((id) => ({ pointer: { table, id, ...(spaceId ? { spaceId } : {}) }, version: -1 })) });
  const out = {};
  for (const id of ids) {
    const rec = j.recordMap?.[table]?.[id];
    const v = val(rec);
    out[id] = v ? { value: v, role: roleOf(rec), spaceId: rec?.spaceId || v.space_id } : null;
  }
  return out;
}

async function pageChunk(pageId) {
  const rm = { block: {}, collection: {}, notion_user: {} };
  let cursor = { stack: [] };
  for (let chunk = 0; chunk < 8; chunk++) {
    const j = await api('loadPageChunk', { pageId, limit: 100, cursor, chunkNumber: chunk, verticalColumns: false });
    for (const t of Object.keys(rm)) Object.assign(rm[t], j.recordMap?.[t] || {});
    if (!j.cursor?.stack?.length) break;
    cursor = j.cursor;
  }
  return rm;
}

// Since about Sep 2026 Notion refuses a raw "set" on a block's properties ("Block property value updates must use
// high-level property operations"); its web app wraps the same set in updateBlockPropertyValue. Captured from the
// web app on Dec 11, 2026.
export function wrapPropertyOp(o) {
  if (o.pointer?.table !== 'block' || o.command !== 'set' || o.path?.[0] !== 'properties' || o.path.length !== 2) return o;
  return { command: 'updateBlockPropertyValue', pointer: o.pointer, path: o.path, args: { primitiveOp: { command: 'set', args: o.args } }, blockPropertyValueExpectedVersions: {}, additionalUpdatedPointers: [o.pointer] };
}

async function submit(spaceId, ops, label) {
  const { id: uid } = await whoAmI();
  const now = Date.now();
  const touched = [...new Set(ops.filter((o) => o.pointer.table === 'block').map((o) => o.pointer.id))];
  const all = [...ops.map(wrapPropertyOp), ...touched.map((id) => ({ pointer: { table: 'block', id, spaceId }, path: [], command: 'update', args: { last_edited_time: now, last_edited_by_id: uid, last_edited_by_table: 'notion_user' } }))];
  const body = { requestId: uuid(), transactions: [{ id: uuid(), spaceId, debug: { userAction: `elonBot.${label}` }, operations: all }] };
  try { await api('saveTransactionsFanout', body); } catch (e) {
    if (!/HTTP 404|not found/i.test(e.message)) throw e;
    await api('saveTransactions', body);
  }
}

// ---------- reading ----------

function mention(ann, users = {}) {
  const a = (Array.isArray(ann) ? ann[0] : null) || [];
  if (a[0] === 'd') { const d = a[1] || {}; return [d.start_date + (d.start_time ? ` ${d.start_time}` : ''), d.end_date].filter(Boolean).join(' to '); }
  if (a[0] === 'u') return `@${users[a[1]] || 'someone'}`;
  if (a[0] === 'p') return '[page]';
  return '';
}
export function plain(arr, users) {
  if (!Array.isArray(arr)) return '';
  return arr.map(([t, ann]) => (t === '‣' ? mention(ann, users) : t)).join('');
}
export function shown(prop, s) {
  if (!prop) return '';
  if (s?.type === 'checkbox') return plain(prop) === 'Yes' ? 'Yes' : 'No';
  if (s?.type === 'multi_select') return plain(prop).split(',').map((x) => x.trim()).filter(Boolean).join(', ');
  return plain(prop);
}

// Databases inside a doc (the doc page itself when it is one, and every inline or linked database on it).
const collCache = new Map();
async function collectionsIn(pageId) {
  const hit = collCache.get(pageId);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.colls;
  const rm = await pageChunk(pageId);
  const colls = [];
  for (const [id, rec] of Object.entries(rm.block)) {
    const b = val(rec);
    if (!b || b.alive === false || !/^collection_view/.test(b.type || '')) continue;
    const collId = b.collection_id || b.format?.collection_pointer?.id;
    if (!collId || colls.some((c) => c.id === collId)) continue;
    const spaceId = rec?.spaceId || b.space_id;
    let c = val(rm.collection[collId]);
    let role = roleOf(rm.collection[collId]);
    if (!c) { const r = (await records('collection', [collId], spaceId))[collId]; c = r?.value; role = r?.role; }
    if (!c) continue;
    colls.push({ id: collId, viewId: (b.view_ids || [])[0], spaceId, name: plain(c.name) || 'Database', schema: c.schema || {}, role, blockId: id });
  }
  collCache.set(pageId, { at: Date.now(), colls });
  return colls;
}

export async function rowsOf(coll) {
  const j = await api('queryCollection?src=initial_load', {
    source: { type: 'collection', id: coll.id, spaceId: coll.spaceId }, collectionView: { id: coll.viewId, spaceId: coll.spaceId },
    loader: { type: 'reducer', reducers: { collection_group_results: { type: 'results', limit: 500 } }, searchQuery: '', userTimeZone: cfg.tz },
  });
  const ids = j.result?.reducerResults?.collection_group_results?.blockIds || [];
  return ids.map((id) => {
    const rec = j.recordMap?.block?.[id];
    const b = val(rec);
    return b && b.alive !== false ? { id, block: b, role: roleOf(rec), coll } : null;
  }).filter(Boolean);
}

export const propEntries = (coll) => Object.entries(coll.schema || {});
export function rowTitle(row) { return plain(row.block.properties?.title) || '(untitled)'; }
// "UIUC-2" or "#12": a short ID-like text column that names the row.
export function rowId(row) {
  for (const [pid, s] of propEntries(row.coll)) {
    if (s.type !== 'text' || !/^(?:id|key|ticket|issue|#|no\.?|number)$/i.test(String(s.name).trim())) continue;
    const v = plain(row.block.properties?.[pid]).trim();
    if (v) return v;
  }
  return '';
}
export function rowLine(row, { all = false } = {}) {
  const props = row.block.properties || {};
  const bits = propEntries(row.coll).filter(([pid, s]) => pid !== 'title' && props[pid] && (all || ['status', 'select', 'text', 'date', 'person', 'checkbox', 'number', 'multi_select'].includes(s.type)))
    .map(([pid, s]) => `${s.name}: ${truncate(shown(props[pid], s), 80)}`).filter((x) => !/:\s*$/.test(x));
  const id = rowId(row);
  return `"${rowTitle(row)}"${id ? ` (${id})` : ''}${bits.length ? ` | ${bits.join(' | ')}` : ''} | ${pageUrl(row.id)}`;
}

// ---------- matching ----------

const norm = (s) => String(s || '').toLowerCase().replace(/[‘’“”"'`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const STOP = new Set('the a an and or of to in on for via with task tasks card row ticket item integration integrate integrating mcp notion dashboard board one this that it please our my your'.split(' '));
// How well a row matches what the asker called it: an exact ID or title wins; otherwise the share of their
// distinctive words that appear in the title. Words that appear in most rows ("Composio", "OAuth2") count less.
export function scoreRows(rows, ref) {
  const r = norm(ref);
  const hex = hexId(ref);
  const words = r.split(' ').filter((w) => w && !STOP.has(w) && !(w.length === 1 && !/\d/.test(w)));
  const df = new Map();
  for (const w of words) df.set(w, rows.filter((row) => norm(rowTitle(row)).split(' ').some((t) => t === w || (t.length > 3 && w.length > 3 && (t.startsWith(w) || w.startsWith(t))))).length);
  return rows.map((row) => {
    const props = row.block.properties || {};
    if (hex && row.id.replace(/-/g, '') === hex) return { row, score: 100 };
    for (const [pid, s] of propEntries(row.coll)) {
      if (s.type !== 'title' && s.type !== 'text') continue;
      const v = norm(plain(props[pid]));
      if (v && r && v === r) return { row, score: s.type === 'title' ? 95 : 92 };
    }
    if (!words.length) return { row, score: 0 };
    const title = norm(rowTitle(row));
    const tw = title.split(' ');
    let got = 0, total = 0;
    for (const w of words) {
      const weight = Math.log(1 + rows.length / (1 + (df.get(w) || 0)));
      total += weight;
      if (tw.some((t) => t === w || (t.length > 3 && w.length > 3 && (t.startsWith(w) || w.startsWith(t))))) got += weight;
    }
    return { row, score: Math.round((80 * got) / (total || 1)) + (r && title.includes(r) ? 10 : 0) };
  }).sort((a, b) => b.score - a.score);
}
export function pickRow(rows, ref) {
  const ranked = scoreRows(rows, ref).filter((x) => x.score >= 40);
  if (!ranked.length) return { none: true };
  const [a, b] = ranked;
  if (a.score >= 90 && (!b || b.score < 90)) return { row: a.row };
  if (!b || a.score - b.score >= 15) return { row: a.row };
  return { ambiguous: ranked.slice(0, 5).map((x) => x.row) };
}

// ---------- values ----------

const STATUS_WORDS = {
  done: ['done', 'complete', 'completed'], complete: ['done', 'complete', 'completed'], completed: ['done', 'complete'], finished: ['done', 'complete'], shipped: ['done', 'complete'], merged: ['done', 'complete'], closed: ['done', 'complete'], resolved: ['done', 'complete'],
  review: ['in review', 'review'], 'in review': ['in review', 'review'], reviewing: ['in review'], qa: ['in review', 'qa'], 'pr open': ['in review'],
  'in progress': ['in progress', 'doing'], wip: ['in progress', 'doing'], doing: ['in progress', 'doing'], started: ['in progress'], working: ['in progress'],
  todo: ['todo', 'to do', 'not started'], 'to do': ['todo', 'to do', 'not started'], 'not started': ['not started', 'todo', 'to do'], backlog: ['backlog'],
  canceled: ['canceled', 'cancelled'], cancelled: ['canceled', 'cancelled'], dropped: ['canceled', 'cancelled'], 'wont do': ['canceled', 'cancelled'],
};
export function optionFor(s, v) {
  const want = norm(v);
  const opts = s.options || [];
  const squash = (x) => norm(x).replace(/ /g, '');
  let o = opts.find((x) => norm(x.value) === want) || opts.find((x) => squash(x.value) === squash(v));
  if (!o && STATUS_WORDS[want]) o = STATUS_WORDS[want].map((w) => opts.find((x) => norm(x.value) === w)).find(Boolean);
  if (!o && s.type === 'status') {
    const g = (s.groups || []).find((x) => norm(x.name) === want || (STATUS_WORDS[want] || []).includes(norm(x.name)));
    if (g) o = opts.find((x) => x.id === g.optionIds?.[0]);
  }
  return o || null;
}
const optionList = (s) => (s.options || []).map((o) => o.value).join(', ');

function parseDate(v) {
  const s = String(v).trim();
  let m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2}))?/);
  if (m) return { type: m[2] ? 'datetime' : 'date', start_date: m[1], ...(m[2] ? { start_time: m[2].padStart(5, '0'), time_zone: cfg.tz } : {}) };
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: cfg.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return { type: 'date', start_date: ymd };
}

// A value in the shape Notion stores for that column type. Throws a plain-English reason when it can't.
export function encode(s, v) {
  const empty = v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
  switch (s.type) {
    case 'title': case 'text': case 'url': case 'email': case 'phone_number':
      return empty ? [] : [[String(Array.isArray(v) ? v.join(', ') : v)]];
    case 'number': {
      if (empty) return [];
      const n = Number(String(v).replace(/[,$\s]/g, ''));
      if (!Number.isFinite(n)) throw new Error(`${s.name} is a number column; "${v}" isn't a number`);
      return [[String(n)]];
    }
    case 'select': case 'status': {
      if (empty) { if (s.type === 'status') throw new Error(`${s.name} can't be blank; options: ${optionList(s)}`); return []; }
      const o = optionFor(s, v);
      if (!o) throw new Error(`"${v}" isn't an option for ${s.name} (options: ${optionList(s)})`);
      return [[o.value]];
    }
    case 'multi_select': {
      if (empty) return [];
      const list = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);
      const vals = list.map((x) => { const o = optionFor(s, x); if (!o) throw new Error(`"${x}" isn't an option for ${s.name} (options: ${optionList(s)})`); return o.value; });
      return [[[...new Set(vals)].join(',')]];
    }
    case 'checkbox': return [[/^(?:yes|true|y|1|checked|on|done|x)$/i.test(String(v).trim()) || v === true ? 'Yes' : 'No']];
    case 'date': {
      if (empty) return [];
      const d = parseDate(v);
      if (!d) throw new Error(`${s.name} is a date column; give a date like 2026-12-18`);
      return [['‣', [['d', d]]]];
    }
    default:
      throw new Error(`${s.name} is a ${s.type} column, which I can't set${s.type === 'person' ? ' (people columns need a Notion account; put the name in a text column instead)' : ''}`);
  }
}
export function findProp(coll, name) {
  const want = norm(name);
  const entries = propEntries(coll);
  return entries.find(([, s]) => norm(s.name) === want) || entries.find(([, s]) => norm(s.name).replace(/ /g, '') === want.replace(/ /g, ''))
    || (/^(?:name|title|task)$/.test(want) ? entries.find(([, s]) => s.type === 'title') : null)
    || (want === 'status' ? entries.find(([, s]) => s.type === 'status') : null) || null;
}
const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

// ---------- scope ----------

// Notion docs this place may touch: the ones shared where its whole audience can read them, plus a Notion link
// that is in the ask itself.
function allowedDocs(ctx, ref) {
  const place = ctx.place || ctx.mode;
  const notionDocs = (rows) => rows.filter((d) => String(d.key || '').startsWith('notion:') && !String(d.key).startsWith('notion:site'));
  if (ref) {
    const d = findDoc(ref, place);
    if (d && String(d.key || '').startsWith('notion:') && !String(d.key).startsWith('notion:site')) {
      if (!d.uncached) return [d];
      const known = q('SELECT 1 FROM docs WHERE key = ?').get(d.key);
      if (!known && String(ctx.question || '').includes(String(ref).trim())) return [d];
      return [];
    }
    return [];
  }
  return notionDocs(docsFor(place)).slice(0, 12);
}
const pageIdOf = (d) => dashed(String(d.key).replace(/^notion:/, ''));

function gate(ctx) {
  if (!notionWritable()) return 'Not done: Notion editing isn\'t set up on this bot (no Notion login). Reading still works.';
  if (ctx.place?.public && !ctx.isOperator) return 'Not done: I only edit Notion from the team channels (or for operators). Ask in your project\'s channel or thread.';
  return null;
}

// Every database in the allowed docs, or one doc's.
async function databases(ctx, doc) {
  const docs = allowedDocs(ctx, doc);
  if (doc && !docs.length) return { error: `Not done: no Notion doc matching "${doc}" is shared where this audience can read it. Pass the dashboard's link or its title from the DOCS block.` };
  if (!docs.length) return { error: 'Not done: no Notion doc has been shared where this audience can read it.' };
  const out = [];
  const errors = [];
  await Promise.all(docs.map(async (d) => {
    try { for (const c of await collectionsIn(pageIdOf(d))) out.push({ ...c, doc: d }); } catch (e) { errors.push(`${d.title || d.url}: ${e.message}`); }
  }));
  if (!out.length) return { error: `Not done: ${errors.length ? `couldn't open the Notion doc (${errors.join('; ')})` : 'no database found in the Notion docs shared here'}.` };
  return { colls: out };
}

async function findTarget(ctx, { doc, row, database }) {
  const found = await databases(ctx, doc);
  if (found.error) return found;
  let colls = found.colls;
  if (database) { const want = norm(database); const f = colls.filter((c) => norm(c.name).includes(want)); if (f.length) colls = f; }
  const rows = (await Promise.all(colls.map((c) => rowsOf(c).catch(() => [])))).flat();
  if (!row) return { colls, rows };
  const pick = pickRow(rows, row);
  if (pick.none) return { error: `Not done: no row matches "${row}" in ${colls.map((c) => `"${c.name}"`).join(', ')}. Try the task ID or more of its title.`, colls, rows };
  if (pick.ambiguous) return { error: `Not done: "${row}" matches several rows. Which one?\n${pick.ambiguous.map((r) => `- ${rowLine(r)}`).join('\n')}`, colls, rows };
  return { colls, rows, row: pick.row };
}

function log(ctx, action, rec) {
  const info = q(`INSERT INTO notion_edits (at, asker_id, asker_name, channel_id, place, action, block_id, space_id, parent_id, title, doc_key, changes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), ctx.asker?.id || '', ctx.asker?.name || '', ctx.channelId || '', ctx.place?.baseId || ctx.channelId || '',
    action, rec.blockId, rec.spaceId, rec.parentId || null, rec.title || '', rec.docKey || '', JSON.stringify(rec.changes || []));
  return Number(info.lastInsertRowid);
}
function afterWrite(doc) {
  if (doc?.key) refreshDoc(doc.key).catch(() => {});
  collCache.clear();
}
const who = (ctx) => ctx.asker?.name || 'someone';

// ---------- tools ----------

export async function notion_find(args, ctx) {
  if (!cfg.notion?.token) return 'Notion live reads need the bot\'s Notion login, which isn\'t set up; use read_doc instead.';
  try {
    const t = await findTarget(ctx, { doc: args.doc, database: args.database });
    if (t.error) return t.error;
    let rows = t.rows;
    if (args.query) rows = scoreRows(rows, args.query).filter((x) => x.score >= 40).map((x) => x.row);
    if (args.status) { rows = rows.filter((r) => { const p = findProp(r.coll, 'status'); return p && norm(shown(r.block.properties?.[p[0]], p[1])) === norm(args.status); }); }
    const lim = Math.min(Number(args.limit) || 25, 60);
    const head = t.colls.map((c) => `"${c.name}" in ${c.doc.title || 'a Notion doc'} (${c.role && CAN_EDIT.has(c.role) ? 'I can edit it' : 'read-only for me'}); columns: ${propEntries(c).map(([, s]) => `${s.name} [${s.type}${s.options ? `: ${s.options.map((o) => o.value).join(' / ')}` : ''}]`).join(', ')}`).join('\n');
    return `Live from Notion (${fmtTime(Date.now())}):\n${head}\n\n${rows.length ? rows.slice(0, lim).map((r) => `- ${rowLine(r, { all: !!args.query })}`).join('\n') : 'No rows match.'}${rows.length > lim ? `\n(${rows.length - lim} more)` : ''}`;
  } catch (e) { return `Could not read Notion: ${e.message}`; }
}

async function doUpdate(args, ctx) {
  const set = args.set && typeof args.set === 'object' ? args.set : null;
  if (!set || !Object.keys(set).length) return 'Not done: say which fields to change, e.g. set {"Status": "Done"}.';
  if (!args.row) return 'Not done: which row? Pass its ID (e.g. UIUC-2), title or link.';
  const t = await findTarget(ctx, args);
  if (t.error) return t.error;
  const row = t.row;
  if (row.role && !CAN_EDIT.has(row.role)) return `Not done: the bot's Notion account can only read "${rowTitle(row)}" (${row.role}). The doc's owner has to give it edit access.`;
  const ops = [];
  const changes = [];
  const unchanged = [];
  for (const [name, v] of Object.entries(set)) {
    const p = findProp(row.coll, name);
    if (!p) return `Not done: "${rowTitle(row)}" has no column "${name}". Columns: ${propEntries(row.coll).map(([, s]) => s.name).join(', ')}.`;
    const [pid, s] = p;
    let value;
    try { value = encode(s, v); } catch (e) { return `Not done: ${e.message}.`; }
    const old = row.block.properties?.[pid] || [];
    if (same(old, value)) { unchanged.push(`${s.name} was already ${shown(old, s) || 'blank'}`); continue; }
    ops.push({ pointer: { table: 'block', id: row.id, spaceId: row.coll.spaceId }, path: ['properties', pid], command: 'set', args: value });
    changes.push({ pid, name: s.name, type: s.type, old, new: value });
  }
  const label = `"${rowTitle(row)}"${rowId(row) ? ` (${rowId(row)})` : ''} in ${row.coll.name}`;
  if (!ops.length) return `Nothing to change: ${label}: ${unchanged.join('; ')}. ${pageUrl(row.id)}`;
  const diff = changes.map((c) => `${c.name} ${shown(c.old, row.coll.schema[c.pid]) || '(blank)'} -> ${shown(c.new, row.coll.schema[c.pid]) || '(blank)'}`).join('; ');
  if (ctx.dryRun) return `[dry run] Updated ${label}: ${diff}.${unchanged.length ? ` Already set: ${unchanged.join('; ')}.` : ''} ${pageUrl(row.id)}`;
  await submit(row.coll.spaceId, ops, 'update');
  const id = log(ctx, 'update', { blockId: row.id, spaceId: row.coll.spaceId, parentId: row.coll.id, title: rowTitle(row), docKey: row.coll.doc?.key, changes });
  afterWrite(row.coll.doc);
  // Read it back: the report says what Notion shows now, not what was sent.
  const now = (await records('block', [row.id], row.coll.spaceId))[row.id]?.value;
  const off = changes.filter((c) => !same(now?.properties?.[c.pid] || [], c.new)).map((c) => `${c.name} reads back as ${shown(now?.properties?.[c.pid], row.coll.schema[c.pid]) || '(blank)'}`);
  return `Updated ${label}: ${diff}.${unchanged.length ? ` Already set: ${unchanged.join('; ')}.` : ''} ${off.length ? `Check: ${off.join('; ')}.` : 'Checked: Notion shows the new value.'} Notion edit #${id}, undoable ("undo #${id}"). ${pageUrl(row.id)}`;
}

async function doCreate(args, ctx) {
  const title = String(args.title || args.set?.Task || args.set?.Name || '').trim();
  if (!title) return 'Not done: a new row needs a title.';
  const t = await findTarget(ctx, { doc: args.doc, database: args.database });
  if (t.error) return t.error;
  if (t.colls.length > 1 && !args.database) return `Not done: there are several databases (${t.colls.map((c) => `"${c.name}"`).join(', ')}). Which one?`;
  const coll = t.colls[0];
  if (coll.role && !CAN_EDIT.has(coll.role)) return `Not done: the bot's Notion account can only read "${coll.name}".`;
  const dup = t.rows.find((r) => r.coll.id === coll.id && norm(rowTitle(r)) === norm(title));
  if (dup && !args.allow_duplicate) return `Not done: "${coll.name}" already has a row titled that: ${rowLine(dup)}. Update it instead, or say it should be a second one.`;
  const props = { title: [[title]] };
  const changes = [];
  for (const [name, v] of Object.entries(args.set || {})) {
    if (/^(?:task|name|title)$/i.test(name)) continue;
    const p = findProp(coll, name);
    if (!p) return `Not done: "${coll.name}" has no column "${name}". Columns: ${propEntries(coll).map(([, s]) => s.name).join(', ')}.`;
    try { props[p[0]] = encode(p[1], v); } catch (e) { return `Not done: ${e.message}.`; }
    changes.push(`${p[1].name}: ${shown(props[p[0]], p[1])}`);
  }
  // A status column starts at its default option when the asker didn't pick one.
  const st = propEntries(coll).find(([, s]) => s.type === 'status');
  if (st && !props[st[0]] && st[1].defaultOption) props[st[0]] = [[st[1].defaultOption]];
  if (ctx.dryRun) return `[dry run] Created "${title}" in ${coll.name}${changes.length ? ` (${changes.join(', ')})` : ''}.`;
  const { id: uid } = await whoAmI();
  const id = uuid();
  const now = Date.now();
  await submit(coll.spaceId, [{ pointer: { table: 'block', id, spaceId: coll.spaceId }, path: [], command: 'set', args: {
    type: 'page', id, version: 1, alive: true, parent_id: coll.id, parent_table: 'collection', space_id: coll.spaceId, properties: props,
    created_time: now, created_by_id: uid, created_by_table: 'notion_user', last_edited_time: now, last_edited_by_id: uid, last_edited_by_table: 'notion_user',
  } }], 'create');
  const back = (await records('block', [id], coll.spaceId))[id]?.value;
  const n = log(ctx, 'create', { blockId: id, spaceId: coll.spaceId, parentId: coll.id, title, docKey: coll.doc?.key });
  afterWrite(coll.doc);
  return `${back?.alive ? 'Created' : 'Sent but not confirmed:'} "${title}" in ${coll.name}${changes.length ? ` (${changes.join(', ')})` : ''}. Notion edit #${n}, undoable. ${pageUrl(id)}`;
}

// The page a comment or text goes on: a row (by row) or the doc page itself.
async function targetPage(args, ctx) {
  if (args.row) {
    const t = await findTarget(ctx, args);
    if (t.error) return t;
    return { id: t.row.id, spaceId: t.row.coll.spaceId, title: rowTitle(t.row), role: t.row.role, doc: t.row.coll.doc };
  }
  const docs = allowedDocs(ctx, args.doc);
  if (!args.doc) return { error: 'Not done: which page? Pass the doc (link or title) or a row.' };
  if (!docs.length) return { error: `Not done: no Notion doc matching "${args.doc}" is shared where this audience can read it.` };
  const pid = pageIdOf(docs[0]);
  const r = (await records('block', [pid]))[pid];
  if (!r) return { error: 'Not done: the bot\'s Notion account can\'t open that page.' };
  return { id: pid, spaceId: r.spaceId, title: plain(r.value.properties?.title) || docs[0].title || 'page', role: r.role, doc: docs[0] };
}

async function doComment(args, ctx) {
  const text = String(args.text || '').trim();
  if (!text) return 'Not done: empty comment.';
  const p = await targetPage(args, ctx);
  if (p.error) return p.error;
  if (p.role && !CAN_EDIT.has(p.role) && p.role !== 'comment_only') return `Not done: the bot's Notion account can't comment on "${p.title}" (${p.role}).`;
  if (ctx.dryRun) return `[dry run] Commented on "${p.title}": "${truncate(text, 200)}"`;
  const { id: uid } = await whoAmI();
  const disc = uuid(), cm = uuid(), now = Date.now();
  const sp = p.spaceId;
  await submit(sp, [
    { pointer: { table: 'discussion', id: disc, spaceId: sp }, path: [], command: 'set', args: { id: disc, version: 1, parent_id: p.id, parent_table: 'block', resolved: false, comments: [cm], space_id: sp } },
    { pointer: { table: 'comment', id: cm, spaceId: sp }, path: [], command: 'set', args: { id: cm, version: 1, alive: true, parent_id: disc, parent_table: 'discussion', text: [[`${text}`]], created_by_id: uid, created_by_table: 'notion_user', created_time: now, last_edited_time: now, space_id: sp } },
    { pointer: { table: 'block', id: p.id, spaceId: sp }, path: ['discussions'], command: 'listAfter', args: { id: disc } },
  ], 'comment');
  const n = log(ctx, 'comment', { blockId: cm, spaceId: sp, parentId: p.id, title: p.title, docKey: p.doc?.key, changes: [{ discussion: disc }] });
  return `Commented on "${p.title}": "${truncate(text, 200)}". Notion edit #${n}, undoable. ${pageUrl(p.id)}`;
}

// Plain lines become paragraphs; "- " bullets, "[ ] "/"[x] " to-dos, "# " headings.
export function blocksFromText(text) {
  return String(text || '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).map((l) => {
    let m;
    if ((m = l.match(/^\s*[-*•]\s+(.*)$/))) return { type: 'bulleted_list', text: m[1] };
    if ((m = l.match(/^\s*\[( |x|X)\]\s+(.*)$/))) return { type: 'to_do', text: m[2], checked: m[1].toLowerCase() === 'x' };
    if ((m = l.match(/^\s*(#{1,3})\s+(.*)$/))) return { type: ['header', 'sub_header', 'sub_sub_header'][m[1].length - 1], text: m[2] };
    if ((m = l.match(/^\s*\d+[.)]\s+(.*)$/))) return { type: 'numbered_list', text: m[1] };
    return { type: 'text', text: l.trim() };
  });
}

async function doAppend(args, ctx) {
  const blocks = blocksFromText(args.text);
  if (!blocks.length) return 'Not done: nothing to add.';
  if (blocks.length > 40) return 'Not done: that\'s over 40 blocks; add it in parts.';
  const p = await targetPage(args, ctx);
  if (p.error) return p.error;
  if (p.role && !CAN_EDIT.has(p.role)) return `Not done: the bot's Notion account can only read "${p.title}".`;
  if (ctx.dryRun) return `[dry run] Added ${blocks.length} block(s) to "${p.title}".`;
  const { id: uid } = await whoAmI();
  const now = Date.now();
  const ids = [];
  const ops = [];
  for (const b of blocks) {
    const id = uuid();
    ids.push(id);
    ops.push({ pointer: { table: 'block', id, spaceId: p.spaceId }, path: [], command: 'set', args: {
      type: b.type, id, version: 1, alive: true, parent_id: p.id, parent_table: 'block', space_id: p.spaceId,
      properties: { title: [[b.text]], ...(b.type === 'to_do' ? { checked: [[b.checked ? 'Yes' : 'No']] } : {}) },
      created_time: now, created_by_id: uid, created_by_table: 'notion_user', last_edited_time: now, last_edited_by_id: uid, last_edited_by_table: 'notion_user',
    } });
    ops.push({ pointer: { table: 'block', id: p.id, spaceId: p.spaceId }, path: ['content'], command: 'listAfter', args: { id } });
  }
  await submit(p.spaceId, ops, 'append');
  const n = log(ctx, 'append', { blockId: p.id, spaceId: p.spaceId, parentId: p.id, title: p.title, docKey: p.doc?.key, changes: ids });
  afterWrite(p.doc);
  return `Added ${blocks.length} block(s) to the end of "${p.title}". Notion edit #${n}, undoable. ${pageUrl(p.id)}`;
}

async function doReplace(args, ctx) {
  const find = String(args.find || '').trim();
  if (!find) return 'Not done: say what text to replace (find).';
  const p = await targetPage(args, ctx);
  if (p.error) return p.error;
  if (p.role && !CAN_EDIT.has(p.role)) return `Not done: the bot's Notion account can only read "${p.title}".`;
  const rm = await pageChunk(p.id);
  const hits = Object.entries(rm.block).map(([id, rec]) => ({ id, b: val(rec) }))
    .filter(({ id, b }) => b && b.alive !== false && id !== p.id && !/^(?:page|collection_view)/.test(b.type || '') && plain(b.properties?.title).toLowerCase().includes(find.toLowerCase()));
  if (!hits.length) return `Not done: "${find}" isn't on "${p.title}".`;
  if (hits.length > 1 && !args.all) return `Not done: "${find}" is in ${hits.length} places on "${p.title}":\n${hits.slice(0, 5).map((h) => `- ${truncate(plain(h.b.properties?.title), 120)}`).join('\n')}\nSay which, or all.`;
  const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const changes = hits.map(({ id, b }) => ({ id, old: b.properties?.title || [], new: [[plain(b.properties?.title).replace(re, String(args.replace ?? ''))]] }));
  if (ctx.dryRun) return `[dry run] Replaced "${find}" with "${args.replace ?? ''}" in ${changes.length} block(s) on "${p.title}".`;
  await submit(p.spaceId, changes.map((c) => ({ pointer: { table: 'block', id: c.id, spaceId: p.spaceId }, path: ['properties', 'title'], command: 'set', args: c.new })), 'replace');
  const n = log(ctx, 'replace', { blockId: p.id, spaceId: p.spaceId, parentId: p.id, title: p.title, docKey: p.doc?.key, changes });
  afterWrite(p.doc);
  return `Replaced "${find}" with "${args.replace ?? ''}" in ${changes.length} block(s) on "${p.title}" (that line's formatting is reset to plain text). Notion edit #${n}, undoable. ${pageUrl(p.id)}`;
}

async function doUndo(args, ctx) {
  const here = ctx.place?.baseId || ctx.channelId || '';
  const e = args.edit_id
    ? q('SELECT * FROM notion_edits WHERE id = ?').get(Number(String(args.edit_id).replace(/\D/g, '')))
    : q('SELECT * FROM notion_edits WHERE place = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1').get(here);
  if (!e) return 'Not done: no Notion edit of mine to undo here.';
  if (e.undone_at) return `Nothing to do: Notion edit #${e.id} was already undone ${fmtTime(e.undone_at)}.`;
  if (e.place !== here && !ctx.isOperator) return `Not done: Notion edit #${e.id} was made in another channel; undo it there.`;
  const changes = JSON.parse(e.changes || '[]');
  const sp = e.space_id;
  const ops = [];
  const notes = [];
  if (e.action === 'update') {
    const now = (await records('block', [e.block_id], sp))[e.block_id]?.value;
    for (const c of changes) {
      if (!same(now?.properties?.[c.pid] || [], c.new)) { notes.push(`${c.name} was changed again since (now ${plain(now?.properties?.[c.pid]) || 'blank'}), left as is`); continue; }
      ops.push({ pointer: { table: 'block', id: e.block_id, spaceId: sp }, path: ['properties', c.pid], command: 'set', args: c.old });
      notes.push(`${c.name} back to ${plain(c.old) || '(blank)'}`);
    }
  } else if (e.action === 'create') {
    ops.push({ pointer: { table: 'block', id: e.block_id, spaceId: sp }, path: [], command: 'update', args: { alive: false } });
    notes.push(`removed the row "${e.title}" (it sits in Notion's trash for 30 days)`);
  } else if (e.action === 'comment') {
    // Notion won't delete a comment that is still listed in its discussion, so take it out of both lists too.
    const disc = changes[0]?.discussion;
    ops.push({ pointer: { table: 'comment', id: e.block_id, spaceId: sp }, path: [], command: 'update', args: { alive: false } });
    if (disc) {
      ops.push({ pointer: { table: 'discussion', id: disc, spaceId: sp }, path: ['comments'], command: 'listRemove', args: { id: e.block_id } });
      ops.push({ pointer: { table: 'block', id: e.parent_id, spaceId: sp }, path: ['discussions'], command: 'listRemove', args: { id: disc } });
    }
    notes.push('deleted the comment');
  } else if (e.action === 'append') {
    for (const id of changes) {
      ops.push({ pointer: { table: 'block', id, spaceId: sp }, path: [], command: 'update', args: { alive: false } });
      ops.push({ pointer: { table: 'block', id: e.block_id, spaceId: sp }, path: ['content'], command: 'listRemove', args: { id } });
    }
    notes.push(`removed the ${changes.length} block(s) I added`);
  } else if (e.action === 'replace') {
    const now = await records('block', changes.map((c) => c.id), sp);
    for (const c of changes) {
      if (!same(now[c.id]?.value?.properties?.title || [], c.new)) { notes.push('one line was edited again since, left as is'); continue; }
      ops.push({ pointer: { table: 'block', id: c.id, spaceId: sp }, path: ['properties', 'title'], command: 'set', args: c.old });
    }
    notes.push('restored the original text');
  }
  if (!ops.length) return `Not done: nothing left to undo for Notion edit #${e.id}: ${notes.join('; ')}.`;
  if (ctx.dryRun) return `[dry run] Undid Notion edit #${e.id} on "${e.title}": ${notes.join('; ')}.`;
  await submit(sp, ops, 'undo');
  q('UPDATE notion_edits SET undone_at = ? WHERE id = ?').run(Date.now(), e.id);
  if (e.doc_key) refreshDoc(e.doc_key).catch(() => {});
  collCache.clear();
  return `Undid Notion edit #${e.id} on "${e.title}": ${notes.join('; ')}.`;
}

function doHistory(_args, ctx) {
  const here = ctx.place?.baseId || ctx.channelId || '';
  const rows = q('SELECT * FROM notion_edits WHERE place = ? ORDER BY id DESC LIMIT 10').all(here);
  if (!rows.length) return 'Nothing: no Notion edits from this channel yet.';
  return `Notion edits from here (newest first):\n${rows.map((e) => {
    let what = e.action;
    try { if (e.action === 'update') what = JSON.parse(e.changes).map((c) => `${c.name} ${plain(c.old) || '(blank)'} -> ${plain(c.new) || '(blank)'}`).join('; '); } catch {}
    return `- #${e.id} ${fmtTime(e.at)} by ${e.asker_name}: "${e.title}": ${what}${e.undone_at ? ' (undone)' : ''}`;
  }).join('\n')}`;
}

export async function notion_edit(args, ctx) {
  const blocked = gate(ctx);
  if (blocked) return blocked;
  const action = String(args.action || 'update').toLowerCase();
  try {
    switch (action) {
      case 'update': return await doUpdate(args, ctx);
      case 'create': return await doCreate(args, ctx);
      case 'comment': return await doComment(args, ctx);
      case 'append': return await doAppend(args, ctx);
      case 'replace_text': return await doReplace(args, ctx);
      case 'undo': return await doUndo(args, ctx);
      case 'history': return doHistory(args, ctx);
      default: return `Not done: unknown action "${action}" (update, create, comment, append, replace_text, undo, history).`;
    }
  } catch (e) {
    console.error('[notion]', action, e.message);
    return `Not done: ${e.message}`;
  } finally {
    if (action !== 'history') console.log(`[notion] ${who(ctx)} ${action} ${truncate(JSON.stringify({ row: args.row, doc: args.doc, set: args.set }), 160)}${ctx.dryRun ? ' (dry run)' : ''}`);
  }
}

// Results that report a real change (the claim check counts only these).
export const NOTION_CHANGED = /^(?:\[dry run\] )?(?:Updated|Created|Commented|Added|Replaced|Undid|Nothing to change)\b/;

// For scripts/notion-live-test.js: the same steps against any database, without the Discord scoping.
export const _test = { collectionsIn, rowsOf, records, submit, whoAmI, pageChunk, dashed, hexId };
export { docKey };
