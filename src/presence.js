import { ActivityType, Events, GuildScheduledEventEntityType, GuildScheduledEventStatus } from 'discord.js';
import { cfg } from './config.js';
import { db, q, getSetting, setSetting } from './db.js';
import { complete } from './llm-client.js';
import { localParts, localMidnight, truncate } from './util.js';
import { everyoneCanRead } from './place.js';

// The bot's Discord status ("note"):
//   - normally: Elon's most recent post of his own on X (no reposts, no replies, no topic filter) with at least 9
//     characters not counting spaces
//   - from 24 h before a public club event until it starts: a fun line about that event; posts resume at start time
// Posts come from Polymarket's XTracker (public, keyless, imports within ~5 min); each candidate is checked against
// X's embed endpoint for the real author (a repost resolves to the original author) and whether it's a reply.

db.exec(`CREATE TABLE IF NOT EXISTS x_posts (
  id TEXT PRIMARY KEY, created_at INTEGER, text TEXT, words INTEGER, author TEXT, verdict TEXT, why TEXT, checked_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS announced_events (
  id TEXT PRIMARY KEY, message_id TEXT, name TEXT, start_at INTEGER, time_known INTEGER, location TEXT, status TEXT, created_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS announce_parsed (message_id TEXT PRIMARY KEY, hash TEXT, parsed_at INTEGER, result TEXT)`);
// v2: the first parser ran with a token budget too small for Grok and recorded empty results; read them again.
if (getSetting('announce_parse_v') !== '2') { db.exec('DELETE FROM announce_parsed; DELETE FROM announced_events;'); setSetting('announce_parse_v', '2'); }
try { db.exec('ALTER TABLE x_posts ADD COLUMN reply_to TEXT'); } catch {}
// Rule versions only ever move forward. (The first version compared with !==, so every start re-ran the v3 wipe:
// each restart and each dry-run process deleted the stored posts and the status fell back to an older one.)
//   v3: 9+ characters without spaces, no topic filter. Re-judge everything.
//   v4: only his own posts; reposts and every reply (even to himself) are out.
function migrateXPosts() {
  const v = Number(getSetting('x_rule_v')) || 0;
  if (v >= 4) return;
  if (v < 3) db.exec('DELETE FROM x_posts');
  db.exec("UPDATE x_posts SET verdict = 'skip', why = 'repost of @' || author WHERE verdict = 'keep' AND author IS NOT NULL AND author <> 'elonmusk'");
  db.exec("UPDATE x_posts SET verdict = 'skip', why = 'reply to @' || reply_to WHERE verdict = 'keep' AND reply_to IS NOT NULL");
  setSetting('x_rule_v', '4');
}
migrateXPosts();

const HANDLE = 'elonmusk';
const XTRACKER = `https://xtracker.polymarket.com/api/users/${HANDLE}/posts?platform=X`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const POLL_MS = 2 * 60_000;
const TICK_MS = 60_000;
const EVENT_LEAD_MS = 24 * 3600_000;
const MAX_STATUS = 128; // Discord's custom status limit
const DEFAULT_STATUS = '@ me in #general';
export const MIN_CHARS = 9; // shortest post that can become the status, counted on the text as shown, spaces not counted

