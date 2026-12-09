import { cfg } from './config.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function jumpLink(channelId, messageId, guildId = cfg.guildId) {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

// Offset of a time zone from UTC in minutes at a given instant (e.g. -360 for CST).
export function tzOffsetMinutes(date, tz = cfg.tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUTC - date.getTime()) / 60000);
}

// Local calendar parts in the bot's time zone.
export function localParts(date = new Date(), tz = cfg.tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, weekday: wd, ymd: `${p.year}-${p.month}-${p.day}` };
}

// Midnight (local tz) of a YYYY-MM-DD date, as epoch ms.
export function localMidnight(ymd, tz = cfg.tz) {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, 12));
  const off = tzOffsetMinutes(guess, tz);
  return Date.UTC(y, m - 1, d) - off * 60000;
}

// Accepts YYYY-MM-DD, full ISO strings, or relative "3d"/"2w"/"12h". Returns epoch ms or null.
export function parseWhen(s) {
  if (!s) return null;
  s = String(s).trim();
  const rel = s.match(/^(\d+)\s*(h|hours?|d|days?|w|weeks?)( ago)?$/i);
  if (rel) {
    const n = +rel[1]; const u = rel[2][0].toLowerCase();
    return Date.now() - n * (u === 'h' ? 3600e3 : u === 'd' ? 86400e3 : 7 * 86400e3);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return localMidnight(s);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

export function fmtTime(ms, withYear = false) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.tz, month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}),
    hour: 'numeric', minute: '2-digit', weekday: 'short',
  }).format(new Date(ms));
}

export function nowString() {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date());
}

export function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Split text into Discord-sized chunks on paragraph breaks, then lines, then sentence ends, never mid-word.
export function splitMessage(text, limit = 1900) {
  text = (text || '').trim();
  if (text.length <= limit) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n\n');
    if (cut < limit * 0.4) cut = window.lastIndexOf('\n');
    if (cut < limit * 0.4) {
      const m = [...window.matchAll(/[.!?](\s)/g)].pop();
      cut = m ? m.index + 1 : -1;
    }
    if (cut < limit * 0.4) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function withTimeout(promise, ms, label = 'operation') {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms); }),
  ]);
}

// Text that goes into the index for one discord.js Message.
// Replace <@id>, <@&id>, <#id> with readable names so search and the model see who/what was meant.
export function resolveMentions(msg, text) {
  if (!text) return text;
  const guild = msg.guild;
  return text
    .replace(/<@!?(\d+)>/g, (m, id) => {
      const mem = msg.mentions?.members?.get(id) || guild?.members.cache.get(id);
      const u = msg.mentions?.users?.get(id);
      const name = mem?.displayName || u?.globalName || u?.username;
      return name ? `@${name}` : m;
    })
    .replace(/<@&(\d+)>/g, (m, id) => {
      const r = guild?.roles.cache.get(id);
      return r ? `@${r.name}` : m;
    })
    .replace(/<#(\d+)>/g, (m, id) => {
      const c = guild?.channels.cache.get(id) || msg.client?.channels.cache.get(id);
      return c?.name ? `#${c.name}` : m;
    });
}

export function messageText(msg) {
  const parts = [];
  if (msg.content) parts.push(resolveMentions(msg, msg.content));
  for (const a of msg.attachments?.values?.() ?? []) parts.push(`[attachment: ${a.name}]`);
  for (const e of msg.embeds ?? []) {
    const bits = [e.title, e.description].filter(Boolean).join(' - ');
    if (bits) parts.push(`[embed: ${truncate(bits, 400)}]`);
  }
  if (msg.poll) parts.push(`[poll: ${msg.poll.question?.text ?? ''}]`);
  return parts.join('\n');
}

export function displayName(msg) {
  return msg.member?.displayName || msg.author?.globalName || msg.author?.username || 'unknown';
}
