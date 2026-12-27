import crypto from 'node:crypto';
import { cfg } from './config.js';
import { db, q } from './db.js';
import { truncate, fmtTime } from './util.js';
import { complete } from './llm-client.js';
import { liveGuild, everyoneCanRead, mtsCanRead } from './place.js';

// Internal docs: every Notion page, Google Doc/Slides/Sheet/Form, Drive folder and Wispr Flow note
// linked anywhere in the server is fetched, cached and summarized. Scope follows where the link was
// posted: seen_in lists every channel the link was posted in (base channel ids; private threads as
// "t:<id>"), and a doc is usable in a place only if one of those channels is readable by that place's
// whole audience (see place.js). So exec meeting notes stay in exec, MTS docs never reach #general.

db.exec(`CREATE TABLE IF NOT EXISTS docs (
  key TEXT PRIMARY KEY, url TEXT, kind TEXT, title TEXT, text TEXT, summary TEXT, hash TEXT,
  scope TEXT, posted_by TEXT, channel_name TEXT, channel_id TEXT, msg_id TEXT,
  first_seen INTEGER, fetched_at INTEGER, ok INTEGER DEFAULT 0, error TEXT
)`);
if (!db.prepare('PRAGMA table_info(docs)').all().some((c) => c.name === 'seen_in')) db.exec('ALTER TABLE docs ADD COLUMN seen_in TEXT');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const DOC_RE = /https?:\/\/(?:[a-z0-9-]+\.)?(?:notion\.site|notion\.so|notion\.com|docs\.google\.com|drive\.google\.com|wisprflow\.ai)\/[^\s<>()"'`\]]+/gi;
const MAX_TEXT = 60_000;

const get = async (url, opts = {}) => {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(opts.timeout || 20000), ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  return res;
};
const meta = (html, prop) => html.match(new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]*)"`, 'i'))?.[1]
  ?.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"') || '';
const hexId = (s) => { const m = String(s).replace(/-/g, '').match(/([0-9a-f]{32})(?![0-9a-f])/i); return m ? m[1].toLowerCase() : null; };
const dashed = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

// Canonical identity of a doc link (so ?usp=sharing / #heading variants dedupe).
export function docKey(url) {
  let u;
  try { u = new URL(String(url).replace(/[)>.,;]+$/, '')); } catch { return null; }
  const h = u.hostname.toLowerCase();
  if (h === 'docs.google.com') {
    const m = u.pathname.match(/\/(document|presentation|spreadsheets|forms)\/(?:u\/\d+\/)?d\/(e\/)?([\w-]{20,})/);
    if (!m) return null;
    const gid = m[1] === 'spreadsheets' ? (u.hash.match(/gid=(\d+)/)?.[1] || u.searchParams.get('gid') || '') : '';
    return { key: `g:${m[1]}:${m[3]}${gid ? `:${gid}` : ''}`, kind: { document: 'Google Doc', presentation: 'Google Slides', spreadsheets: 'Google Sheet', forms: 'Google Form' }[m[1]], type: m[1], id: m[3], pub: !!m[2], gid };
  }
  if (h === 'drive.google.com') {
    const f = u.pathname.match(/\/folders\/([\w-]{10,})/);
    if (f) return { key: `gdrive:folder:${f[1]}`, kind: 'Drive folder', type: 'folder', id: f[1] };
    const d = u.pathname.match(/\/file\/d\/([\w-]{10,})/) || [null, u.searchParams.get('id')];
    if (d[1]) return { key: `gdrive:file:${d[1]}`, kind: 'Drive file', type: 'file', id: d[1] };
    return null;
  }
  if (/(^|\.)notion\.(site|so|com)$/.test(h)) {
    if (h === 'developers.notion.com') return null;
    const id = hexId(u.pathname) || hexId(u.searchParams.get('p') || '');
    if (!id) return { key: `notion:site:${h}`, kind: 'Notion site', type: 'notion-root', host: h };
    return { key: `notion:${id}`, kind: 'Notion page', type: 'notion', id, host: h };
  }
  if (/wisprflow\.ai$/.test(h)) {
    const m = u.pathname.match(/\/shared\/([\w-]{10,})/);
    if (m) return { key: `wispr:${m[1]}`, kind: 'Wispr Flow note', type: 'wispr', id: m[1] };
    return null;
  }
  return null;
}