// ---------- text helpers ----------

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
export function cleanPost(raw) {
  return String(raw || '')
    .replace(/&(amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m])
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^(?:\s*@\w{1,15})+\s*/, '') // leading reply handles
    .replace(/\s+/g, ' ')
    .trim();
}
export const wordCount = (s) => (String(s).match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
// Characters as a person counts them (an emoji or accented letter is one), leaving out spaces.
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
export const charCount = (s) => [...graphemes.segment(String(s).replace(/\s+/g, ''))].length;
export const longEnough = (s) => charCount(s) >= MIN_CHARS;

// ---------- X posts ----------

async function fetchRecentPosts() {
  const start = new Date(Date.now() - 3 * 86400e3).toISOString();
  const r = await fetch(`${XTRACKER}&startDate=${encodeURIComponent(start)}`, { headers: { 'user-agent': 'elon-musk-bot (discord status)', accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`xtracker HTTP ${r.status}`);
  const j = await r.json();
  const arr = Array.isArray(j?.data) ? j.data : Array.isArray(j?.data?.posts) ? j.data.posts : [];
  return arr.map((p) => ({ id: String(p.platformId || ''), created: Date.parse(p.createdAt), raw: String(p.content || '') })).filter((p) => /^\d{10,}$/.test(p.id) && p.created);
}

// X's public embed lookup: who actually wrote this post id (a repost resolves to the original author).
async function lookupPost(id) {
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  const r = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}&lang=en`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return { missing: true };
  if (!r.ok) throw new Error(`tweet-result HTTP ${r.status}`);
  const j = await r.json();
  if (j?.__typename === 'TweetTombstone') return { missing: true };
  return { author: String(j?.user?.screen_name || '').toLowerCase(), text: j?.note_tweet?.text || j?.text || '', replyTo: j?.in_reply_to_screen_name || null };
}

let lastPoll = 0, pollErrors = 0;
async function pollPosts() {
  const posts = await fetchRecentPosts();
  const fresh = posts.filter((p) => !q("SELECT 1 FROM x_posts WHERE id = ? AND verdict IN ('keep', 'skip')").get(p.id));
  for (const p of fresh.sort((a, b) => b.created - a.created).slice(0, 25)) {
    const rt = p.raw.match(/^RT @(\w{1,15}):\s*/i);
    const text = cleanPost(rt ? p.raw.slice(rt[0].length) : p.raw);
    const save = (verdict, why, author = rt ? rt[1].toLowerCase() : null, t = text, replyTo = null) => q(`INSERT INTO x_posts (id, created_at, text, words, author, verdict, why, checked_at, reply_to) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET text = excluded.text, words = excluded.words, author = COALESCE(excluded.author, x_posts.author), verdict = excluded.verdict, why = excluded.why, checked_at = excluded.checked_at, reply_to = excluded.reply_to`)
      .run(p.id, p.created, t, wordCount(t), author, verdict, why, Date.now(), replyTo);
    if (rt) { save('skip', 'repost'); continue; }
    if (!longEnough(text)) { save('skip', `${charCount(text)} chars without spaces`); continue; }
    let info;
    try { info = await lookupPost(p.id); } catch (e) { save('pending', `lookup failed: ${e.message}`); continue; }
    if (info.missing) { save('skip', 'deleted or unavailable'); continue; }
    const author = info.author || HANDLE;
    const replyTo = info.replyTo ? String(info.replyTo).toLowerCase() : null;
    // Only his own posts: a repost resolves to someone else, and any reply (even in his own thread) is out.
    if (author !== HANDLE) { save('skip', `repost of @${author}`, author); continue; }
    if (replyTo) { save('skip', `reply to @${replyTo}`, author, text, replyTo); continue; }
    const t2 = cleanPost(info.text) || text;
    if (!longEnough(t2)) { save('skip', `${charCount(t2)} chars without spaces`, author, t2); continue; }
    save('keep', 'own post', author, t2);
    await new Promise((r) => setTimeout(r, 300)); // go easy on X's embed endpoint
  }
}

// Newest kept post that's long enough.
export function latestPost() {
  return q("SELECT id, created_at, text, author FROM x_posts WHERE verdict = 'keep' AND (author IS NULL OR author = ?) AND reply_to IS NULL ORDER BY created_at DESC LIMIT 50").all(HANDLE).find((p) => longEnough(p.text)) || null;
}

function statusFromPost(p) {
  if (!p) return null;
  const t = p.text.replace(/\s+/g, ' ').trim();
  if (t.length <= MAX_STATUS) return t;
  const cut = t.slice(0, MAX_STATUS - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 60)).replace(/[\s,;:.-]+$/, '')}…`;
}

// ---------- public events ----------

const ANNOUNCE_NAMES = new Set(['announcements', 'events', 'club-events']);
const isAnnounceChannel = (c) => !!c && !c.isThread?.() && ANNOUNCE_NAMES.has(String(c.name).toLowerCase()) && everyoneCanRead(c);

let evCache = { at: 0, list: [] };
async function discordEvents(guild) {
  if (Date.now() - evCache.at < 5 * 60_000) return evCache.list;
  const evs = await guild.scheduledEvents.fetch().catch(() => null);
  const list = [];
  for (const e of evs?.values() || []) {
    if (![GuildScheduledEventStatus.Scheduled, GuildScheduledEventStatus.Active].includes(e.status)) continue;
    const ch = e.channelId ? guild.channels.cache.get(e.channelId) : null;
    const isPublic = e.entityType === GuildScheduledEventEntityType.External || (ch && everyoneCanRead(ch));
    if (!isPublic) continue;
    list.push({ id: `d:${e.id}`, name: e.name, start: e.scheduledStartTimestamp, timeKnown: true, location: e.entityMetadata?.location || (ch ? `#${ch.name}` : ''), description: e.description || '', active: e.status === GuildScheduledEventStatus.Active });
  }
  evCache = { at: Date.now(), list };
  return list;
}

// One entry per real event: several announcements often mention the same one ("registration closed", "tomorrow!").
// Prefer the one with an exact time, then the most recent announcement.
function announcedEvents() {
  const rows = q("SELECT * FROM announced_events WHERE status = 'scheduled' AND start_at > ? ORDER BY time_known DESC, message_id DESC").all(Date.now() - 6 * 3600_000)
    .map((r) => ({ id: `a:${r.id}`, name: r.name, start: r.start_at, timeKnown: !!r.time_known, location: r.location || '', description: '' }));
  const out = [];
  for (const r of rows) {
    const twin = out.find((o) => sameEvent(o, r));
    if (!twin) out.push(r);
    else if (!twin.location && r.location) twin.location = r.location;
  }
  return out.sort((a, b) => a.start - b.start);
}

const NAME_STOP = new Set(['night', 'with', 'club', 'event', 'agentic', 'uiuc', 'session', 'meeting', 'general', 'the']);
const nameWords = (n) => new Set(String(n || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3 && !NAME_STOP.has(w)));
function sameEvent(a, b) {
  const d = Math.abs(a.start - b.start);
  if (a.timeKnown && b.timeKnown && d < 30 * 60_000) return true;
  const wb = nameWords(b.name);
  return d < 36 * 3600_000 && [...nameWords(a.name)].some((w) => wb.has(w));
}

// The soonest public event starting within the next 24 hours (null once it has started).
export async function nextPublicEvent(guild, now = Date.now()) {
  if (!guild) return null;
  const d = await discordEvents(guild);
  const a = announcedEvents().filter((x) => !d.some((y) => sameEvent(x, y)));
  return [...d, ...a].filter((e) => !e.active && e.start > now && e.start - now <= EVENT_LEAD_MS).sort((x, y) => x.start - y.start)[0] || null;
}

// "tomorrow at 7 PM", "tonight at 6:30 PM", "in 40 min"
export function whenText(start, timeKnown, now = Date.now()) {
  const mins = Math.round((start - now) / 60_000);
  if (timeKnown && mins <= 60) return `in ${Math.max(1, mins)} min`;
  const s = localParts(new Date(start)), n = localParts(new Date(now));
  const dayDiff = Math.round((localMidnight(s.ymd) - localMidnight(n.ymd)) / 86400e3);
  const time = `${s.hour % 12 || 12}${s.minute ? `:${String(s.minute).padStart(2, '0')}` : ''} ${s.hour < 12 ? 'AM' : 'PM'}`;
  const day = dayDiff <= 0 ? (s.hour >= 18 ? 'tonight' : 'today') : dayDiff === 1 ? (s.hour >= 18 ? 'tomorrow night' : 'tomorrow') : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][s.weekday];
  return timeKnown ? `${day} at ${time}` : day.replace(' night', '');
}

async function eventTemplate(ev) {
  const key = `evline:${ev.id}:${ev.start}`;
  const cached = getSetting(key);
  if (cached) return cached;
  let line = null;
  try {
    const { text } = await complete({
      system: `You write the Discord status of a bot that plays Elon Musk in Agentic AI @ UIUC, a university AI club. A public club event starts within 24 hours and it's on his mind. Write ONE status line in Elon's voice: dry, playful, a little absurd. Vary it: a joke about the event's actual topic beats generic rocket talk; Mars, launch countdowns, first principles, "this is the way" are fine but don't lean on Mars every time.
Rules: include the token {when} exactly once; it expands to a complete time phrase like "tomorrow at 7 PM", "tonight at 6:30 PM" or "in 40 min", so never put "at", "on" or "starting" right before it. Include a short form of the event name. At most 95 characters counting {when} as 18. No @ mentions, links, hashtags or politics. Don't promise prizes, food or anything not in the details. Output only the line.
Examples of the shape (don't copy): "Voice agents build night {when}. Bringing more compute than a Falcon 9" / "{when}: AI trivia. I will not be using Grok. Probably." / "Tech talk {when}. Free pizza is a first-principles argument for attending"`,
      user: `Event: ${ev.name}\nWhere: ${ev.location || 'n/a'}\nDetails: ${truncate(ev.description || '', 400) || 'n/a'}`,
      maxTokens: 4000,
    });
    const t = (text.split('\n').map((s) => s.trim().replace(/^["“]|["”]$/g, '')).find(Boolean) || '').replace(/\b(?:at|on|starting|starts|by)\s+\{when\}/gi, '{when}').replace(/\s+([.,!])/g, '$1');
    if (t.includes('{when}') && !/[@#]|https?:/.test(t) && t.replace('{when}', 'x'.repeat(18)).length <= 110) line = t;
  } catch (e) { console.warn('[presence] event line:', e.message); }
  line ||= `${truncate(ev.name, 50)} {when}. T-minus, prepping the launch pad`;
  setSetting(key, line);
  return line;
}

// Read an #announcements post for dated club events (one LLM call per new or edited announcement).
async function parseAnnouncement(msg) {
  const content = String(msg.content || '').trim();
  if (content.length < 25 || msg.author?.bot) return;
  const hash = `${content.length}:${content.slice(0, 40)}:${content.slice(-40)}`;
  const prev = q('SELECT hash FROM announce_parsed WHERE message_id = ?').get(msg.id);
  if (prev?.hash === hash) return;
  const posted = msg.createdTimestamp || Date.now();
  const p = localParts(new Date(posted));
  const { text } = await complete({
    system: `Extract club events from one announcement in a university AI club's Discord. It was posted ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][p.weekday]} ${p.ymd} at ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} (America/Chicago). Resolve relative dates ("tomorrow", "monday night", "this thursday") against that.
Return JSON only: {"events":[{"name":"short name, max 40 chars","date":"YYYY-MM-DD","time":"HH:MM 24h or null","location":"or null","canceled":false}]}
Only events with a specific date on or after the posting day. Thank-yous, recaps, winners, boosts, registration-closed notes and deadlines are not events (return {"events":[]}). If the post cancels or postpones an event, include it with "canceled":true (and the new date as a separate event if postponed). If only "night" or "evening" is given, use time null.`,
    user: truncate(content, 3000),
    maxTokens: 4000,
  });
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`no JSON from the model (${truncate(text, 80) || 'empty'})`); // not recorded, so it's retried
  const events = JSON.parse(m[0]).events || [];
  q("DELETE FROM announced_events WHERE message_id = ?").run(msg.id);
  events.forEach((e, i) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date || '')) return;
    const known = /^\d{1,2}:\d{2}$/.test(e.time || '');
    const [hh, mm] = known ? e.time.split(':').map(Number) : [18, 0];
    const start = localMidnight(e.date) + (hh * 60 + mm) * 60_000;
    const name = truncate(String(e.name || 'club event'), 60);
    if (e.canceled) {
      for (const r of q("SELECT id, name, start_at FROM announced_events WHERE status = 'scheduled'").all())
        if (sameEvent({ name, start }, { name: r.name, start: r.start_at })) q("UPDATE announced_events SET status = 'canceled' WHERE id = ?").run(r.id);
      return;
    }
    if (start < posted - 3600_000) return;
    q('INSERT OR REPLACE INTO announced_events (id, message_id, name, start_at, time_known, location, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(`${msg.id}:${i}`, msg.id, name, start, known ? 1 : 0, e.location || null, 'scheduled', Date.now());
  });
  q('INSERT OR REPLACE INTO announce_parsed (message_id, hash, parsed_at, result) VALUES (?,?,?,?)').run(msg.id, hash, Date.now(), JSON.stringify(events));
  if (events.length) console.log(`[presence] announcement ${msg.id}: ${events.map((e) => `${e.name} ${e.date} ${e.time || ''}${e.canceled ? ' (canceled)' : ''}`).join('; ')}`);
}

