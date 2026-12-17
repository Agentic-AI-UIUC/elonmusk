import { cfg } from './config.js';
import { q } from './db.js';
import { jumpLink, truncate } from './util.js';
import { mtsAllowedChannelIds } from './briefing.js';
import { audienceLabel } from './place.js';

// Full MTS context: the entire MTS history (channels + public threads) goes into the MTS-mode
// system prompt, so the model has read every message instead of guessing from search snippets.
// Each message gets a short ref (m123). The model cites refs; answer.js swaps them for jump links.
// ~2.5K messages / 130K chars today, ~45K tokens. Claude Opus 4.6 has a 1M window; we cap the archive at
// MAX_CHARS and drop the oldest messages first if it ever grows past that.

const MAX_CHARS = Number(process.env.MTS_ARCHIVE_MAX_CHARS || 600_000);
const PER_MSG = 1_500;

const caches = new Map(); // place signature -> { key, text, refs: Map(ref -> {channelId, id}), count, chars }

const pad = (n) => String(n).padStart(2, '0');
function stamp(ms) {
  const d = new Date(ms);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.tz, year: 'numeric', month: 'short', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.weekday} ${p.month} ${p.day} ${p.year}`, time: `${pad(p.hour === '24' ? 0 : p.hour)}:${p.minute}` };
}

function sourceRows(ids, botId, ownThread) {
  if (!ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  return q(`SELECT m.id, m.channel_id, m.parent_id, m.author_name, m.author_bot, m.created_at, m.content, m.pinned, m.reply_to,
              c.name AS cname, c.is_thread AS is_thread, pc.name AS pname
            FROM messages m
            LEFT JOIN channels c ON c.id = m.channel_id
            LEFT JOIN channels pc ON pc.id = m.parent_id
            WHERE (m.channel_id IN (${ph}) OR m.parent_id IN (${ph}))
              AND ((COALESCE(m.thread_private, 0) = 0 AND COALESCE(c.is_private, 0) = 0) OR m.channel_id = ?)
              AND (m.author_id IS NULL OR m.author_id != ?)
              AND length(trim(COALESCE(m.content, ''))) > 0
            ORDER BY m.created_at`).all(...ids, ...ids, ownThread || '-', botId);
}

// Returns { text, refs, count, chars } for the MTS audience (cached until new MTS messages land).
export function mtsArchive(guild, botId) {
  if (!guild) return null;
  return buildArchive(guild, botId, [...mtsAllowedChannelIds(guild)], null);
}

// The archive for one place: every internal club channel its whole audience can read (exec adds the
// exec channel on top of MTS; a private thread adds itself). Public places get none.
export function archiveFor(guild, botId, place) {
  if (!guild || !place || place.public) return null;
  return buildArchive(guild, botId, [...place.archiveIds], place.ownPrivateThreadId);
}

function buildArchive(guild, botId, ids, ownThread) {
  if (!ids.length) return null;
  ids.sort();
  const ph = ids.map(() => '?').join(',');
  const sig = q(`SELECT count(*) n, max(created_at) a, max(COALESCE(edited_at, 0)) e FROM messages
                 WHERE channel_id IN (${ph}) OR parent_id IN (${ph})`).get(...ids, ...ids);
  const sigKey = `${ids.join(',')}|${ownThread || ''}`;
  const key = `${sig.n}:${sig.a}:${sig.e}`;
  const cached = caches.get(sigKey);
  if (cached?.key === key) return cached;

  let rows = sourceRows(ids, botId, ownThread);
  // Ref numbers follow time order, so they stay stable as new messages are appended.
  rows.forEach((r, i) => { r.ref = `m${i + 1}`; });
  const fmt = (r) => truncate(String(r.content).replace(/\s*\n\s*/g, ' / '), PER_MSG);
  // Trim the oldest messages if the archive outgrows the budget.
  let total = rows.reduce((s, r) => s + Math.min(r.content.length, PER_MSG) + 40, 0);
  let dropped = 0;
  while (total > MAX_CHARS && rows.length) { total -= Math.min(rows[0].content.length, PER_MSG) + 40; rows.shift(); dropped++; }

  // Group by conversation: each channel, and each thread under its parent, oldest first.
  const groups = new Map();
  for (const r of rows) {
    const k = r.channel_id;
    if (!groups.has(k)) {
      const base = guild.channels.cache.get(r.is_thread ? r.parent_id : r.channel_id);
      const aud = base ? audienceLabel(base) : 'MTS';
      const tag = aud === 'MTS' ? '' : ` [${aud.toUpperCase().startsWith('PRIVATE') ? aud.replace(/^private/, 'PRIVATE') : aud}; never repeat outside it]`;
      const label = (r.is_thread ? `${r.channel_id === ownThread ? 'private thread' : 'thread'} "${r.cname}" in #${r.pname}` : `#${r.cname}`) + tag;
      groups.set(k, { label, first: r.created_at, rows: [] });
    }
    groups.get(k).rows.push(r);
  }
  const refs = new Map();
  const out = [];
  for (const g of [...groups.values()].sort((a, b) => a.first - b.first)) {
    out.push(`\n## ${g.label} (${g.rows.length} msgs)`);
    for (const r of g.rows) {
      const s = stamp(r.created_at);
      const tags = `${r.pinned ? ' [pinned]' : ''}${r.author_bot ? ' (bot)' : ''}`;
      out.push(`${r.ref} [${s.day.replace(/^\w+ /, '').replace(/ \d{4}$/, '')} ${s.time}] ${r.author_name}${tags}: ${fmt(r)}`);
      refs.set(r.ref, { channelId: r.channel_id, id: r.id });
    }
  }
  const text = (dropped ? `(Oldest ${dropped} messages omitted for length; search_messages still finds them.)\n` : '') + out.join('\n');
  const built = { key, text, refs, count: rows.length, chars: text.length };
  if (caches.size > 8) caches.delete(caches.keys().next().value);
  caches.set(sigKey, built);
  console.log(`[archive] rebuilt (${ids.length} channels${ownThread ? ' + private thread' : ''}): ${rows.length} messages, ${groups.size} conversations, ${text.length} chars`);
  return built;
}

