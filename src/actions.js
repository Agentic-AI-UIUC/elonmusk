import { PermissionFlagsBits as P, ChannelType, MessageFlags } from 'discord.js';
import { cfg } from './config.js';
import { db, q } from './db.js';
import { fmtTime, localParts, localMidnight, truncate } from './util.js';
import { modeForChannel, isAdmin } from './access.js';
import { linkMentions, findMembers } from './roster.js';
import { baseOf, placeFor } from './place.js';
import { mayRelay } from './partnerships.js';

// Things the bot DOES (as opposed to looks up): post a message somewhere now, schedule one-time or
// recurring posts, list and cancel them. Every action is checked against the asker's own Discord
// permissions, so the bot can only post where the asker could post themselves.

const cols = db.prepare('PRAGMA table_info(commitments)').all().map((c) => c.name);
for (const [name, type] of [['origin_channel_id', 'TEXT'], ['repeat', 'TEXT'], ['until_at', 'INTEGER'], ['stop_by', 'TEXT'],
  ['fired', 'INTEGER DEFAULT 0'], ['mention_ids', 'TEXT'], ['last_sent_at', 'INTEGER']]) {
  if (!cols.includes(name)) db.exec(`ALTER TABLE commitments ADD COLUMN ${name} ${type}`);
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MAX_POSTS_PER_ANSWER = 4;
const MAX_PENDING = 15;

// ---------- finding the target channel or thread ----------

const norm = (s) => String(s || '').toLowerCase().replace(/[“”"'`]/g, '').replace(/^#/, '').replace(/\s+/g, ' ').trim();

async function fetchChannel(client, id) {
  return client.channels.cache.get(id) || client.channels.fetch(id).catch(() => null);
}

// Accepts "here", <#id>, an id, a Discord link, "#channel", "thread name", "thread name in #parent",
// "parent > thread name". Returns { channel } or { error } or { ambiguous: [labels] }.
export async function resolveTarget(spec, ctx) {
  const client = ctx.client;
  let s = String(spec || '').trim();
  if (!s || /^(here|this|this channel|this thread|current)$/i.test(s)) return { channel: await fetchChannel(client, ctx.channelId) };
  const link = s.match(/discord(?:app)?\.com\/channels\/\d+\/(\d+)/);
  const ment = s.match(/^<#(\d+)>$/);
  const id = link?.[1] || ment?.[1] || (/^\d{15,}$/.test(s) ? s : null);
  if (id) { const c = await fetchChannel(client, id); return c ? { channel: c } : { error: `No channel or thread with id ${id}.` }; }

  let parentHint = null;
  let m = s.match(/^(.+?)\s+(?:in|under|inside)\s+#?([\w-]+)\s*$/i);
  if (m) { s = m[1]; parentHint = norm(m[2]); }
  m = s.match(/^#?([\w-]+)\s*>\s*(.+)$/);
  if (m) { parentHint = norm(m[1]); s = m[2]; }
  s = norm(s).replace(/^(the )?(thread|channel)\s+(called |named )?/, '').replace(/\s+(thread|channel)$/, '');
  if (!s) return { error: 'Which channel or thread?' };

  const rows = q(`SELECT c.id, c.name, c.is_thread, c.parent_id, p.name pname, (SELECT MAX(created_at) FROM messages m WHERE m.channel_id = c.id) last
                  FROM channels c LEFT JOIN channels p ON p.id = c.parent_id WHERE c.type != 4`).all();
  // Live active threads the indexer may not have seen yet.
  for (const t of ctx.guild?.channels?.cache?.filter((c) => c.isThread?.()).values() || []) {
    if (!rows.some((r) => r.id === t.id)) rows.push({ id: t.id, name: t.name, is_thread: 1, parent_id: t.parentId, pname: t.parent?.name, last: t.lastMessage?.createdTimestamp || 0 });
  }
  const score = (r) => {
    const n = norm(r.name);
    if (n === s) return 4;
    if (n.startsWith(s)) return 3;
    if (n.split(/[^a-z0-9]+/).some((w) => w && w.startsWith(s))) return 2.5;
    if (n.includes(s)) return 2;
    if (s.split(' ').length > 1 && s.split(' ').every((w) => n.includes(w))) return 1.5;
    return 0;
  };
  let cands = rows.map((r) => ({ ...r, score: score(r) + (parentHint && norm(r.pname) === parentHint ? 0.5 : 0) })).filter((r) => r.score >= 1.5);
  if (!cands.length) return { error: `I can't find a channel or thread matching "${spec}".` };

  // Keep only places the asker could post in themselves, and where the bot operates.
  const ok = [];
  for (const r of cands.sort((a, b) => b.score - a.score || (b.last || 0) - (a.last || 0)).slice(0, 12)) {
    const c = await fetchChannel(client, r.id);
    if (!c) continue;
    const why = await cannotPost(c, ctx);
    if (!why) ok.push({ c, r });
  }
  if (!ok.length) return { error: `"${spec}" matches ${cands.slice(0, 3).map((r) => labelOf(r)).join(', ')}, but ${ctx.asker.name} can't post there (or I can't).` };
  const top = ok.filter((x) => x.r.score === ok[0].r.score);
  if (top.length > 1 && top[0].r.score < 4) return { ambiguous: top.slice(0, 6).map((x) => labelOf(x.r)) };
  return { channel: ok[0].c };
}

const labelOf = (r) => (r.is_thread ? `thread "${r.name}" in #${r.pname || '?'}` : `#${r.name}`);
export const channelLabel = (c) => (c?.isThread?.() ? `thread "${c.name}" in #${c.parent?.name || '?'}` : `#${c?.name}`);

// null if the asker may post in channel c through the bot, else the reason.
async function cannotPost(c, ctx) {
  if (!c?.guild || c.guild.id !== cfg.guildId) return 'not in this server';
  if (!modeForChannel(c)) return "I can't read that channel";
  const member = ctx.member;
  const base = baseOf(c);
  const thread = c.isThread?.();
  const need = P.ViewChannel | (thread ? P.SendMessagesInThreads : P.SendMessages);
  if (!member || !base?.permissionsFor(member)?.has(need)) return `${ctx.asker.name} can't post there`;
  const me = c.guild.members.me;
  if (!base.permissionsFor(me)?.has(need)) return "I don't have access there";
  if (thread && c.type === ChannelType.PrivateThread) {
    const inThread = async (id) => c.members.fetch({ member: id }).then(() => true).catch(() => false);
    if (!(await inThread(me.id))) return "I'm not in that private thread (someone has to add me)";
    if (!(await inThread(member.id)) && !base.permissionsFor(member)?.has(P.ManageThreads)) return `${ctx.asker.name} isn't in that private thread`;
  }
  if (thread && c.locked) return 'that thread is locked';
  return null;
}

// Resolve @handles in text the bot will post, and pick who it may ping (users only, never roles).
function prepareText(text, ctx) {
  const linked = linkMentions(String(text || ''), { botId: ctx.client.user.id, askerId: null, realNames: false, max: 15 });
  const ids = [...new Set([...linked.text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))].filter((id) => id !== ctx.client.user.id).slice(0, 15);
  const clean = linked.text.replace(/@(everyone|here)/gi, '@\u200b$1').replace(/<@&\d+>/g, '').trim();
  return { text: clean, ids };
}

// ---------- post_message ----------

export async function post_message(args, ctx) {
  ctx.posts = (ctx.posts || 0) + 1;
  if (ctx.posts > MAX_POSTS_PER_ANSWER) return `Not posted: at most ${MAX_POSTS_PER_ANSWER} posts per answer.`;
  const t = await resolveTarget(args.channel, ctx);
  if (t.error) return `Not posted: ${t.error}`;
  if (t.ambiguous) return `Not posted: "${args.channel}" could be ${t.ambiguous.join(' / ')}. Ask which one, or pass the exact name.`;
  const c = t.channel;
  // Your reply already goes here: posting too made two answers to one question in #general (Dec 9).
  if (c.id === ctx.channelId && !ctx.isDM) return `Not posted: you're answering in ${channelLabel(c)} already, so put it in your reply instead of posting a second message.`;
  const why = await cannotPost(c, ctx);
  if (why) return `Not posted in ${channelLabel(c)}: ${why}.`;
  const { text, ids } = prepareText(truncate(String(args.text || ''), 1800), ctx);
  if (!text) return 'Not posted: empty text.';
  if (!mayRelay(ctx.place, await placeFor(c, { fresh: true }), args.text, ctx.question)) return 'Not posted: that would move private context. Ask in the destination channel instead.';
  const footer = c.id === ctx.channelId ? '' : `\n-# sent for ${ctx.asker.name}`;
  // Same post twice in one answer is a retry, not a second message.
  const sig = `${c.id}|${text}`;
  ctx.postedSigs = ctx.postedSigs || new Map();
  if (ctx.postedSigs.has(sig)) return `Already posted that in ${channelLabel(c)} in this answer: ${ctx.postedSigs.get(sig)}. Do not post it again.`;
  if (ctx.dryRun) { ctx.postedSigs.set(sig, 'https://discord.com/channels/dry-run'); return `[dry run] Posted in ${channelLabel(c)}${ids.length ? ` (pinged ${ids.map((i) => `<@${i}>`).join(', ')})` : ''}: "${text}" https://discord.com/channels/dry-run`; }
  const sent = await c.send({ content: text + footer, allowedMentions: { parse: [], users: ids }, flags: MessageFlags.SuppressEmbeds });
  ctx.actions = [...(ctx.actions || []), `posted in ${channelLabel(c)}`];
  ctx.postedSigs.set(sig, `https://discord.com/channels/${c.guildId}/${c.id}/${sent.id}`);
  return `Posted in ${channelLabel(c)}${ids.length ? ` (pinged ${ids.map((i) => `<@${i}>`).join(', ')})` : ''}: https://discord.com/channels/${c.guildId}/${c.id}/${sent.id}`;
}

// ---------- reminders (one-time and recurring) ----------

function parseTimes(list) {
  const out = [];
  for (const raw of [].concat(list || [])) {
    const m = String(raw).trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
    if (!m) return null;
    let h = +m[1]; const min = +(m[2] || 0);
    if (m[3] === 'pm' && h < 12) h += 12;
    if (m[3] === 'am' && h === 12) h = 0;
    if (h > 23 || min > 59) return null;
    out.push(h * 60 + min);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

function parseDays(list) {
  if (!list || (Array.isArray(list) && !list.length)) return null;
  const s = [].concat(list).join(',').toLowerCase();
  if (/weekday/.test(s)) return [1, 2, 3, 4, 5];
  if (/weekend/.test(s)) return [0, 6];
  if (/daily|every ?day/.test(s)) return null;
  const out = s.split(/[\s,]+/).map((d) => DAYS.indexOf(d.slice(0, 3))).filter((d) => d >= 0);
  return out.length ? [...new Set(out)].sort() : null;
}

const hhmm = (mins) => {
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

export function describeRepeat(rep) {
  if (!rep) return 'once';
  if (rep.everyMin) return `every ${rep.everyMin % 60 === 0 ? `${rep.everyMin / 60}h` : `${rep.everyMin} min`}`;
  const days = rep.days ? (rep.days.join() === '1,2,3,4,5' ? 'weekdays' : rep.days.map((d) => DAYS[d]).join('/')) : 'daily';
  return `${days} at ${rep.times.map(hhmm).join(' & ')}`;
}

// Next fire time strictly after `after` (ms), in the club's timezone.
export function nextFire(rep, after) {
  if (!rep) return null;
  if (rep.everyMin) return after + rep.everyMin * 60_000;
  for (let i = 0; i < 9; i++) {
    const ymd = localParts(new Date(after + i * 86400_000)).ymd;
    const mid = localMidnight(ymd);
    const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay();
    if (rep.days && !rep.days.includes(dow)) continue;
    for (const t of rep.times) {
      const at = mid + t * 60_000;
      if (at > after) return at;
    }
  }
  return null;
}

function resolvePeople(list, ctx) {
  const ids = [];
  for (const raw of [].concat(list || [])) {
    const s = String(raw).replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '').trim();
    if (/^\d{15,}$/.test(s)) { ids.push(s); continue; }
    if (/^(me|myself|i)$/i.test(s)) { ids.push(ctx.asker.id); continue; }
    const hit = findMembers(s, 1)[0];
    if (hit) ids.push(hit.id);
  }
  return [...new Set(ids)];
}

export async function create_reminder(args, ctx) {
  const pending = q("SELECT COUNT(*) n FROM commitments WHERE created_by = ? AND status = 'pending'").get(ctx.asker.id).n;
  if (pending >= MAX_PENDING) return `Not scheduled: ${ctx.asker.name} already has ${MAX_PENDING} pending reminders. Cancel some first.`;

  let target = await fetchChannel(ctx.client, ctx.channelId);
  if (args.channel && !/^(here|this|this channel|this thread|current)$/i.test(String(args.channel).trim())) {
    const t = await resolveTarget(args.channel, ctx);
    if (t.error) return `Not scheduled: ${t.error}`;
    if (t.ambiguous) return `Not scheduled: "${args.channel}" could be ${t.ambiguous.join(' / ')}. Ask which one.`;
    target = t.channel;
  }
  const why = await cannotPost(target, ctx);
  if (why) return `Not scheduled in ${channelLabel(target)}: ${why}.`;

  if (!mayRelay(ctx.place, await placeFor(target, { fresh: true }), args.text, ctx.question)) return 'Not scheduled: that would move private context. Ask in the destination channel instead.';

  // Schedule
  let rep = null;
  if (args.repeat_every_minutes) {
    const every = Math.round(+args.repeat_every_minutes);
    if (!(every >= 60)) return 'Not scheduled: repeats can be at most once an hour.';
    rep = { everyMin: every };
  } else if (args.repeat_times?.length) {
    const times = parseTimes(args.repeat_times);
    if (!times?.length) return 'Not scheduled: repeat_times must look like "10:00", "22:00" or "9am".';
    if (times.length > 6) return 'Not scheduled: at most 6 times a day.';
    rep = { times, days: parseDays(args.repeat_days) };
  }
  let due = args.when ? Date.parse(args.when) : NaN;
  if (args.when && Number.isNaN(due)) return 'Not scheduled: could not parse "when". Use ISO 8601 with the UTC offset, e.g. 2026-12-15T09:00:00-06:00.';
  if (Number.isNaN(due)) {
    if (!rep) return 'Not scheduled: give a time ("when") or a repeat schedule.';
    due = rep.everyMin ? Date.now() + rep.everyMin * 60_000 : nextFire(rep, Date.now());
  }
  if (due < Date.now() - 60_000) return 'Not scheduled: that time is in the past.';
  if (due > Date.now() + 366 * 86400e3) return 'Not scheduled: at most a year out.';
  let until = args.until ? Date.parse(args.until) : NaN;
  if (args.until && Number.isNaN(until)) return 'Not scheduled: could not parse "until".';
  if (rep && Number.isNaN(until)) until = Date.now() + 30 * 86400e3; // recurring reminders expire after 30 days unless told otherwise
  if (rep && until > Date.now() + 180 * 86400e3) until = Date.now() + 180 * 86400e3;

  const { text, ids } = prepareText(truncate(String(args.text || '').trim(), 1500), ctx);
  if (!text) return 'Not scheduled: reminder text is empty.';
  const stopBy = resolvePeople(args.stop_by, ctx).filter((id) => id !== ctx.asker.id);
  const desc = describeRepeat(rep);
  // An identical reminder set in the last 15 minutes is a retry: return it instead of scheduling a duplicate.
  const dup = q(`SELECT id FROM commitments WHERE created_by = ? AND channel_id = ? AND text = ? AND COALESCE(repeat, '') = ? AND status = 'pending' AND created_at > ?`)
    .get(ctx.asker.id, target.id, text, rep ? JSON.stringify(rep) : '', Date.now() - 15 * 60_000);
  if (dup) return `Already scheduled as reminder #${dup.id} in ${channelLabel(target)} (${desc}). Do not schedule it again.`;
  ctx.remindSigs = ctx.remindSigs || new Set();
  const rsig = `${target.id}|${text}|${desc}`;
  if (ctx.remindSigs.has(rsig)) return `Already scheduled that in ${channelLabel(target)} in this answer. Do not schedule it again.`;
  ctx.remindSigs.add(rsig);
  if (ctx.dryRun) return `[dry run] Scheduled reminder #0 in ${channelLabel(target)}: first ${fmtTime(due, true)} (${cfg.tz}), ${desc}${rep ? `, until ${fmtTime(until, true)} or until cancelled` : ''}${stopBy.length ? `; ${stopBy.map((i) => `<@${i}>`).join(', ')} can also stop it` : ''}. Text: "${text}"`;
  const r = q(`INSERT INTO commitments (created_by, created_by_name, channel_id, origin_channel_id, due_at, text, repeat, until_at, stop_by, mention_ids, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ctx.asker.id, ctx.asker.name, target.id, ctx.channelId, Math.max(due, Date.now() + 5_000), text, rep ? JSON.stringify(rep) : null,
      Number.isNaN(until) ? null : until, JSON.stringify(stopBy), JSON.stringify(ids), Date.now());
  ctx.actions = [...(ctx.actions || []), `scheduled reminder #${r.lastInsertRowid}`];
  return `Scheduled reminder #${r.lastInsertRowid} in ${channelLabel(target)}: first ${fmtTime(due, true)} (${cfg.tz}), ${desc}${rep ? `, until ${fmtTime(until, true)} or until cancelled` : ''}${stopBy.length ? `; ${stopBy.map((i) => `<@${i}>`).join(', ')} can also stop it` : ''}. Text: "${text}"`;
}

async function originVisible(r, ctx) {
  const o = r.origin_channel_id || r.channel_id;
  if (o === ctx.channelId) return true;
  const row = q('SELECT * FROM channels WHERE id = ?').get(o);
  return ctx.vis.canSeeChannelId(o, row);
}

function fmtReminder(r, showText) {
  const rep = r.repeat ? JSON.parse(r.repeat) : null;
  const ch = q('SELECT c.name, c.is_thread, p.name pname FROM channels c LEFT JOIN channels p ON p.id = c.parent_id WHERE c.id = ?').get(r.channel_id);
  const where = ch ? (ch.is_thread ? `thread "${ch.name}" in #${ch.pname}` : `#${ch.name}`) : `channel ${r.channel_id}`;
  let stop = [];
  try { stop = JSON.parse(r.stop_by || '[]'); } catch {}
  return `#${r.id} in ${where}, next ${fmtTime(r.due_at, true)}, ${describeRepeat(rep)}${r.until_at && rep ? ` until ${fmtTime(r.until_at, true)}` : ''}, set by ${r.created_by_name}${stop.length ? ` (stoppable by ${stop.map((i) => `<@${i}>`).join(', ')})` : ''}${r.fired ? `, sent ${r.fired}x so far` : ''}: ${showText ? `"${truncate(r.text, 200)}"` : '(set in a private channel)'}`;
}

function fmtFinished(r) {
  const ch = q('SELECT c.name, c.is_thread, p.name pname FROM channels c LEFT JOIN channels p ON p.id = c.parent_id WHERE c.id = ?').get(r.channel_id);
  const o = q('SELECT c.name, c.is_thread, p.name pname FROM channels c LEFT JOIN channels p ON p.id = c.parent_id WHERE c.id = ?').get(r.origin_channel_id || '');
  const lbl = (c, id) => (c ? (c.is_thread ? `thread "${c.name}" in #${c.pname}` : `#${c.name}`) : `channel ${id}`);
  const when = r.status === 'sent' ? `last sent ${fmtTime(r.last_sent_at || r.due_at, true)}` : r.status;
  return `#${r.id} (${describeRepeat(r.repeat ? JSON.parse(r.repeat) : null)}, ${when}${r.fired ? `, sent ${r.fired}x` : ''}) posted in ${lbl(ch, r.channel_id)}${o && r.origin_channel_id !== r.channel_id ? `, set from ${lbl(o)}` : ''} by ${r.created_by_name}: "${truncate(r.text, 160)}"`;
}

export async function list_reminders(args, ctx) {
  const all = q("SELECT * FROM commitments WHERE status IN ('pending','sending') ORDER BY due_at").all();
  const here = new Set([ctx.channelId, ctx.vis?.place?.baseId].filter(Boolean));
  const out = [];
  for (const r of all) {
    const mine = r.created_by === ctx.asker.id;
    const local = here.has(r.channel_id) || here.has(r.origin_channel_id);
    const vis = await originVisible(r, ctx);
    if (!(mine || local || (ctx.isAdmin && vis) || (args?.scope === 'all' && vis))) continue;
    out.push(fmtReminder(r, vis));
  }
  return out.length ? out.join('\n') : 'No pending reminders.';
}

export async function cancel_reminder(args, ctx) {
  const r = q('SELECT * FROM commitments WHERE id = ?').get(+args.id);
  if (!r || !['pending', 'sending'].includes(r.status)) return `No pending reminder #${args.id}.`;
  let stop = [];
  try { stop = JSON.parse(r.stop_by || '[]'); } catch {}
  if (r.created_by !== ctx.asker.id && !stop.includes(ctx.asker.id) && !ctx.isAdmin) return `Not cancelled: only ${r.created_by_name}${stop.length ? ', the people they named' : ''} or an admin can stop #${r.id}.`;
  if (ctx.dryRun) return `DRY RUN: would cancel reminder #${r.id}.`;
  q("UPDATE commitments SET status = 'cancelled' WHERE id = ?").run(r.id);
  ctx.actions = [...(ctx.actions || []), `cancelled reminder #${r.id}`];
  return `Cancelled reminder #${r.id} (${describeRepeat(r.repeat ? JSON.parse(r.repeat) : null)}).`;
}

// Context block: reminders that touch this place (scheduled from here, posting here, or by the asker).
export async function remindersHere(ctx) {
  try {
    const rows = q("SELECT * FROM commitments WHERE status IN ('pending','sending') OR (COALESCE(last_sent_at, due_at) > ? AND status IN ('sent','cancelled','failed')) ORDER BY due_at LIMIT 300").all(Date.now() - 7 * 86400e3);
    const place = ctx.vis?.place;
    const here = new Set([ctx.channelId, place?.baseId].filter(Boolean));
    const touches = (r) => here.has(r.channel_id) || here.has(r.origin_channel_id) || r.created_by === ctx.asker.id
      || (place && (q('SELECT parent_id FROM channels WHERE id = ?').get(r.channel_id)?.parent_id === place.baseId || q('SELECT parent_id FROM channels WHERE id = ?').get(r.origin_channel_id || '')?.parent_id === place.baseId));
    const pending = [], recent = [];
    for (const r of rows) {
      if (!touches(r) || !(await originVisible(r, ctx))) continue;
      if (['pending', 'sending'].includes(r.status)) pending.push(`- ${fmtReminder(r, true)}`);
      else recent.push(`- ${fmtFinished(r)}`);
    }
    return [pending.length ? `Pending:\n${pending.join('\n')}` : 'Pending: none.', recent.length ? `Finished in the last 7 days:\n${recent.join('\n')}` : ''].filter(Boolean).join('\n');
  } catch { return ''; }
}

export async function placeOf(channel) { return placeFor(channel); }
export { isAdmin };