async function backfillAnnouncements(guild) {
  for (const c of guild.channels.cache.values()) {
    if (!isAnnounceChannel(c)) continue;
    const msgs = await c.messages.fetch({ limit: 30 }).catch(() => null);
    for (const m of [...(msgs?.values() || [])].filter((m) => m.createdTimestamp > Date.now() - 21 * 86400e3).reverse())
      await parseAnnouncement(m).catch((e) => console.warn('[presence] announcement parse:', e.message));
  }
}

// ---------- applying the status ----------

let current = { state: null, source: null, at: 0 };
export function presenceNow() { return current.state ? { ...current } : null; }

function apply(client, state, source, extra = {}, force = false) {
  if (!state) return;
  state = truncate(state, MAX_STATUS);
  if (!force && state === current.state) return;
  client.user?.setPresence({ activities: [{ type: ActivityType.Custom, name: 'custom', state }], status: 'online' });
  if (state !== current.state) console.log(`[presence] ${source}: ${state}`);
  current = { state, source, at: Date.now(), ...extra };
  setSetting('presence_now', JSON.stringify(current));
}

export async function desiredStatus(guild, now = Date.now()) {
  const ev = await nextPublicEvent(guild, now).catch(() => null);
  if (ev) return { state: (await eventTemplate(ev)).replace('{when}', whenText(ev.start, ev.timeKnown, now)), source: 'event', event: ev.name, eventStart: ev.start };
  const p = latestPost();
  if (p) return { state: statusFromPost(p), source: 'x', postId: p.id, postedAt: p.created_at };
  return { state: DEFAULT_STATUS, source: 'default' };
}