// Compact source links: Discord renders [1](<url>) as a clickable "1" without an embed.
function maskLinks(urls) {
  if (urls.length === 1) return `[source](<${urls[0]}>)`;
  return urls.map((u, i) => `[${i + 1}](<${u}>)`).join(' ');
}

// Swap [m123] / (m123) / m123 refs for jump links; drop refs that don't exist.
// Also strip Discord jump links that point at messages we have never seen (hallucinated ids).
// Code is never touched: the cleanup below drops empty "()" left by removed refs, which used to turn
// `c.lower()` into `c.lower` in code answers.
export function resolveRefs(text, refs) {
  if (!text) return text;
  return String(text).split(/(```[\s\S]*?```|`[^`\n]+`)/g).map((seg, i) => (i % 2 ? seg : resolvePlain(seg, refs))).join('');
}
function resolvePlain(text, refs) {
  if (!text) return text;
  let out = text;
  if (refs?.size) {
    // [m412], [m412, m415], [m2470-2472] / (m12-m15): link each ref (ranges link their first message).
    const item = 'm\\d{1,6}(?:\\s*[-\u2013]\\s*m?\\d{1,6})?';
    const listRe = new RegExp(`[\\[(]\\s*(${item}(?:\\s*[,;]\\s*${item})*)\\s*[\\])]`, 'g');
    out = out.replace(listRe, (all, list) => {
      const urls = [];
      for (const it of list.split(/\s*[,;]\s*/)) {
        const x = refs.get(it.match(/^m\d+/)[0]);
        if (x) { const u = jumpLink(x.channelId, x.id); if (!urls.includes(u)) urls.push(u); }
      }
      return urls.length ? ` ${maskLinks(urls)}` : '';
    });
    out = out.replace(/(^|[\s:])(m\d{1,6})(?=$|[\s.,;:!?)])/g, (all, pre, ref) => {
      const x = refs.get(ref);
      return x ? `${pre}${maskLinks([jumpLink(x.channelId, x.id)])}` : all;
    });
  }
  // Bare Discord jump links (from tool results) also become compact masked links.
  out = out.replace(/(?<!\])\(\s*((?:<https:\/\/discord\.com\/channels\/[\d/]+>\s*)+)\)/g, (all, inner) => ` ${maskLinks(inner.match(/https:\/\/discord\.com\/channels\/[\d/]+/g))}`);
  out = out.replace(/(\[[^\]\n]{1,40}\]\()?<?https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)>?(\))?/g, (all, open, g, c, m, close) => {
    if (g !== cfg.guildId) return all;
    const known = q('SELECT 1 FROM messages WHERE id = ?').get(m);
    return known ? all : '';
  });
  return out.replace(/\(\s*\)/g, '').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ');
}
