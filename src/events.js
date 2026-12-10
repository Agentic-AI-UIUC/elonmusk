import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q } from './db.js';
import { cfg } from './config.js';
import { fmtTime, jumpLink, truncate } from './util.js';
import { liveGuild, everyoneCanRead } from './place.js';

// Public club events, always in context: the Discord Events tab (upcoming/active) plus the
// #announcements history (past and future events, winners, recaps). Both are public, so this
// block is safe in #general and in MTS.

let evCache = { at: 0, text: '' };
const STATUS = { 1: 'upcoming', 2: 'happening now', 3: 'ended', 4: 'canceled' };

async function scheduledEvents(guild) {
  if (Date.now() - evCache.at < 10 * 60e3) return evCache.text;
  const events = await guild.scheduledEvents.fetch({ withUserCount: true }).catch(() => null);
  const lines = events?.size ? [...events.values()].sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp).map((e) =>
    `- ${e.name} (${STATUS[e.status] ?? 'scheduled'}): ${fmtTime(e.scheduledStartTimestamp, true)}${e.scheduledEndTimestamp ? ` to ${fmtTime(e.scheduledEndTimestamp, true)}` : ''}; ` +
    `where: ${e.entityMetadata?.location || (e.channel ? `#${e.channel.name}` : 'n/a')}; ${e.userCount ?? '?'} interested. ${e.description ? truncate(e.description.replace(/\s+/g, ' '), 300) : ''} <${e.url}>`) : [];
  evCache = { at: Date.now(), text: lines.join('\n') };
  return evCache.text;
}

function announcementChannelIds() {
  return q("SELECT id FROM channels WHERE is_thread = 0 AND lower(name) IN ('announcements', 'events', 'club-events')").all().map((r) => r.id);
}

export async function eventsBlock(guild, { max = 40 } = {}) {
  if (!guild) return '';
  const parts = [];
  try {
    const ev = await scheduledEvents(guild);
    parts.push(`Discord Events tab (live):\n${ev || '- nothing scheduled right now'}`);
  } catch {}
  const ids = announcementChannelIds();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    const rows = q(`SELECT id, channel_id, author_name, created_at, content FROM messages WHERE channel_id IN (${ph})
                    AND length(trim(COALESCE(content, ''))) > 0 ORDER BY created_at DESC LIMIT ?`).all(...ids, max).reverse();
    if (rows.length) {
      // Posts from the last 30 days go in nearly whole (a restructure or recruiting post runs ~2,700 characters); older ones are trimmed.
      const recent = Date.now() - 30 * 86400e3;
      parts.push(`#announcements, last ${rows.length} posts (oldest first; dates are when posted, events may be later):\n` +
        rows.map((r) => `- [${fmtTime(r.created_at, true)}] ${r.author_name}: ${truncate(r.content.replace(/\s+/g, ' '), r.created_at > recent ? 4000 : 420)} <${jumpLink(r.channel_id, r.id)}>`).join('\n'));
    }
  }
  return parts.join('\n\n');
}

// Small "Information" channels (what the club is, roles, project lists) go in whole, in the order INFO_CHANNEL_NAMES
// lists them, so the important ones (roles first) are never the part that gets cut.
export function infoChannelsBlock(maxChars = 16000) {
  const order = (name) => { const i = cfg.infoChannelNames.indexOf(String(name).toLowerCase()); return i < 0 ? 99 : i; };
  // This block goes into every prompt, #general included: only channels that still exist and everyone can read
  // (fall-projects and spring-projects were deleted on Dec 9, but their stored text kept showing up).
  const g = liveGuild();
  const live = (id) => { if (!g) return true; const c = g.channels.cache.get(id); try { return !!c && everyoneCanRead(c); } catch { return false; } };
  const rows = q(`SELECT c.id AS cid, c.name, m.author_name, m.created_at, m.content FROM messages m JOIN channels c ON c.id = m.channel_id
                  WHERE c.is_thread = 0 AND lower(c.name) IN (${cfg.infoChannelNames.map(() => '?').join(',') || "''"})
                  AND length(trim(COALESCE(m.content,''))) > 0 ORDER BY c.name, m.created_at`).all(...cfg.infoChannelNames)
    .filter((r) => live(r.cid))
    .sort((a, b) => order(a.name) - order(b.name) || a.created_at - b.created_at);
  if (!rows.length) return '';
  let out = '';
  let cur = '';
  for (const r of rows) {
    if (r.name !== cur) { cur = r.name; out += `\n## #${cur}\n`; }
    out += `[${fmtTime(r.created_at, true)}] ${r.author_name}: ${r.content}\n`;
  }
  return truncate(out.trim(), maxChars);
}

const KDIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge');
let clubCache = null;
// Maintainer notes for internal places only (knowledge/internal-notes.md, gitignored): club-specific
// pointers that don't belong in a public repo, like which internal doc is the source of truth for tasks.
let notesCache = null;
export function internalNotes() {
  if (notesCache !== null) return notesCache;
  try { notesCache = fs.readFileSync(path.join(KDIR, 'internal-notes.md'), 'utf8').slice(0, 4000).trim(); } catch { notesCache = ''; }
  return notesCache;
}

// knowledge/structure.md: how the club is organized now (board, roles, levels, joining, applications), written from
// the club's public announcement. Public, so it goes in every place.
let structureCache = null;
export function structureKnowledge() {
  if (structureCache !== null) return structureCache;
  try { structureCache = fs.readFileSync(path.join(KDIR, 'structure.md'), 'utf8').slice(0, 9000).trim(); } catch { structureCache = ''; }
  return structureCache;
}

export function clubKnowledge() {
  if (clubCache !== null) return clubCache;
  try { clubCache = fs.readFileSync(path.join(KDIR, 'club.md'), 'utf8').slice(0, 9000); } catch { clubCache = ''; }
  return clubCache;
}