export function startPresence(client) {
  const guild = () => client.guilds.cache.get(cfg.guildId);
  try { const saved = JSON.parse(getSetting('presence_now') || 'null'); if (saved?.state) apply(client, saved.state, saved.source, saved, true); } catch {}
  let lastForce = Date.now(), busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      if (Date.now() - lastPoll >= POLL_MS) {
        lastPoll = Date.now();
        try { await pollPosts(); pollErrors = 0; } catch (e) { if (++pollErrors <= 3 || pollErrors % 30 === 0) console.warn('[presence] X poll:', e.message); }
      }
      const d = await desiredStatus(guild());
      const force = Date.now() - lastForce > 20 * 60_000; // re-assert after reconnects
      if (force) lastForce = Date.now();
      apply(client, d.state, d.source, d, force);
    } catch (e) { console.warn('[presence]', e.message); } finally { busy = false; }
  };
  setTimeout(tick, 5_000);
  setInterval(tick, TICK_MS).unref?.();
  client.on(Events.ShardResume, () => current.state && apply(client, current.state, current.source, current, true));
  client.on(Events.ShardReady, () => current.state && apply(client, current.state, current.source, current, true));
  // New or edited announcements: look for dated events.
  const onAnnounce = (m) => { if (m?.guild?.id === cfg.guildId && isAnnounceChannel(m.channel)) parseAnnouncement(m).then(() => { evCache.at = 0; }).catch((e) => console.warn('[presence] announcement parse:', e.message)); };
  client.on(Events.MessageCreate, onAnnounce);
  client.on(Events.MessageUpdate, (_o, m) => (m.partial ? m.fetch().then(onAnnounce).catch(() => {}) : onAnnounce(m)));
  for (const ev of [Events.GuildScheduledEventCreate, Events.GuildScheduledEventUpdate, Events.GuildScheduledEventDelete]) client.on(ev, () => { evCache.at = 0; });
  setTimeout(() => { const g = guild(); if (g) backfillAnnouncements(g).catch((e) => console.warn('[presence] backfill:', e.message)); }, 20_000);
}

export const _test = { announced: announcedEvents, pollPosts, lookupPost, parseAnnouncement, eventTemplate, statusFromPost, migrateXPosts };