export function isDocUrl(url) { return !!docKey(url); }

// ---------- fetchers ----------

async function googleTitle(path) {
  try {
    const r = await get(`https://docs.google.com/${path}`);
    if (!r.ok) return '';
    const html = await r.text();
    return (meta(html, 'og:title') || html.match(/<title>([^<]*)<\/title>/i)?.[1] || '').replace(/ - Google (Docs|Slides|Sheets|Forms)$/, '').trim();
  } catch { return ''; }
}

async function fetchGoogle(k) {
  if (k.type === 'forms') {
    const r = await get(`https://docs.google.com/forms/d/${k.pub ? 'e/' : ''}${k.id}/viewform`);
    if (!r.ok) return { error: `HTTP ${r.status} (form is private or gone)` };
    const html = await r.text();
    let title = meta(html, 'og:title'); let desc = meta(html, 'og:description'); let qs = [];
    try {
      const raw = html.match(/FB_PUBLIC_LOAD_DATA_ = ([\s\S]*?);<\/script>/)?.[1];
      if (raw) {
        const data = JSON.parse(raw);
        desc = data[1]?.[0] || desc; title = data[1]?.[8] || data[3] || title;
        qs = (data[1]?.[1] || []).map((it) => [it[1], it[2]].filter(Boolean).join(': ')).filter(Boolean);
      }
    } catch {}
    return { title, text: [desc, qs.length ? `Questions:\n${qs.map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n') };
  }
  const exp = {
    document: `document/d/${k.id}/export?format=txt`,
    presentation: `presentation/d/${k.id}/export/txt`,
    spreadsheets: `spreadsheets/d/${k.id}/export?format=csv${k.gid ? `&gid=${k.gid}` : ''}`,
  }[k.type];
  const r = await get(`https://docs.google.com/${exp}`);
  const type = r.headers.get('content-type') || '';
  if (!r.ok || /text\/html/.test(type)) return { error: r.ok ? 'not shared publicly (sign-in wall)' : `HTTP ${r.status} (private or deleted)` };
  const text = (await r.text()).replace(/^\uFEFF/, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  const title = await googleTitle(`${k.type}/d/${k.id}/edit`) || text.split('\n').find((l) => l.trim())?.slice(0, 90) || k.kind;
  return { title, text };
}

async function fetchDrive(k) {
  if (k.type === 'folder') {
    const r = await get(`https://drive.google.com/embeddedfolderview?id=${k.id}`);
    if (!r.ok) return { error: `HTTP ${r.status} (private folder)` };
    const html = await r.text();
    const title = html.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim() || 'Drive folder';
    const all = [...html.matchAll(/<a href="([^"]+)"[^>]*>[\s\S]*?<div class="flip-entry-title">([^<]+)<\/div>/g)].map((m) => ({ name: m[2].trim(), url: m[1].replace(/&amp;/g, '&') }));
    const media = all.filter((f) => /\.(jpe?g|png|heic|gif|webp|mov|mp4)$/i.test(f.name));
    const files = all.filter((f) => !media.includes(f));
    const text = [
      files.length ? `Files in this folder:\n${files.map((f) => `- ${f.name}: ${f.url}`).join('\n')}` : '',
      media.length ? `${media.length} photos/videos (event media).` : '',
    ].filter(Boolean).join('\n');
    return { title, text: text || 'Empty folder, or its contents are not public.' };
  }
  const r = await get(`https://drive.google.com/file/d/${k.id}/view`);
  if (!r.ok) return { error: `HTTP ${r.status} (private file)` };
  const html = await r.text();
  const title = (meta(html, 'og:title') || html.match(/<title>([^<]*)<\/title>/i)?.[1] || 'Drive file').replace(/ - Google Drive$/, '');
  return { title, text: `${title} (a file on Google Drive; ${/\.pdf$/i.test(title) ? 'PDF' : 'binary file'}, contents not extracted). Link: https://drive.google.com/file/d/${k.id}/view` };
}

async function fetchWispr(k) {
  const base = `https://api.wisprflow.ai/api/v1/meetings/shared/${k.id}`;
  const r = await get(base, { headers: { Origin: 'https://notes.wisprflow.ai' } });
  if (!r.ok) return { error: `HTTP ${r.status}` };
  const j = await r.json();
  let transcript = '';
  try {
    const t = await (await get(`${base}/transcript`, { headers: { Origin: 'https://notes.wisprflow.ai' } })).json();
    if (Array.isArray(t?.transcript)) transcript = t.transcript.map((s) => `${s.speaker || s.speaker_name || ''}: ${s.text || ''}`).join('\n');
    else if (typeof t?.transcript === 'string') transcript = t.transcript;
  } catch {}
  const owner = [j.owner?.profile?.first_name, j.owner?.profile?.last_name].filter(Boolean).join(' ');
  const expired = /deleted the note|older than 30 days/i.test(j.summary || '');
  const title = j.title || (j.summary || '').split('\n')[0].slice(0, 90) || 'Wispr Flow note';
  const text = [
    `Meeting note recorded ${String(j.created_at || '').slice(0, 10)}${owner ? ` by ${owner}` : ''}.`,
    expired ? 'The note content has expired on Wispr (older than 30 days on the sharer\'s plan); only the title is left.' : '',
    !expired && j.summary ? `Summary:\n${j.summary}` : '',
    j.notes ? `Notes:\n${typeof j.notes === 'string' ? j.notes : JSON.stringify(j.notes)}` : '',
    transcript ? `Transcript:\n${transcript}` : '',
  ].filter(Boolean).join('\n\n');
  return { title, text };
}

// Notion public pages through Notion's own page API (works for anything shared to the web).
async function notionApi(path, body) {
  const r = await get(`https://www.notion.so/api/v3/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
const val = (rec) => rec?.value?.value || rec?.value || null;
function richText(arr, rm) {
  if (!Array.isArray(arr)) return '';
  return arr.map(([t, ann]) => {
    if (t === '‣' && Array.isArray(ann)) {
      const a = ann[0] || [];
      if (a[0] === 'u') { const u = val(rm.notion_user?.[a[1]]); return u ? `@${u.name || [u.given_name, u.family_name].filter(Boolean).join(' ')}` : '@someone'; }
      if (a[0] === 'p') { const p = val(rm.block?.[a[1]]); return p ? richText(p.properties?.title, rm) : '[page]'; }
      if (a[0] === 'd') { const d = a[1] || {}; return [d.start_date, d.end_date].filter(Boolean).join(' to '); }
      return '';
    }
    const link = Array.isArray(ann) ? ann.find((x) => x[0] === 'a')?.[1] : null;
    return link && !String(t).includes(link) ? `${t} (${link})` : t;
  }).join('');
}

async function notionCollection(block, rm, spaceId) {
  const collId = block.collection_id || block.format?.collection_pointer?.id;
  const viewId = (block.view_ids || [])[0];
  if (!collId) return '';
  const coll = val(rm.collection?.[collId]);
  let name = coll ? richText(coll.name, rm) : 'Database';
  try {
    const j = await notionApi('queryCollection?src=initial_load', {
      source: { type: 'collection', id: collId, spaceId }, collectionView: { id: viewId, spaceId },
      loader: { type: 'reducer', reducers: { collection_group_results: { type: 'results', limit: 150 } }, searchQuery: '', userTimeZone: cfg.tz },
    });
    const rm2 = j.recordMap || {};
    const c2 = val(rm2.collection?.[collId]) || coll;
    if (c2) name = richText(c2.name, rm2) || name;
    const schema = c2?.schema || {};
    const ids = j.result?.reducerResults?.collection_group_results?.blockIds || [];
    const rows = ids.map((id) => val(rm2.block?.[id])).filter(Boolean).map((row) => {
      const props = row.properties || {};
      const title = richText(props.title, rm2) || '(untitled)';
      const rest = Object.entries(schema).filter(([pid, s]) => pid !== 'title' && props[pid] && s.type !== 'created_by' && s.type !== 'last_edited_by')
        .map(([pid, s]) => `${s.name}: ${truncate(richText(props[pid], { ...rm, ...rm2, notion_user: { ...(rm.notion_user || {}), ...(rm2.notion_user || {}) } }), 120)}`).filter((x) => !/:\s*$/.test(x));
      return `- ${title}${rest.length ? ` | ${rest.join(' | ')}` : ''}`;
    });
    return `Database "${name}" (${rows.length} rows):\n${rows.join('\n')}`;
  } catch (e) {
    return `Database "${name}" (rows not readable: ${e.message})`;
  }
}

async function fetchNotion(k) {
  if (k.type === 'notion-root') {
    // A bare workspace site: read its homepage title only.
    const r = await get(`https://${k.host}/`);
    const html = r.ok ? await r.text() : '';
    return r.ok ? { title: meta(html, 'og:title') || k.host, text: `Public Notion site ${k.host}. ${meta(html, 'og:description')}`.trim() } : { error: `HTTP ${r.status}` };
  }
  const pageId = dashed(k.id);
  const rm = { block: {}, collection: {}, notion_user: {} };
  let cursor = { stack: [] };
  for (let chunk = 0; chunk < 6; chunk++) {
    const j = await notionApi('loadPageChunk', { pageId, limit: 100, cursor, chunkNumber: chunk, verticalColumns: false });
    for (const t of ['block', 'collection', 'notion_user', 'collection_view']) Object.assign(rm[t] ||= {}, j.recordMap?.[t] || {});
    if (!j.cursor?.stack?.length) break;
    cursor = j.cursor;
  }
  const root = val(rm.block[pageId]);
  if (!root) return { error: 'page is private (not shared to the web)' };
  const spaceId = rm.block[pageId]?.spaceId || root.space_id;
  const lines = [];
  const seen = new Set();
  const walk = async (id, depth) => {
    if (seen.has(id) || lines.length > 1500) return;
    seen.add(id);
    const b = val(rm.block[id]);
    if (!b || b.alive === false) return;
    const ind = '  '.repeat(Math.max(0, depth));
    const t = richText(b.properties?.title, rm);
    const isRoot = id === pageId;
    switch (b.type) {
      case 'page': if (!isRoot) { lines.push(`${ind}[subpage] ${t}`); return; } break;
      case 'header': lines.push(`\n# ${t}`); break;
      case 'sub_header': lines.push(`\n## ${t}`); break;
      case 'sub_sub_header': lines.push(`\n### ${t}`); break;
      case 'bulleted_list': lines.push(`${ind}- ${t}`); break;
      case 'numbered_list': lines.push(`${ind}1. ${t}`); break;
      case 'to_do': lines.push(`${ind}[${b.properties?.checked?.[0]?.[0] === 'Yes' ? 'x' : ' '}] ${t}`); break;
      case 'toggle': case 'quote': lines.push(`${ind}> ${t}`); break;
      case 'callout': lines.push(`${ind}${b.format?.page_icon || '>'} ${t}`); break;
      case 'code': lines.push(`${ind}\`\`\`\n${t}\n\`\`\``); break;
      case 'divider': lines.push('---'); break;
      case 'bookmark': case 'embed': case 'video': case 'file': case 'pdf':
        lines.push(`${ind}[${b.type}] ${t || ''} ${b.properties?.link?.[0]?.[0] || b.properties?.source?.[0]?.[0] || ''}`.trim()); break;
      case 'image': return;
      case 'collection_view': case 'collection_view_page':
        lines.push(await notionCollection(b, rm, spaceId)); if (!isRoot) return; break;
      case 'table': case 'table_row': {
        if (b.type === 'table_row') { const cells = Object.values(b.properties || {}).map((c) => richText(c, rm)); lines.push(`${ind}| ${cells.join(' | ')} |`); }
        break;
      }
      default: if (t) lines.push(`${ind}${t}`);
    }
    const kids = b.content || [];
    const childDepth = ['bulleted_list', 'numbered_list', 'to_do', 'toggle'].includes(b.type) ? depth + 1 : depth;
    for (const c of kids) await walk(c, childDepth);
  };
  await walk(pageId, 0);
  const title = richText(root.properties?.title, rm) || 'Notion page';
  return { title, text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
}

export async function fetchDoc(url) {
  const k = docKey(url);
  if (!k) return { error: 'not a supported doc link' };
  try {
    let r;
    if (k.key.startsWith('g:')) r = await fetchGoogle(k);
    else if (k.key.startsWith('gdrive:')) r = await fetchDrive(k);
    else if (k.key.startsWith('notion')) r = await fetchNotion(k);
    else if (k.key.startsWith('wispr:')) r = await fetchWispr(k);
    return { ...k, ...r, text: r?.text ? r.text.slice(0, MAX_TEXT) : r?.text };
  } catch (e) {
    return { ...k, error: e.message };
  }
}

// ---------- discovery + cache ----------

// Where a message lives, as a seen_in entry: its base channel, or "t:<id>" for a private thread.
function seenKey(channelId, parentId, threadPrivate) {
  if (parentId) return threadPrivate ? `t:${channelId}` : parentId;
  return channelId;
}

// Coarse label kept for logs and old callers: public / mts / private, from live permissions when possible.
function channelScope(key) {
  if (String(key).startsWith('t:')) return 'private';
  const g = liveGuild();
  const c = g?.channels?.cache?.get(key);
  if (c) return everyoneCanRead(c) ? 'public' : mtsCanRead(c) ? 'mts' : 'private';
  const row = q('SELECT id, parent_id, is_private FROM channels WHERE id = ?').get(key);
  if (!row) return 'private';
  if (row.is_private) return 'private';
  return 'private'; // no live permission evidence
}

// Every doc link in the server, with where it was first posted and its scope.
export function discoverDocLinks() {
  const rows = q(`SELECT id, channel_id, parent_id, thread_private, channel_name, author_name, created_at, content FROM messages
                  WHERE content LIKE '%notion.%' OR content LIKE '%docs.google.%' OR content LIKE '%drive.google.%' OR content LIKE '%wisprflow.ai%'
                  ORDER BY created_at`).all();
  const found = new Map();
  const rank = { public: 2, mts: 1, private: 0 };
  for (const r of rows) {
    for (const url of (r.content || '').match(DOC_RE) || []) {
      const k = docKey(url);
      if (!k) continue;
      const where = seenKey(r.channel_id, r.parent_id, r.thread_private);
      const scope = channelScope(where);
      const prev = found.get(k.key);
      if (!prev) found.set(k.key, { ...k, url: url.replace(/[)>.,;]+$/, ''), scope, seen: new Set([where]), posted_by: r.author_name, channel_name: r.channel_name, channel_id: r.channel_id, msg_id: r.id, first_seen: r.created_at });
      else {
        prev.seen.add(where);
        if (rank[scope] > rank[prev.scope]) prev.scope = scope;
      }
    }
  }
  return [...found.values()];
}

async function summarize(title, kind, text) {
  if (!text || text.length < 400) return text || '';
  try {
    const r = await complete({
      system: 'You summarize internal documents for a student AI club (Agentic AI @ UIUC) so a teammate can answer questions about them later. Plain text, no preamble.',
      user: `${kind}: "${title}"\n\nWrite 2-4 dense sentences (max 600 characters): what this document is, the key facts (names, dates, numbers, decisions, owners, tools), and what it is useful for. Only facts stated in the document.\n\n---\n${text.slice(0, 40_000)}`,
      maxTokens: 900,
    });
    return truncate(r.text.replace(/\s+/g, ' ').trim(), 700);
  } catch (e) {
    console.warn('[docs] summary failed', e.message);
    return truncate(text.replace(/\s+/g, ' '), 400);
  }
}

let syncing = false;
export async function syncDocs({ force = false, log = console.log } = {}) {
  if (syncing) return { skipped: true };
  syncing = true;
  const stats = { found: 0, fetched: 0, failed: 0, summarized: 0 };
  try {
    const links = discoverDocLinks().filter((d) => d.type !== 'notion-root');
    stats.found = links.length;
    const now = Date.now();
    for (const d of links) {
      const row = q('SELECT * FROM docs WHERE key = ?').get(d.key);
      q(`INSERT INTO docs (key, url, kind, scope, seen_in, posted_by, channel_name, channel_id, msg_id, first_seen) VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET scope = excluded.scope, seen_in = excluded.seen_in`).run(d.key, d.url, d.kind, d.scope, JSON.stringify([...d.seen]), d.posted_by, d.channel_name, d.channel_id, d.msg_id, d.first_seen);
      const stale = !row || force || !row.fetched_at || now - row.fetched_at > (row.ok ? 12 : 48) * 3600_000;
      if (!stale) continue;
      const r = await fetchDoc(d.url);
      if (r.error || !r.text) {
        stats.failed++;
        q('UPDATE docs SET fetched_at = ?, ok = 0, error = ?, title = COALESCE(title, ?) WHERE key = ?').run(now, r.error || 'empty', r.title || null, d.key);
        continue;
      }
      stats.fetched++;
      const hash = crypto.createHash('sha1').update(r.text).digest('hex');
      let summary = row?.summary;
      if (!row || row.hash !== hash || !summary) { summary = await summarize(r.title, d.kind, r.text); stats.summarized++; }
      q('UPDATE docs SET title = ?, text = ?, summary = ?, hash = ?, fetched_at = ?, ok = 1, error = NULL WHERE key = ?').run(r.title, r.text, summary, hash, now, d.key);
    }
    log(`[docs] ${stats.found} doc links, fetched ${stats.fetched}, failed ${stats.failed}, summarized ${stats.summarized}`);
  } catch (e) {
    console.error('[docs] sync', e.stack || e.message);
  } finally { syncing = false; }
  return stats;
}

// One doc, now (after the bot edits it, so the DOCS block and read_doc don't show the old state for hours).
export async function refreshDoc(key) {
  const row = q('SELECT url FROM docs WHERE key = ?').get(key);
  if (!row?.url) return false;
  const r = await fetchDoc(row.url);
  if (r.error || !r.text) return false;
  const hash = crypto.createHash('sha1').update(r.text).digest('hex');
  q('UPDATE docs SET title = ?, text = ?, hash = ?, fetched_at = ?, ok = 1, error = NULL WHERE key = ?').run(r.title, r.text, hash, Date.now(), key);
  return true;
}

// Cheap pass at startup: refresh where each known doc was posted, so scoping is right before the first full sync.
export function refreshDocPlaces() {
  try {
    for (const d of discoverDocLinks()) q('UPDATE docs SET scope = ?, seen_in = ? WHERE key = ?').run(d.scope, JSON.stringify([...d.seen]), d.key);
  } catch (e) { console.error('[docs] refresh places', e.message); }
}

export function startDocs() {
  refreshDocPlaces();
  setTimeout(() => syncDocs().catch(() => {}), 90_000).unref?.();
  setInterval(() => syncDocs().catch(() => {}), 3 * 3600_000).unref?.();
}

// Docs usable in a place (place object from place.js) or, for old callers, a mode string.
export function docsFor(placeOrMode) {
  const rows = q('SELECT * FROM docs ORDER BY first_seen DESC').all();
  const place = typeof placeOrMode === 'object' && placeOrMode ? placeOrMode : null;
  const g = liveGuild();
  const okKey = (k) => {
    if (k.startsWith('t:')) return !!place && place.ownPrivateThreadId === k.slice(2);
    if (place) return place.allowed.has(k);
    const c = g?.channels?.cache?.get(k);
    if (!c) return false;
    return placeOrMode === 'mts' ? (everyoneCanRead(c) || mtsCanRead(c)) : everyoneCanRead(c);
  };
  return rows.filter((d) => {
    let seen = [];
    try { seen = JSON.parse(d.seen_in || '[]'); } catch {}
    // Reposting a protected link cannot downgrade the document's original audience.
    if (seen.some((k) => cfg.execChannelIds.has(k)) && !place?.exec) return false;
    if (seen.some((k) => cfg.fdeChannelIds.has(k)) && !place?.team) return false;
    if (!seen.length) return placeOrMode === 'public' || place?.public ? d.scope === 'public' : (d.scope === 'public' || d.scope === 'mts') && (!place || place.includesMts);
    return seen.some(okKey);
  });
}

// Prompt block: every readable doc with its summary; short internal docs in full.
export function docsBlock(mode, { fullBudget = 24_000 } = {}) {
  const rows = docsFor(mode);
  const g = liveGuild();
  const privateTag = (d) => {
    let seen = [];
    try { seen = JSON.parse(d.seen_in || '[]'); } catch {}
    const pub = seen.some((k) => { const c = g?.channels?.cache?.get(k); return c && (everyoneCanRead(c) || mtsCanRead(c)); });
    return seen.length && !pub ? ' [PRIVATE to this channel\'s audience; never repeat outside it]' : '';
  };
  if (!rows.length) return '';
  let budget = fullBudget;
  const out = [];
  for (const d of rows) {
    const where = `${d.kind}, posted by ${d.posted_by} in #${d.channel_name} ${fmtTime(d.first_seen, true)}${privateTag(d)}`;
    if (!d.ok) { out.push(`- "${d.title || d.kind}" (${where}): not readable (${d.error || 'unknown'}). ${d.url}`); continue; }
    const full = d.text && d.text.length <= 3500 && budget - d.text.length > 0 && d.kind !== 'Google Form';
    if (full) budget -= d.text.length;
    out.push(`- "${d.title}" (${where}) ${d.url}\n  ${full ? `Full text:\n${d.text.split('\n').map((l) => `    ${l}`).join('\n')}` : `Summary: ${d.summary || truncate(d.text, 300)}`}`);
  }
  return out.join('\n');
}

export function findDoc(ref, mode) {
  const s = String(ref || '').trim();
  if (!s) return null;
  const k = docKey(s);
  const rows = docsFor(mode);
  if (k) return rows.find((d) => d.key === k.key) || { ...k, url: s, uncached: true };
  const low = s.toLowerCase();
  return rows.find((d) => (d.title || '').toLowerCase() === low) || rows.find((d) => (d.title || '').toLowerCase().includes(low)) || null;
}

export function searchDocs(query, mode, limit = 8) {
  const terms = String(query || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2);
  if (!terms.length) return [];
  const hits = [];
  for (const d of docsFor(mode).filter((x) => x.ok && x.text)) {
    const paras = d.text.split(/\n\s*\n|\n(?=[#\-\d])/).map((p) => p.trim()).filter(Boolean);
    for (const p of paras) {
      const low = p.toLowerCase();
      const score = terms.reduce((s, t) => s + (low.includes(t) ? 1 : 0), 0) + ((d.title || '').toLowerCase().split(/\W+/).some((w) => terms.includes(w)) ? 0.5 : 0);
      if (score >= Math.min(2, terms.length)) hits.push({ score, doc: d, text: p });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
