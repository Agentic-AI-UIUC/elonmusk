import {
  PermissionFlagsBits as P, PermissionsBitField, ChannelType, Events, EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder, StringSelectMenuBuilder,
  AutoModerationRuleTriggerType as TT, AutoModerationRuleEventType as ET, AutoModerationActionType as AT, AutoModerationRuleKeywordPresetType as KP,
  AuditLogEvent, GuildScheduledEventEntityType as EVT, GuildScheduledEventPrivacyLevel, GuildScheduledEventStatus,
} from 'discord.js';
import { cfg } from './config.js';
import { db, q, getSetting, setSetting } from './db.js';
import { fmtTime, truncate, parseWhen } from './util.js';
import { everyoneCanRead, placeFor, baseOf, invalidatePlaces } from './place.js';
import {
  findChannel, findRole, findMember, label, record, need, needConfirm, countAction, reasonFor, roleBlocker, me, wrap, RUNNERS, hooks, isOperator,
} from './admin.js';

// Everything else popular server bots (MEE6, Dyno, Carl-bot) do: warnings and case history, tempbans, voice moderation,
// lockdown, Discord AutoMod rules, self-assign role panels, logging, announcements and polls, scheduled events, invites,
// emoji, giveaways, tickets, audit log, server settings, starboard. Same rules as admin.js: operators only, audit-log
// reason on every call, a record in admin_actions (undo where Discord allows), confirmation codes for destructive moves.

db.exec(`CREATE TABLE IF NOT EXISTS mod_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, user_id TEXT, user_name TEXT, mod_id TEXT, mod_name TEXT, type TEXT, reason TEXT,
  duration_ms INTEGER, active INTEGER DEFAULT 1, admin_action_id INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS timed_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, due_at INTEGER, kind TEXT, target TEXT, data TEXT, status TEXT DEFAULT 'pending')`);
db.exec(`CREATE TABLE IF NOT EXISTS role_panels (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT, message_id TEXT, title TEXT, description TEXT, mode TEXT, style TEXT, roles TEXT, created_by TEXT, created_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS giveaways (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT, message_id TEXT, prize TEXT, winners INTEGER, ends_at INTEGER, required_role TEXT,
  host_id TEXT, status TEXT, winner_ids TEXT, created_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS giveaway_entries (giveaway_id INTEGER, user_id TEXT, ts INTEGER, PRIMARY KEY (giveaway_id, user_id))`);
db.exec(`CREATE TABLE IF NOT EXISTS ticket_panels (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT, message_id TEXT, title TEXT, staff_roles TEXT, created_by TEXT, created_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS tickets (thread_id TEXT PRIMARY KEY, panel_id INTEGER, user_id TEXT, opened_at INTEGER, status TEXT, closed_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS starboard_posts (message_id TEXT PRIMARY KEY, star_message_id TEXT, count INTEGER)`);

const json = (k, d) => { try { return JSON.parse(getSetting(k) || 'null') ?? d; } catch { return d; } };
const dry = (ctx, s) => (ctx.dryRun ? `[dry run] ${s}` : null);
const linkIds = (s) => String(s || '').match(/channels\/\d+\/(\d+)\/(\d+)/);
const POWER = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.ManageMessages, P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageThreads, P.MentionEveryone];
const isPowerRole = (r) => (cfg.fdeRoleIds.has(r.id) || cfg.execRoleIds.has(r.id)) || POWER.some((f) => r.permissions.has(f));

// "90", "90m", "2h", "3d", "1w", "2 days", "1.5h" -> ms (bare numbers are minutes)
export function parseDuration(s, defMin = 60) {
  if (s === undefined || s === null || s === '') return defMin * 60_000;
  if (typeof s === 'number') return s * 60_000;
  const m = String(s).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)?$/);
  if (!m) return null;
  const n = +m[1]; const u = (m[2] || 'm')[0];
  return Math.round(n * ({ s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[u]));
}
const fmtDur = (ms) => (ms >= 864e5 ? `${+(ms / 864e5).toFixed(1)}d` : ms >= 36e5 ? `${+(ms / 36e5).toFixed(1)}h` : `${Math.round(ms / 6e4)}m`);

function protectedReason(m, ctx) {
  const g = ctx.guild;
  if (m.id === me(ctx).id) return 'that is me';
  if (m.id === g.ownerId || m.permissions.has(P.Administrator) || isOperator(m)) return `${m.displayName} is an admin or operator; I don't moderate them`;
  if (m.roles.highest.comparePositionTo(me(ctx).roles.highest) >= 0) return `${m.displayName}'s role is above mine`;
  return null;
}

async function notify(m, text) {
  try { await m.send({ content: truncate(text, 1900), allowedMentions: { parse: [] } }); return true; } catch { return false; }
}

const authorIdsNamed = (name) => q('SELECT author_id FROM messages WHERE lower(author_name) = ? AND author_bot = 0 GROUP BY author_id LIMIT 3')
  .all(String(name || '').replace(/^@/, '').trim().toLowerCase()).map((r) => r.author_id);

async function targets(args, ctx) {
  const specs = [...[].concat(args.members || []), ...(args.member ? [args.member] : [])].map(String).filter(Boolean);
  const out = [], missing = [];
  for (const s of specs.slice(0, 50)) { const m = await findMember(s, ctx); if (m) out.push(m); else missing.push(s); }
  return { members: [...new Map(out.map((m) => [m.id, m])).values()], missing };
}

const casesFor = (actionIds) => {
  const ids = actionIds.map(Number).filter(Boolean);
  const rows = ids.length ? q(`SELECT id FROM mod_cases WHERE admin_action_id IN (${ids.join(',')}) ORDER BY id`).all() : [];
  return rows.length ? `case${rows.length > 1 ? 's' : ''} #${rows.map((r) => r.id).join(', #')}, ` : '';
};
function addCase(ctx, { user, type, reason, duration, actionId }) {
  return q('INSERT INTO mod_cases (ts, user_id, user_name, mod_id, mod_name, type, reason, duration_ms, admin_action_id) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(Date.now(), user.id, user.username || user.user?.username || '', ctx.asker.id, ctx.asker.name, type, reason || null, duration || null, actionId || null).lastInsertRowid;
}

// ---------- moderation (replaces admin.js timeout/kick/ban, adds the rest) ----------

const MOD_ACTIONS = ['warn', 'timeout', 'untimeout', 'kick', 'ban', 'tempban', 'softban', 'unban', 'voice_move', 'voice_disconnect', 'voice_mute', 'voice_unmute', 'voice_deafen', 'voice_undeafen', 'dehoist'];

async function moderatePlus(args, ctx) {
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action).toLowerCase();
  const g = ctx.guild;
  const why = args.reason ? String(args.reason) : '';
  const reason = reasonFor(ctx, why);
  const sendNote = args.notify !== false;

  if (action === 'unban') {
    const permErr = need(ctx, 'BanMembers'); if (permErr) return permErr;
    const bans = await g.bans.fetch().catch(() => null);
    const s = String(args.member || args.user || '').replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '').toLowerCase();
    const hit = [...(bans?.values() || [])].find((b) => b.user.id === s || b.user.username.toLowerCase() === s || (b.user.globalName || '').toLowerCase() === s);
    if (!hit) return `Not done: no banned user "${args.member || args.user}".${bans?.size ? ` Banned: ${[...bans.values()].slice(0, 15).map((b) => b.user.username).join(', ')}.` : ''}`;
    if (ctx.dryRun) return `[dry run] Unbanned ${hit.user.username}.`;
    await g.members.unban(hit.user.id, reason);
    q("UPDATE timed_actions SET status = 'done' WHERE kind = 'unban' AND target = ? AND status = 'pending'").run(hit.user.id);
    const uid = record(ctx, 'moderate', 'unban', hit.user.id, args, null, `unbanned ${hit.user.username}`);
    return `Unbanned ${hit.user.username}. (${casesFor([uid])}admin action #${uid})`;
  }

  if (action === 'dehoist') {
    const permErr = need(ctx, 'ManageNicknames'); if (permErr) return permErr;
    const hoisted = [...g.members.cache.values()].filter((m) => !m.user.bot && /^[^\p{L}\p{N}]/u.test(m.displayName) && !protectedReason(m, ctx));
    if (!hoisted.length) return 'Nobody is hoisting with a symbol-first name.';
    const wait = hoisted.length > 10 ? needConfirm(ctx, 'moderate', args, `strip leading symbols from ${hoisted.length} nicknames (${hoisted.slice(0, 8).map((m) => m.displayName).join(', ')}…)`) : null; if (wait) return wait;
    if (ctx.dryRun) return `[dry run] Dehoisted ${hoisted.length}.`;
    const before = [];
    for (const m of hoisted) { before.push({ id: m.id, nick: m.nickname }); await m.setNickname(m.displayName.replace(/^[^\p{L}\p{N}]+/u, '').trim() || m.user.username, reason).catch(() => {}); }
    return `Dehoisted ${hoisted.length} names. (admin action #${record(ctx, 'moderate', 'dehoist', '', args, { nicks: before }, `dehoisted ${hoisted.length}`)}, undoable)`;
  }

  const { members, missing } = await targets(args, ctx);
  // Someone who already left (spammers often post and leave): their name still sits on their old
  // messages, so a ban by name finds the id there. Only when exactly one account used that name.
  if (action === 'ban' || action === 'tempban') {
    for (let i = 0; i < missing.length; i++) {
      if (/^(<@!?)?\d{15,}>?$/.test(missing[i])) continue;
      const ids = authorIdsNamed(missing[i]);
      if (ids.length === 1) missing[i] = ids[0];
    }
  }
  // Ban by id for people not in the server (pre-emptive raid bans), like Dyno/Carl-bot hackban.
  if ((action === 'ban' || action === 'tempban') && missing.length && missing.every((x) => /^(<@!?)?\d{15,}>?$/.test(x))) {
    const users = (await Promise.all(missing.map((x) => ctx.client.users.fetch(x.replace(/\D/g, '')).catch(() => null)))).filter(Boolean);
    if (users.length === missing.length) {
      const permErr = need(ctx, 'BanMembers'); if (permErr) return permErr;
      const ms = action === 'tempban' ? parseDuration(args.duration ?? args.minutes ?? '1d', 1440) : 0;
      const list = [...members.map((m) => m.user), ...users];
      const blocked = members.map((m) => protectedReason(m, ctx)).filter(Boolean);
      if (blocked.length) return `Not done: ${blocked.join('; ')}.`;
      if (users.some((u) => u.id === me(ctx).id)) return 'Not done: that is me.';
      const wait = needConfirm(ctx, 'moderate', args, `${action} ${list.map((u) => u.username).join(', ')}${users.length ? ' (not in the server; ban by id)' : ''}${ms ? ` for ${fmtDur(ms)}` : ''}${why ? ` (reason: ${why})` : ''}`); if (wait) return wait;
      if (ctx.dryRun) return `[dry run] ${action} ${list.map((u) => u.username).join(', ')}.`;
      const ids = [];
      for (const u of list) {
        await g.members.ban(u.id, { reason, deleteMessageSeconds: Math.max(0, Math.min(7, +(args.delete_days || 0))) * 86400 });
        if (ms) q('INSERT INTO timed_actions (due_at, kind, target, data) VALUES (?,?,?,?)').run(Date.now() + ms, 'unban', u.id, JSON.stringify({ name: u.username }));
        ids.push(record(ctx, 'moderate', action, u.id, { ...args, member: u.id, duration_ms: ms }, { member: u.id }, `${action} ${u.username}${ms ? ` ${fmtDur(ms)}` : ''}${why ? `: ${why}` : ''}`));
      }
      return `Banned${ms ? ` for ${fmtDur(ms)}` : ''}: ${list.map((u) => u.username).join(', ')}. (${casesFor(ids)}admin action #${ids.join(', #')}, undo unbans)`;
    }
  }
  if (!members.length) return `Not done: no member ${missing.map((s) => `"${s}"`).join(', ') || '(say who)'}.`;
  const blocked = members.map((m) => [m, protectedReason(m, ctx)]).filter(([, r]) => r);
  if (blocked.length) return `Not done: ${blocked.map(([, r]) => r).join('; ')}.`;
  const names = members.map((m) => m.displayName).join(', ');

  if (action.startsWith('voice_')) {
    const flag = { voice_move: 'MoveMembers', voice_disconnect: 'MoveMembers', voice_mute: 'MuteMembers', voice_unmute: 'MuteMembers', voice_deafen: 'DeafenMembers', voice_undeafen: 'DeafenMembers' }[action];
    const permErr = need(ctx, flag); if (permErr) return permErr;
    let dest = null;
    if (action === 'voice_move') {
      dest = await findChannel(args.channel, ctx, { threads: false });
      if (!dest || dest.ambiguous || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(dest.type)) return `Not done: no voice channel "${args.channel}".`;
    }
    const inVoice = members.filter((m) => m.voice?.channelId);
    if (!inVoice.length && !['voice_mute', 'voice_unmute', 'voice_deafen', 'voice_undeafen'].includes(action)) return `Not done: ${names} ${members.length > 1 ? 'aren\'t' : 'isn\'t'} in a voice channel.`;
    if (ctx.dryRun) return `[dry run] ${action} ${names}.`;
    for (const m of (action === 'voice_move' || action === 'voice_disconnect') ? inVoice : members) {
      if (action === 'voice_move') await m.voice.setChannel(dest, reason);
      else if (action === 'voice_disconnect') await m.voice.disconnect(reason);
      else if (action === 'voice_mute' || action === 'voice_unmute') await m.voice.setMute(action === 'voice_mute', reason);
      else await m.voice.setDeaf(action === 'voice_deafen', reason);
    }
    const verb = { voice_move: `Moved to ${label(dest)}`, voice_disconnect: 'Disconnected from voice', voice_mute: 'Server-muted', voice_unmute: 'Unmuted', voice_deafen: 'Server-deafened', voice_undeafen: 'Undeafened' }[action];
    return `${verb}: ${names}. (admin action #${record(ctx, 'moderate', action, members.map((m) => m.id).join(','), args, null, `${action} ${names}`)})`;
  }

  if (action === 'warn') {
    if (members.length > 10) return 'Not done: warn at most 10 people at once.';
    if (ctx.dryRun) return `[dry run] Warned ${names}: a live run logs a numbered case, DMs them and applies the escalation.`;
    const out = [];
    for (const m of members) {
      const dm = sendNote ? await notify(m, `You got a warning in **${g.name}**${why ? `: ${why}` : '.'}`) : false;
      const wid = record(ctx, 'moderate', 'warn', m.id, { ...args, member: m.id }, null, `warned ${m.displayName}${why ? `: ${why}` : ''}`);
      const n = q("SELECT COUNT(*) n FROM mod_cases WHERE user_id = ? AND type = 'warn' AND active = 1").get(m.id).n;
      let esc = '';
      const rule = json('escalation', []).filter((r) => n >= r.warns).sort((a, b) => b.warns - a.warns)[0];
      if (rule && n === rule.warns) {
        const sub = { ...ctx, confirmed: true, adminCount: 0, asker: { id: ctx.asker.id, name: `${ctx.asker.name} (auto: ${n} warnings)` } };
        esc = ' ' + await moderatePlus({ action: rule.action, member: m.id, minutes: rule.minutes, reason: `${n} warnings`, notify: true }, sub);
      }
      out.push(`${m.displayName}: warning #${n} (${casesFor([wid])}${dm ? 'DM sent' : sendNote ? 'their DMs are closed' : 'no DM'}).${esc}`);
    }
    return `Warned ${out.join(' ')}`;
  }

  if (action === 'timeout' || action === 'untimeout') {
    const permErr = need(ctx, 'ModerateMembers'); if (permErr) return permErr;
    const ms = action === 'timeout' ? parseDuration(args.duration ?? args.minutes, 60) : 0;
    if (action === 'timeout' && (!ms || ms > 28 * 864e5)) return 'Not done: timeouts run from 1 minute to 28 days.';
    if (ctx.dryRun) return `[dry run] ${action === 'timeout' ? `Timed out ${names} for ${fmtDur(ms)}` : `Removed timeout for ${names}`}.`;
    const ids = [];
    for (const m of members) {
      if (action === 'timeout') { if (sendNote) await notify(m, `You're timed out in **${g.name}** for ${fmtDur(ms)}${why ? `: ${why}` : '.'}`); await m.timeout(ms, reason); }
      else await m.timeout(null, reason);
      ids.push(record(ctx, 'moderate', action, m.id, { ...args, member: m.id, duration_ms: ms }, action === 'timeout' ? { member: m.id } : null, action === 'timeout' ? `timeout ${fmtDur(ms)} ${m.displayName}${why ? `: ${why}` : ''}` : `untimeout ${m.displayName}`));
    }
    return action === 'timeout' ? `Timed out ${names} for ${fmtDur(ms)} (until ${fmtTime(Date.now() + ms)}). (${casesFor(ids)}admin action #${ids.join(', #')}, undo removes it)` : `Removed the timeout for ${names}. (${casesFor(ids)}admin action #${ids.join(', #')})`;
  }

  if (['kick', 'ban', 'tempban', 'softban'].includes(action)) {
    const permErr = need(ctx, action === 'kick' ? 'KickMembers' : 'BanMembers'); if (permErr) return permErr;
    const ms = action === 'tempban' ? parseDuration(args.duration ?? args.minutes ?? '1d', 1440) : 0;
    if (action === 'tempban' && !ms) return 'Not done: how long? (e.g. "3d")';
    const delSec = Math.max(0, Math.min(7, +(args.delete_days ?? (action === 'softban' ? 1 : 0)))) * 86400;
    const wait = needConfirm(ctx, 'moderate', args, `${action} ${names}${ms ? ` for ${fmtDur(ms)}` : ''}${delSec ? `, deleting their last ${delSec / 86400} day(s) of messages` : ''}${why ? ` (reason: ${why})` : ''}`); if (wait) return wait;
    if (ctx.dryRun) return `[dry run] ${action} ${names}.`;
    const ids = [];
    for (const m of members) {
      const verb = { kick: 'kicked from', ban: 'banned from', tempban: `banned for ${fmtDur(ms)} from`, softban: 'removed from' }[action];
      if (sendNote) await notify(m, `You were ${verb} **${g.name}**${why ? `: ${why}` : '.'}`);
      if (action === 'kick') await m.kick(reason);
      else await g.members.ban(m.id, { reason, deleteMessageSeconds: delSec });
      if (action === 'softban') await g.members.unban(m.id, `${reason} (softban)`);
      if (action === 'tempban') q("INSERT INTO timed_actions (due_at, kind, target, data) VALUES (?,?,?,?)").run(Date.now() + ms, 'unban', m.id, JSON.stringify({ name: m.user.username }));
      ids.push(record(ctx, 'moderate', action, m.id, { ...args, member: m.id, duration_ms: ms }, action === 'ban' || action === 'tempban' ? { member: m.id } : null, `${action} ${m.user.username}${ms ? ` ${fmtDur(ms)}` : ''}${why ? `: ${why}` : ''}`));
    }
    const done = { kick: 'Kicked', ban: 'Banned', tempban: `Banned for ${fmtDur(ms)} (auto-unban ${fmtTime(Date.now() + ms)})`, softban: 'Softbanned (messages cleared, they can rejoin)' }[action];
    return `${done}: ${names}. (${casesFor(ids)}admin action #${ids.join(', #')}${action === 'ban' || action === 'tempban' ? ', undo unbans' : ''})`;
  }
  return `Not done: unknown moderate action "${action}".`;
}

// Cases come from admin_actions automatically (see onRecord below).
const CASE_TYPES = new Set(['warn', 'timeout', 'untimeout', 'kick', 'ban', 'tempban', 'softban', 'unban']);

export async function infractions(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  if (action === 'escalation') {
    if (args.rules === undefined) {
      const r = json('escalation', []);
      return r.length ? `Escalation: ${r.map((x) => `${x.warns} warnings: ${x.action}${x.minutes ? ` ${fmtDur(x.minutes * 6e4)}` : ''}`).join('; ')}.` : 'No escalation set: warnings only add up.';
    }
    const rules = [].concat(args.rules || []).map((r) => ({ warns: Math.max(1, +r.warns || 0), action: ['timeout', 'kick'].includes(r.action) ? r.action : 'timeout', minutes: +r.minutes || (r.action === 'kick' ? 0 : 60) })).filter((r) => r.warns);
    if (ctx.dryRun) return `[dry run] Escalation set: ${JSON.stringify(rules)}.`;
    const before = json('escalation', []);
    setSetting('escalation', JSON.stringify(rules));
    return `Escalation ${rules.length ? `set: ${rules.map((x) => `${x.warns} warnings: ${x.action}${x.minutes && x.action === 'timeout' ? ` ${fmtDur(x.minutes * 6e4)}` : ''}`).join('; ')}` : 'cleared'}. (admin action #${record(ctx, 'infractions', 'escalation', '', args, { escalation: before }, 'escalation')}, undoable)`;
  }
  if (action === 'remove') {
    const c = q('SELECT * FROM mod_cases WHERE id = ?').get(+args.case_id);
    if (!c) return `No case #${args.case_id}.`;
    if (ctx.dryRun) return `[dry run] Removed case #${c.id}.`;
    q('UPDATE mod_cases SET active = 0 WHERE id = ?').run(c.id);
    return `Removed case #${c.id} (${c.type} on ${c.user_name}). (admin action #${record(ctx, 'infractions', 'remove', String(c.id), args, { case: c.id }, `removed case #${c.id}`)}, undoable)`;
  }
  const m = args.member ? await findMember(args.member, ctx) : null;
  if (args.member && !m) {
    // Banned or departed people still have history.
    const rows = q('SELECT * FROM mod_cases WHERE lower(user_name) = lower(?) ORDER BY id DESC LIMIT 25').all(String(args.member).replace(/^@/, ''));
    if (!rows.length) return `No member or case history for "${args.member}".`;
    return rows.map(fmtCase).join('\n');
  }
  if (action === 'clear') {
    if (!m) return 'Not done: whose warnings?';
    const n = q("SELECT COUNT(*) n FROM mod_cases WHERE user_id = ? AND type = 'warn' AND active = 1").get(m.id).n;
    if (!n) return `${m.displayName} has no active warnings.`;
    if (ctx.dryRun) return `[dry run] Cleared ${n} warnings.`;
    const ids = q("SELECT id FROM mod_cases WHERE user_id = ? AND type = 'warn' AND active = 1").all(m.id).map((r) => r.id);
    q(`UPDATE mod_cases SET active = 0 WHERE id IN (${ids.join(',')})`).run();
    return `Cleared ${n} warnings for ${m.displayName}. (admin action #${record(ctx, 'infractions', 'clear', m.id, args, { cases: ids }, `cleared ${n} warnings`)}, undoable)`;
  }
  if (action === 'note') {
    if (!m || !args.text) return 'Not done: who, and what note?';
    if (ctx.dryRun) return '[dry run] Note added.';
    const id = addCase(ctx, { user: m.user, type: 'note', reason: String(args.text) });
    return `Added note case #${id} on ${m.displayName}.`;
  }
  const rows = m ? q('SELECT * FROM mod_cases WHERE user_id = ? ORDER BY id DESC LIMIT 30').all(m.id) : q('SELECT * FROM mod_cases ORDER BY id DESC LIMIT ?').all(Math.min(+args.limit || 20, 50));
  if (!rows.length) return m ? `${m.displayName} has a clean record.` : 'No cases yet.';
  const warns = m ? rows.filter((r) => r.type === 'warn' && r.active).length : null;
  return `${m ? `${m.displayName}: ${warns} active warning(s), ${rows.length} case(s).\n` : ''}${rows.map(fmtCase).join('\n')}`;
}
const fmtCase = (c) => `case #${c.id} ${fmtTime(c.ts, true)} ${c.type}${c.duration_ms ? ` ${fmtDur(c.duration_ms)}` : ''} ${c.user_name} by ${c.mod_name}${c.reason ? `: ${truncate(c.reason, 120)}` : ''}${c.active ? '' : ' [removed]'}`;

// ---------- lockdown ----------

export async function lockdown(args, ctx) {
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action || 'lock').toLowerCase();
  const permErr = need(ctx, 'ManageChannels'); if (permErr) return permErr;
  const g = ctx.guild;
  const reason = reasonFor(ctx, args.reason || 'lockdown');
  if (action === 'status') {
    const r = q("SELECT * FROM admin_actions WHERE tool = 'lockdown' AND action = 'lock' AND undone_at IS NULL ORDER BY id DESC LIMIT 1").get();
    return r ? `Lockdown active since ${fmtTime(r.ts)} (admin action #${r.id}): ${r.result}.` : 'No lockdown active.';
  }
  if (action === 'unlock') {
    const r = q("SELECT * FROM admin_actions WHERE tool = 'lockdown' AND action = 'lock' AND undone_at IS NULL ORDER BY id DESC LIMIT 1").get();
    if (!r) return 'No lockdown to lift.';
    if (ctx.dryRun) return '[dry run] Lockdown lifted.';
    const res = await undoPlus(r, JSON.parse(r.before), ctx, reason);
    if (res !== true) return res;
    q('UPDATE admin_actions SET undone_at = ? WHERE id = ?').run(Date.now(), r.id);
    record(ctx, 'lockdown', 'unlock', String(r.id), args, null, `lifted lockdown #${r.id}`);
    return `Lockdown lifted: ${r.result.replace(/^locked/, 'unlocked')}.`;
  }
  const chans = [...g.channels.cache.values()].filter((c) => [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum].includes(c.type)
    && everyoneCanRead(c) && c.permissionsFor(g.roles.everyone)?.has(P.SendMessages) && c.permissionsFor(me(ctx))?.has(P.ManageChannels));
  if (!chans.length) return 'Nothing to lock: no public channel lets everyone post right now.';
  const wait = needConfirm(ctx, 'lockdown', args, `lock ${chans.length} public channels (${chans.slice(0, 10).map((c) => `#${c.name}`).join(', ')}${chans.length > 10 ? '…' : ''}) so only mods can post`); if (wait) return wait;
  if (ctx.dryRun) return `[dry run] Locked ${chans.length} channel${chans.length === 1 ? '' : 's'}.`;
  const snapOw = (c, id) => { const o = c.permissionOverwrites.cache.get(id); return o ? { allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() } : null; };
  const before = chans.map((c) => ({ id: c.id, everyone: snapOw(c, g.id), bot: snapOw(c, me(ctx).id) }));
  for (const c of chans) {
    await c.permissionOverwrites.edit(g.id, { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false, AddReactions: false }, { reason });
    await c.permissionOverwrites.edit(me(ctx).id, { SendMessages: true, ViewChannel: true }, { reason }).catch(() => {});
    if (args.notice) await c.send({ content: truncate(String(args.notice), 500), allowedMentions: { parse: [] } }).catch(() => {});
  }
  return `Locked ${chans.length} channel${chans.length === 1 ? '' : 's'}. (admin action #${record(ctx, 'lockdown', 'lock', '', args, { channels: before }, `locked ${chans.length} channels`)}; "lift the lockdown" or undo restores every channel exactly)`;
}

// ---------- Discord AutoMod ----------

const PRESETS = { profanity: KP.Profanity, sexual: KP.SexualContent, slurs: KP.Slurs };
const INVITE_RE = '(?:discord(?:app)?\\.com/invite|discord\\.gg|dsc\\.gg)/[\\w-]+';
const LINK_RE = 'https?://\\S+';
const TRIGGER_NAMES = { [TT.Keyword]: 'keyword', [TT.Spam]: 'spam', [TT.KeywordPreset]: 'preset', [TT.MentionSpam]: 'mention spam', [TT.MemberProfile]: 'member profile' };

function fmtRule(r, g) {
  const m = r.triggerMetadata || {};
  const what = [m.keywordFilter?.length && `words: ${m.keywordFilter.slice(0, 12).join(', ')}${m.keywordFilter.length > 12 ? '…' : ''}`, m.regexPatterns?.length && `patterns: ${m.regexPatterns.join(' | ')}`,
    m.presets?.length && `presets: ${m.presets.map((p) => Object.keys(PRESETS).find((k) => PRESETS[k] === p)).join(', ')}`, m.mentionTotalLimit && `max ${m.mentionTotalLimit} mentions`,
    m.allowList?.length && `allowed: ${m.allowList.slice(0, 8).join(', ')}`].filter(Boolean).join('; ');
  const acts = r.actions.map((a) => (a.type === AT.BlockMessage ? 'block' : a.type === AT.SendAlertMessage ? `alert <#${a.metadata.channelId}>` : a.type === AT.Timeout ? `timeout ${fmtDur(a.metadata.durationSeconds * 1000)}` : 'block interactions')).join(', ');
  return `- "${r.name}" <${r.id}> ${r.enabled ? 'ON' : 'off'}: ${TRIGGER_NAMES[r.triggerType] || r.triggerType}${what ? ` (${what})` : ''}; actions: ${acts}${r.exemptRoles.size ? `; exempt roles: ${[...r.exemptRoles.values()].map((x) => x.name).join(', ')}` : ''}${r.exemptChannels.size ? `; exempt channels: ${[...r.exemptChannels.values()].map((x) => `#${x.name}`).join(', ')}` : ''}`;
}

async function ruleSpec(args, ctx) {
  const type = String(args.type || 'keyword').toLowerCase();
  const triggerType = { keyword: TT.Keyword, words: TT.Keyword, regex: TT.Keyword, invites: TT.Keyword, links: TT.Keyword, preset: TT.KeywordPreset, spam: TT.Spam, mention_spam: TT.MentionSpam, mentions: TT.MentionSpam, profile: TT.MemberProfile }[type];
  if (!triggerType) throw new Error(`unknown type "${type}" (keyword, regex, invites, links, preset, spam, mention_spam, profile)`);
  const tm = {};
  if (triggerType === TT.Keyword || triggerType === TT.MemberProfile) {
    tm.keywordFilter = [].concat(args.keywords || []).map(String).slice(0, 1000);
    tm.regexPatterns = [...[].concat(args.regex || []).map(String), ...(type === 'invites' ? [INVITE_RE] : []), ...(type === 'links' ? [LINK_RE] : [])].slice(0, 10);
    tm.allowList = [].concat(args.allow || []).map(String).slice(0, 100);
    if (!tm.keywordFilter.length && !tm.regexPatterns.length) throw new Error('give keywords or regex');
  }
  if (triggerType === TT.KeywordPreset) {
    tm.presets = [].concat(args.presets || ['profanity', 'slurs', 'sexual']).map((p) => PRESETS[String(p).toLowerCase()]).filter(Boolean);
    tm.allowList = [].concat(args.allow || []).map(String).slice(0, 1000);
  }
  if (triggerType === TT.MentionSpam) { tm.mentionTotalLimit = Math.max(1, Math.min(50, +args.mention_limit || 5)); tm.mentionRaidProtectionEnabled = args.raid_protection !== false; }
  const actions = [];
  if (triggerType === TT.MemberProfile) actions.push({ type: AT.BlockMemberInteraction });
  else if (args.block !== false) actions.push({ type: AT.BlockMessage, metadata: args.custom_message ? { customMessage: truncate(String(args.custom_message), 150) } : {} });
  if (args.alert_channel) {
    const c = await findChannel(args.alert_channel, ctx, { categories: false, threads: false });
    if (!c || c.ambiguous) throw new Error(`no single channel "${args.alert_channel}"`);
    actions.push({ type: AT.SendAlertMessage, metadata: { channel: c.id } });
  }
  if (args.timeout && [TT.Keyword, TT.MentionSpam].includes(triggerType)) actions.push({ type: AT.Timeout, metadata: { durationSeconds: Math.min(2419200, Math.round(parseDuration(args.timeout, 10) / 1000)) } });
  const exemptRoles = [], exemptChannels = [];
  for (const r of [].concat(args.exempt_roles || [])) { const role = findRole(r, ctx); if (!role) throw new Error(`no role "${r}"`); exemptRoles.push(role.id); }
  for (const c of [].concat(args.exempt_channels || [])) { const ch = await findChannel(c, ctx, { threads: false }); if (!ch || ch.ambiguous) throw new Error(`no channel "${c}"`); exemptChannels.push(ch.id); }
  return { name: truncate(String(args.name || `${type} filter`), 100), eventType: triggerType === TT.MemberProfile ? ET.MemberUpdate : ET.MessageSend, triggerType, triggerMetadata: tm, actions, enabled: args.enabled !== false, exemptRoles, exemptChannels };
}

const ruleSnapshot = (r) => ({ name: r.name, enabled: r.enabled, triggerMetadata: r.triggerMetadata, actions: r.actions.map((a) => ({ type: a.type, metadata: { channel: a.metadata.channelId, durationSeconds: a.metadata.durationSeconds, customMessage: a.metadata.customMessage } })), exemptRoles: [...r.exemptRoles.keys()], exemptChannels: [...r.exemptChannels.keys()] });

export async function automod(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  const g = ctx.guild;
  const permErr = need(ctx, 'ManageGuild'); if (permErr) return permErr;
  const rules = await g.autoModerationRules.fetch();
  if (action === 'list') return rules.size ? `AutoMod rules (Discord enforces these itself, even when I'm offline):\n${[...rules.values()].map((r) => fmtRule(r, g)).join('\n')}` : 'No AutoMod rules yet. Common setup: spam filter, mention spam (5+ mentions), invite links blocked, profanity/slur preset, with alerts to a mod channel.';
  const cap = countAction(ctx); if (cap) return cap;
  const reason = reasonFor(ctx, args.reason);
  if (action === 'create') {
    let spec; try { spec = await ruleSpec(args, ctx); } catch (e) { return `Not done: ${e.message}.`; }
    if (ctx.dryRun) return `[dry run] Created AutoMod rule "${spec.name}".`;
    const r = await g.autoModerationRules.create({ ...spec, reason });
    return `Created AutoMod rule:\n${fmtRule(r, g)}\n(admin action #${record(ctx, 'automod', 'create', r.id, args, null, `created rule ${r.name}`)}, undo deletes it)`;
  }
  const r = rules.get(String(args.rule || '')) || [...rules.values()].find((x) => x.name.toLowerCase() === String(args.rule || '').toLowerCase()) || [...rules.values()].find((x) => x.name.toLowerCase().includes(String(args.rule || '~').toLowerCase()));
  if (!r) return `Not done: no rule "${args.rule}". Rules: ${[...rules.values()].map((x) => x.name).join(', ') || 'none'}.`;
  const before = ruleSnapshot(r);
  if (action === 'enable' || action === 'disable') {
    if (ctx.dryRun) return `[dry run] ${action}d "${r.name}".`;
    await r.setEnabled(action === 'enable', reason);
    return `${action === 'enable' ? 'Enabled' : 'Disabled'} "${r.name}". (admin action #${record(ctx, 'automod', action, r.id, args, before, `${action} ${r.name}`)}, undoable)`;
  }
  if (action === 'edit') {
    let spec; try { spec = await ruleSpec({ type: TRIGGER_NAMES[r.triggerType]?.replace(' ', '_'), name: r.name, keywords: r.triggerMetadata.keywordFilter, regex: r.triggerMetadata.regexPatterns, allow: r.triggerMetadata.allowList, ...args }, ctx); } catch (e) { return `Not done: ${e.message}.`; }
    const { eventType: _e, triggerType: _t, ...patch } = spec;
    if (ctx.dryRun) return `[dry run] Edited "${r.name}".`;
    const r2 = await r.edit({ ...patch, reason });
    return `Updated:\n${fmtRule(r2, g)}\n(admin action #${record(ctx, 'automod', 'edit', r.id, args, before, `edited ${r.name}`)}, undoable)`;
  }
  if (action === 'delete') {
    const wait = needConfirm(ctx, 'automod', args, `delete AutoMod rule "${r.name}"`); if (wait) return wait;
    if (ctx.dryRun) return `[dry run] Deleted "${r.name}".`;
    await r.delete(reason);
    return `Deleted AutoMod rule "${r.name}". (admin action #${record(ctx, 'automod', 'delete', r.id, args, { ...before, triggerType: r.triggerType, eventType: r.eventType }, `deleted rule ${r.name}`)}, undo recreates it)`;
  }
  return `Not done: unknown automod action "${action}".`;
}

// ---------- self-assign role panels (buttons / dropdown) ----------

function panelComponents(p) {
  const roles = JSON.parse(p.roles);
  if (p.style === 'menu') {
    const menu = new StringSelectMenuBuilder().setCustomId(`rps:${p.id}`).setPlaceholder(truncate(p.mode === 'single' ? 'Pick a role' : 'Pick your roles', 100))
      .setMinValues(0).setMaxValues(p.mode === 'single' ? 1 : roles.length)
      .addOptions(roles.map((r) => ({ label: truncate(r.label, 100), value: r.id, ...(r.description ? { description: truncate(r.description, 100) } : {}), ...(r.emoji ? { emoji: r.emoji } : {}) })));
    return [new ActionRowBuilder().addComponents(menu)];
  }
  const rows = [];
  for (let i = 0; i < roles.length; i += 5) rows.push(new ActionRowBuilder().addComponents(roles.slice(i, i + 5).map((r) => {
    const b = new ButtonBuilder().setCustomId(`rp:${p.id}:${r.id}`).setLabel(truncate(r.label, 80)).setStyle(ButtonStyle.Secondary);
    if (r.emoji) b.setEmoji(r.emoji);
    return b;
  })));
  return rows;
}
const panelEmbed = (p) => new EmbedBuilder().setTitle(truncate(p.title || 'Pick your roles', 256)).setDescription(truncate(p.description || (p.mode === 'single' ? 'Choose one. Pick another to switch.' : 'Click to add a role, click again to remove it.'), 4000)).setColor(0x5865f2);

export async function role_panel(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  const g = ctx.guild;
  if (action === 'list') {
    const rows = q('SELECT * FROM role_panels ORDER BY id').all();
    return rows.length ? rows.map((p) => `panel #${p.id} in <#${p.channel_id}> "${p.title}" (${p.mode}, ${p.style}): ${JSON.parse(p.roles).map((r) => r.label).join(', ')} https://discord.com/channels/${g.id}/${p.channel_id}/${p.message_id}`).join('\n') : 'No role panels yet.';
  }
  const cap = countAction(ctx); if (cap) return cap;
  const permErr = need(ctx, 'ManageRoles'); if (permErr) return permErr;
  const resolveRoles = (list) => {
    const out = [];
    for (const spec of [].concat(list || [])) {
      const name = typeof spec === 'string' ? spec : spec.role;
      const role = findRole(name, ctx);
      const blk = roleBlocker(role, ctx);
      if (blk) throw new Error(`${name}: ${blk}`);
      if (isPowerRole(role)) throw new Error(`"${role.name}" carries access or mod powers; not self-assignable`);
      out.push({ id: role.id, label: (typeof spec === 'object' && spec.label) || role.name, emoji: typeof spec === 'object' ? spec.emoji || null : null, description: typeof spec === 'object' ? spec.description || null : null });
    }
    return out;
  };
  if (action === 'create') {
    let roles; try { roles = resolveRoles(args.roles); } catch (e) { return `Not done: ${e.message}.`; }
    if (!roles.length || roles.length > 25) return 'Not done: a panel takes 1 to 25 roles.';
    const c = await findChannel(args.channel || 'here', ctx, { categories: false });
    if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
    const p = { title: args.title || 'Pick your roles', description: args.description || '', mode: args.mode === 'single' ? 'single' : 'multi', style: args.style === 'menu' || roles.length > 10 ? 'menu' : 'buttons', roles: JSON.stringify(roles) };
    if (ctx.dryRun) return `[dry run] Role panel in ${label(c)}: ${roles.map((r) => r.label).join(', ')}.`;
    const id = q('INSERT INTO role_panels (channel_id, title, description, mode, style, roles, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)').run(c.id, p.title, p.description, p.mode, p.style, p.roles, ctx.asker.id, Date.now()).lastInsertRowid;
    const msg = await c.send({ embeds: [panelEmbed(p)], components: panelComponents({ ...p, id }), allowedMentions: { parse: [] } });
    q('UPDATE role_panels SET message_id = ? WHERE id = ?').run(msg.id, id);
    return `Posted role panel #${id} in ${label(c)} (${p.mode === 'single' ? 'pick one' : 'pick any'}, ${p.style}): ${roles.map((r) => r.label).join(', ')}. ${msg.url} (admin action #${record(ctx, 'role_panel', 'create', String(id), args, null, `panel #${id}`)}, undo deletes it)`;
  }
  const p = q('SELECT * FROM role_panels WHERE id = ?').get(+args.panel) || q('SELECT * FROM role_panels ORDER BY id DESC LIMIT 1').get();
  if (!p) return 'Not done: no role panel yet.';
  const ch = await ctx.client.channels.fetch(p.channel_id).catch(() => null);
  const msg = ch ? await ch.messages.fetch(p.message_id).catch(() => null) : null;
  if (action === 'delete') {
    if (ctx.dryRun) return `[dry run] Deleted panel #${p.id}.`;
    await msg?.delete().catch(() => {});
    q('DELETE FROM role_panels WHERE id = ?').run(p.id);
    return `Deleted role panel #${p.id}. (admin action #${record(ctx, 'role_panel', 'delete', String(p.id), args, null, `deleted panel #${p.id}`)})`;
  }
  if (action === 'add_roles' || action === 'remove_roles' || action === 'edit') {
    let roles = JSON.parse(p.roles);
    try {
      if (action === 'add_roles') roles = [...roles, ...resolveRoles(args.roles).filter((r) => !roles.some((x) => x.id === r.id))];
      if (action === 'remove_roles') { const drop = new Set([].concat(args.roles || []).map((r) => findRole(typeof r === 'string' ? r : r.role, ctx)?.id)); roles = roles.filter((r) => !drop.has(r.id)); }
    } catch (e) { return `Not done: ${e.message}.`; }
    if (!roles.length || roles.length > 25) return 'Not done: a panel takes 1 to 25 roles.';
    const next = { ...p, roles: JSON.stringify(roles), title: args.title || p.title, description: args.description ?? p.description, mode: args.mode ? (args.mode === 'single' ? 'single' : 'multi') : p.mode, style: args.style || (roles.length > 10 ? 'menu' : p.style) };
    if (ctx.dryRun) return `[dry run] Panel #${p.id} now: ${roles.map((r) => r.label).join(', ')}.`;
    q('UPDATE role_panels SET roles = ?, title = ?, description = ?, mode = ?, style = ? WHERE id = ?').run(next.roles, next.title, next.description, next.mode, next.style, p.id);
    await msg?.edit({ embeds: [panelEmbed(next)], components: panelComponents(next) });
    return `Panel #${p.id} updated: ${roles.map((r) => r.label).join(', ')}.`;
  }
  return `Not done: unknown role_panel action "${action}".`;
}

async function onRoleComponent(i) {
  const [kind, pid, rid] = i.customId.split(':');
  const p = q('SELECT * FROM role_panels WHERE id = ?').get(+pid);
  if (!p) return i.reply({ content: 'This panel is gone.', ephemeral: true });
  const roles = JSON.parse(p.roles);
  const member = await i.guild.members.fetch(i.user.id);
  const ctx = { guild: i.guild };
  const ok = (id) => { const r = i.guild.roles.cache.get(id); return r && !roleBlocker(r, ctx) && !isPowerRole(r); };
  const why = 'Elon Musk bot: self-assign role panel';
  if (kind === 'rp') {
    if (!roles.some((r) => r.id === rid) || !ok(rid)) return i.reply({ content: "That role can't be self-assigned anymore.", ephemeral: true });
    const has = member.roles.cache.has(rid);
    if (has) await member.roles.remove(rid, why);
    else {
      if (p.mode === 'single') { const drop = roles.map((r) => r.id).filter((id) => id !== rid && member.roles.cache.has(id) && ok(id)); if (drop.length) await member.roles.remove(drop, why); }
      await member.roles.add(rid, why);
    }
    return i.reply({ content: `${has ? 'Removed' : 'Added'} **${i.guild.roles.cache.get(rid).name}**.`, ephemeral: true });
  }
  const want = new Set(i.values.filter((id) => roles.some((r) => r.id === id) && ok(id)));
  const add = [...want].filter((id) => !member.roles.cache.has(id));
  const rem = roles.map((r) => r.id).filter((id) => !want.has(id) && member.roles.cache.has(id) && ok(id));
  if (add.length) await member.roles.add(add, why);
  if (rem.length) await member.roles.remove(rem, why);
  return i.reply({ content: add.length || rem.length ? `${add.length ? `Added ${add.map((id) => `**${i.guild.roles.cache.get(id).name}**`).join(', ')}. ` : ''}${rem.length ? `Removed ${rem.map((id) => `**${i.guild.roles.cache.get(id).name}**`).join(', ')}.` : ''}` : 'No change.', ephemeral: true });
}

// ---------- logging ----------

const LOG_TYPES = ['messages', 'members', 'moderation', 'server'];

export async function logging(args, ctx) {
  const action = String(args.action || 'show').toLowerCase();
  const cur = json('logging', { channel: null, types: [] });
  if (action === 'show') return cur.channel ? `Logging to <#${cur.channel}>: ${cur.types.join(', ')}.` : 'Logging is off. Types: messages (edits and deletes), members (joins, leaves, nickname and role changes), moderation (every admin action, bans, timeouts), server (channels and roles created or deleted).';
  if (action === 'disable') {
    if (ctx.dryRun) return '[dry run] Logging off.';
    setSetting('logging', JSON.stringify({ ...cur, channel: null }));
    return `Logging off. (admin action #${record(ctx, 'logging', 'disable', '', args, { logging: cur }, 'logging off')}, undoable)`;
  }
  const c = await findChannel(args.channel, ctx, { categories: false, threads: false });
  if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
  if (everyoneCanRead(c)) return `Not done: ${label(c)} is public. Logs show deleted messages and mod actions, so pick (or create) a staff-only channel.`;
  if (!c.permissionsFor(me(ctx))?.has(P.SendMessages)) return `Not done: I can't post in ${label(c)}.`;
  const types = [].concat(args.types || LOG_TYPES).map(String).filter((t) => LOG_TYPES.includes(t));
  if (ctx.dryRun) return `[dry run] Logging ${types.join(', ')} to ${label(c)}.`;
  setSetting('logging', JSON.stringify({ channel: c.id, types }));
  return `Logging ${types.join(', ')} to ${label(c)}. Deleted-message text only shows when everyone who reads ${label(c)} could already read the source channel. (admin action #${record(ctx, 'logging', 'set', c.id, args, { logging: cur }, `logging to #${c.name}`)}, undoable)`;
}

let logClient = null;
async function postLog(type, build) {
  const cfgL = json('logging', null);
  if (!logClient || !cfgL?.channel || !cfgL.types?.includes(type)) return;
  const ch = await logClient.channels.fetch(cfgL.channel).catch(() => null);
  if (!ch) return;
  const logPlace = await placeFor(ch).catch(() => null);
  const canShow = (channel) => { const b = baseOf(channel); return !!b && !cfg.execChannelIds.has(b.id) && channel.type !== ChannelType.PrivateThread && !!logPlace?.allowed?.has(b.id); };
  const e = await build(canShow);
  if (!e) return;
  await ch.send({ embeds: [e.setTimestamp(new Date())], allowedMentions: { parse: [] } }).catch(() => {});
}

function attachLogging(client) {
  logClient = client;
  const ours = (g) => g?.id === cfg.guildId;
  client.prependListener(Events.MessageDelete, (m) => { if (!ours(m.guild)) return; const row = q('SELECT author_id, author_name, author_bot, content FROM messages WHERE id = ?').get(m.id); postLog('messages', (canShow) => {
    const author = m.author || (row && { id: row.author_id, username: row.author_name, bot: !!row.author_bot });
    if (author?.bot) return null;
    const text = m.content ?? row?.content;
    const shown = canShow(m.channel);
    return new EmbedBuilder().setColor(0xed4245).setTitle('Message deleted').setDescription(`${author ? `<@${author.id}> (${author.username})` : 'Unknown author'} in <#${m.channelId}>\n${shown ? truncate(text || '[no text: attachment or not cached]', 1800) : '[text hidden: not everyone here can read that channel]'}`);
  }); });
  client.on(Events.MessageBulkDelete, (msgs, channel) => ours(channel.guild) && postLog('messages', () => new EmbedBuilder().setColor(0xed4245).setTitle('Messages bulk-deleted').setDescription(`${msgs.size} messages in <#${channel.id}>`)));
  client.on(Events.MessageUpdate, (o, n) => ours(n.guild) && !n.author?.bot && o.content !== null && o.content !== n.content && postLog('messages', (canShow) => (canShow(n.channel)
    ? new EmbedBuilder().setColor(0xfee75c).setTitle('Message edited').setDescription(`<@${n.author.id}> in <#${n.channelId}> [jump](${n.url})\n**Before:** ${truncate(o.content || '', 900)}\n**After:** ${truncate(n.content || '', 900)}`)
    : new EmbedBuilder().setColor(0xfee75c).setTitle('Message edited').setDescription(`<@${n.author.id}> in <#${n.channelId}> [text hidden]`))));
  client.on(Events.GuildMemberAdd, (m) => ours(m.guild) && postLog('members', () => new EmbedBuilder().setColor(0x57f287).setTitle('Member joined').setDescription(`<@${m.id}> (${m.user.username}), account created ${fmtTime(m.user.createdTimestamp, true)}${Date.now() - m.user.createdTimestamp < 7 * 864e5 ? ' ⚠️ new account' : ''}. Members: ${m.guild.memberCount}`)));
  client.on(Events.GuildMemberRemove, (m) => ours(m.guild) && postLog('members', () => new EmbedBuilder().setColor(0x99aab5).setTitle('Member left').setDescription(`<@${m.id}> (${m.user?.username}), joined ${m.joinedTimestamp ? fmtTime(m.joinedTimestamp, true) : '?'}${m.roles?.cache?.size > 1 ? `; roles: ${[...m.roles.cache.values()].filter((r) => r.id !== m.guild.id).map((r) => r.name).join(', ')}` : ''}`)));
  client.on(Events.GuildMemberUpdate, (o, n) => {
    if (!ours(n.guild) || o.partial) return;
    const added = n.roles.cache.filter((r) => !o.roles.cache.has(r.id)), removed = o.roles.cache.filter((r) => !n.roles.cache.has(r.id));
    const bits = [];
    if (o.nickname !== n.nickname) bits.push(`nickname: ${o.nickname || '(none)'} → ${n.nickname || '(none)'}`);
    if (added.size) bits.push(`roles added: ${added.map((r) => r.name).join(', ')}`);
    if (removed.size) bits.push(`roles removed: ${removed.map((r) => r.name).join(', ')}`);
    if (o.communicationDisabledUntilTimestamp !== n.communicationDisabledUntilTimestamp) bits.push(n.isCommunicationDisabled() ? `timed out until ${fmtTime(n.communicationDisabledUntilTimestamp)}` : 'timeout removed');
    if (bits.length) postLog('members', () => new EmbedBuilder().setColor(0x5865f2).setTitle('Member updated').setDescription(`<@${n.id}> (${n.user.username})\n${bits.join('\n')}`));
  });
  client.on(Events.GuildBanAdd, (b) => ours(b.guild) && postLog('moderation', () => new EmbedBuilder().setColor(0xed4245).setTitle('Member banned').setDescription(`${b.user.username} (<@${b.user.id}>)${b.reason ? `\nReason: ${truncate(b.reason, 500)}` : ''}`)));
  client.on(Events.GuildBanRemove, (b) => ours(b.guild) && postLog('moderation', () => new EmbedBuilder().setColor(0x57f287).setTitle('Member unbanned').setDescription(`${b.user.username} (<@${b.user.id}>)`)));
  client.on(Events.ChannelCreate, (c) => ours(c.guild) && postLog('server', (canShow) => new EmbedBuilder().setColor(0x57f287).setTitle('Channel created').setDescription(canShow(c) || everyoneCanRead(c) ? `${label(c)}` : 'a private channel')));
  client.on(Events.ChannelDelete, (c) => ours(c.guild) && postLog('server', () => new EmbedBuilder().setColor(0xed4245).setTitle('Channel deleted').setDescription(everyoneCanRead(c) ? `#${c.name}` : 'a private channel')));
  client.on(Events.GuildRoleCreate, (r) => ours(r.guild) && postLog('server', () => new EmbedBuilder().setColor(0x57f287).setTitle('Role created').setDescription(r.name)));
  client.on(Events.GuildRoleDelete, (r) => ours(r.guild) && postLog('server', () => new EmbedBuilder().setColor(0xed4245).setTitle('Role deleted').setDescription(r.name)));
}

// Every admin action becomes a mod-log entry, and moderation actions become cases.
hooks.onRecord = (ctx, rec) => {
  if (rec.tool === 'moderate' && CASE_TYPES.has(rec.action) && /^\d{15,}$/.test(rec.target)) {
    const user = ctx.guild?.members?.cache?.get(rec.target)?.user || ctx.client?.users?.cache?.get(rec.target) || { id: rec.target, username: rec.result.split(' ')[1] || rec.target };
    addCase(ctx, { user, type: rec.action, reason: rec.params.reason, duration: rec.params.duration_ms || null, actionId: rec.id });
  }
  if (rec.tool === 'admin_log' && rec.action === 'undo') {
    const orig = q('SELECT * FROM admin_actions WHERE id = ?').get(+rec.target);
    if (orig?.tool === 'moderate' && CASE_TYPES.has(orig.action)) q('UPDATE mod_cases SET active = 0 WHERE admin_action_id = ?').run(orig.id);
  }
  if (ctx.dryRun) return;
  postLog('moderation', () => new EmbedBuilder().setColor(0xeb459e).setTitle(`Admin action #${rec.id}: ${rec.tool}.${rec.action}`).setDescription(`By ${ctx.asker?.name || 'auto'}${ctx.channelId ? ` in <#${ctx.channelId}>` : ''}\n${truncate(rec.result, 1500)}`)).catch(() => {});
};

// ---------- announcements, embeds, polls ----------

export async function announce(args, ctx) {
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action || 'send').toLowerCase();
  const mentionIds = (t) => [...new Set([...String(t || '').matchAll(/<@!?(\d{15,})>/g)].map((x) => x[1]))];
  const mkEmbed = (e) => {
    if (!e) return null;
    const b = new EmbedBuilder();
    if (e.title) b.setTitle(truncate(e.title, 256));
    if (e.description) b.setDescription(truncate(e.description, 4000));
    b.setColor(/^#?[0-9a-f]{6}$/i.test(e.color || '') ? parseInt(e.color.replace('#', ''), 16) : 0x5865f2);
    if (e.url) b.setURL(e.url);
    if (e.image_url) b.setImage(e.image_url);
    if (e.thumbnail_url) b.setThumbnail(e.thumbnail_url);
    if (e.footer) b.setFooter({ text: truncate(e.footer, 2048) });
    for (const f of [].concat(e.fields || []).slice(0, 25)) b.addFields({ name: truncate(String(f.name || '\u200b'), 256), value: truncate(String(f.value || '\u200b'), 1024), inline: !!f.inline });
    return b;
  };
  if (action === 'send') {
    const c = await findChannel(args.channel || 'here', ctx, { categories: false });
    if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
    if (!c.permissionsFor(me(ctx))?.has(c.isThread?.() ? P.SendMessagesInThreads : P.SendMessages)) return `Not done: I can't post in ${label(c)}.`;
    const payload = { allowedMentions: { parse: [], users: mentionIds(`${args.text} ${args.embed?.description || ''}`) } };
    if (args.text) payload.content = truncate(String(args.text), 2000);
    const e = mkEmbed(args.embed); if (e) payload.embeds = [e];
    if (args.poll) {
      const answers = [].concat(args.poll.answers || []).map(String).filter(Boolean).slice(0, 10);
      if (!args.poll.question || answers.length < 2) return 'Not done: a poll needs a question and 2 to 10 answers.';
      payload.poll = { question: { text: truncate(String(args.poll.question), 300) }, answers: answers.map((a) => ({ text: truncate(a, 55) })), duration: Math.max(1, Math.min(768, Math.round(+args.poll.duration_hours || 24))), allowMultiselect: !!args.poll.multi };
    }
    if (!payload.content && !payload.embeds && !payload.poll) return 'Not done: nothing to post.';
    if (ctx.dryRun) return `[dry run] Posted in ${label(c)}${payload.poll ? ' (poll)' : ''}.`;
    const msg = await c.send(payload);
    if (args.publish && c.type === ChannelType.GuildAnnouncement) await msg.crosspost().catch(() => {});
    if (args.pin) await msg.pin().catch(() => {});
    return `Posted in ${label(c)}${payload.poll ? ' (poll)' : ''}${args.pin ? ', pinned' : ''}: ${msg.url} (admin action #${record(ctx, 'announce', 'send', msg.id, { channel: c.id }, { channel: c.id }, `posted in #${c.name}`)}, undo deletes it). @everyone and role pings stay off.`;
  }
  const ids = linkIds(args.message);
  if (!ids) return 'Not done: pass the message link.';
  const c = await ctx.client.channels.fetch(ids[1]).catch(() => null);
  const msg = c ? await c.messages.fetch(ids[2]).catch(() => null) : null;
  if (!msg) return "Not done: I can't open that message.";
  if (msg.author.id !== me(ctx).id) return 'Not done: I can only edit or delete my own messages (use moderate delete_message for others).';
  if (action === 'edit') {
    const patch = {};
    if (args.text !== undefined) patch.content = truncate(String(args.text), 2000) || null;
    const e = mkEmbed(args.embed); if (e) patch.embeds = [e];
    if (!Object.keys(patch).length) return 'Not done: nothing to change.';
    if (ctx.dryRun) return '[dry run] Edited.';
    const before = { content: msg.content };
    await msg.edit({ ...patch, allowedMentions: { parse: [], users: mentionIds(args.text) } });
    return `Edited ${msg.url}. (admin action #${record(ctx, 'announce', 'edit', msg.id, { channel: c.id }, { ...before, channel: c.id }, 'edited message')}, undoable)`;
  }
  if (action === 'delete') { if (ctx.dryRun) return '[dry run] Deleted.'; await msg.delete(); return `Deleted my message in ${label(c)}.`; }
  if (action === 'publish') { if (c.type !== ChannelType.GuildAnnouncement) return 'Not done: only announcement channels publish to followers.'; if (ctx.dryRun) return '[dry run] Published.'; await msg.crosspost(); return 'Published to following servers.'; }
  if (action === 'end_poll') { if (!msg.poll) return 'Not done: that message has no poll.'; if (ctx.dryRun) return '[dry run] Poll ended.'; await msg.poll.end(); return 'Poll ended.'; }
  return `Not done: unknown announce action "${action}".`;
}

// ---------- scheduled events ----------

export async function manage_event(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  const g = ctx.guild;
  const evs = await g.scheduledEvents.fetch({ withUserCount: true });
  if (action === 'list') return evs.size ? [...evs.values()].sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp).map((e) => `- "${e.name}" <${e.id}> ${['', 'scheduled', 'live', 'ended', 'canceled'][e.status]} ${fmtTime(e.scheduledStartTimestamp, true)}${e.scheduledEndTimestamp ? ` to ${fmtTime(e.scheduledEndTimestamp)}` : ''}, ${e.entityMetadata?.location || (e.channel ? label(e.channel) : '')}, ${e.userCount ?? 0} interested ${e.url}`).join('\n') : 'No scheduled events in the Events tab.';
  const cap = countAction(ctx); if (cap) return cap;
  const permErr = need(ctx, 'ManageEvents'); if (permErr) return permErr;
  const reason = reasonFor(ctx, args.reason);
  const when = (s) => (s ? parseWhen(s) : null);
  async function where() {
    if (args.voice_channel) {
      const c = await findChannel(args.voice_channel, ctx, { threads: false });
      if (!c || c.ambiguous || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type)) throw new Error(`no voice or stage channel "${args.voice_channel}"`);
      return { entityType: c.type === ChannelType.GuildStageVoice ? EVT.StageInstance : EVT.Voice, channel: c.id };
    }
    return { entityType: EVT.External, entityMetadata: { location: truncate(String(args.location || 'TBD'), 100) } };
  }
  if (action === 'create') {
    const start = when(args.start);
    if (!args.name || !start) return 'Not done: an event needs a name and a start time (ISO with offset, e.g. 2026-12-12T19:00:00-06:00).';
    if (start < Date.now()) return `Not done: ${fmtTime(start, true)} is in the past.`;
    const end = when(args.end) || start + 2 * 3600e3;
    let loc; try { loc = await where(); } catch (e) { return `Not done: ${e.message}.`; }
    if (ctx.dryRun) return `[dry run] Created event "${args.name}" ${fmtTime(start, true)}.`;
    const e = await g.scheduledEvents.create({ name: truncate(String(args.name), 100), scheduledStartTime: new Date(start), scheduledEndTime: new Date(end), privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly, description: args.description ? truncate(String(args.description), 1000) : undefined, image: args.image_url || undefined, ...loc, reason });
    return `Created event "${e.name}" for ${fmtTime(start, true)} to ${fmtTime(end)} (${loc.entityMetadata?.location || label(g.channels.cache.get(loc.channel))}): ${e.url} (admin action #${record(ctx, 'manage_event', 'create', e.id, args, null, `created event ${e.name}`)}, undo deletes it)`;
  }
  const e = evs.get(String(args.event || '')) || [...evs.values()].find((x) => x.name.toLowerCase().includes(String(args.event || '~').toLowerCase()));
  if (!e) return `Not done: no event "${args.event}".`;
  if (action === 'edit') {
    const patch = {};
    if (args.name) patch.name = truncate(String(args.name), 100);
    if (args.start) patch.scheduledStartTime = new Date(when(args.start));
    if (args.end) patch.scheduledEndTime = new Date(when(args.end));
    if (args.description !== undefined) patch.description = truncate(String(args.description), 1000);
    if (args.location || args.voice_channel) { try { Object.assign(patch, await where()); } catch (er) { return `Not done: ${er.message}.`; } }
    if (!Object.keys(patch).length) return 'Not done: nothing to change.';
    if (ctx.dryRun) return '[dry run] Event edited.';
    const before = { name: e.name, scheduledStartTime: e.scheduledStartTimestamp, scheduledEndTime: e.scheduledEndTimestamp, description: e.description };
    await e.edit({ ...patch, reason });
    return `Updated "${e.name}". (admin action #${record(ctx, 'manage_event', 'edit', e.id, args, before, `edited event ${e.name}`)}, undoable)`;
  }
  if (action === 'start' || action === 'end' || action === 'cancel') {
    if (ctx.dryRun) return `[dry run] ${action} "${e.name}".`;
    await e.setStatus({ start: GuildScheduledEventStatus.Active, end: GuildScheduledEventStatus.Completed, cancel: GuildScheduledEventStatus.Canceled }[action], reason);
    return `${{ start: 'Started', end: 'Ended', cancel: 'Canceled' }[action]} "${e.name}". (admin action #${record(ctx, 'manage_event', action, e.id, args, null, `${action} ${e.name}`)})`;
  }
  if (action === 'delete') { if (ctx.dryRun) return '[dry run] Deleted.'; await e.delete(); return `Deleted event "${e.name}". (admin action #${record(ctx, 'manage_event', 'delete', e.id, args, null, `deleted event ${e.name}`)})`; }
  return `Not done: unknown manage_event action "${action}".`;
}

// ---------- invites ----------

export async function manage_invite(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  const g = ctx.guild;
  if (action === 'list') {
    const permErr = need(ctx, 'ManageGuild'); if (permErr) return permErr;
    const inv = await g.invites.fetch();
    return inv.size ? [...inv.values()].sort((a, b) => (b.uses || 0) - (a.uses || 0)).map((i) => `- ${i.code} → #${i.channel?.name}: ${i.uses ?? 0}${i.maxUses ? `/${i.maxUses}` : ''} uses, by ${i.inviter?.username || '?'}, ${i.expiresTimestamp ? `expires ${fmtTime(i.expiresTimestamp)}` : 'never expires'}${i.temporary ? ', temporary' : ''}`).join('\n') : 'No active invites.';
  }
  const cap = countAction(ctx); if (cap) return cap;
  if (action === 'create') {
    const c = await findChannel(args.channel || 'here', ctx, { categories: false, threads: false });
    if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
    const permErr = need(ctx, 'CreateInstantInvite', c); if (permErr) return permErr;
    const maxAge = args.expires_hours === 0 || args.expires_hours === '0' ? 0 : Math.round((parseDuration(args.expires_hours !== undefined ? `${args.expires_hours}h` : '7d') || 0) / 1000);
    if (ctx.dryRun) return `[dry run] Invite to ${label(c)}.`;
    const inv = await c.createInvite({ maxAge: Math.min(maxAge, 604800), maxUses: Math.max(0, +args.max_uses || 0), temporary: !!args.temporary, unique: true, reason: reasonFor(ctx, args.reason) });
    return `Invite: ${inv.url} (to ${label(c)}, ${inv.maxUses ? `${inv.maxUses} uses` : 'unlimited uses'}, ${inv.maxAge ? `expires in ${fmtDur(inv.maxAge * 1000)}` : 'never expires'}). (admin action #${record(ctx, 'manage_invite', 'create', inv.code, args, null, `invite ${inv.code}`)}, undo deletes it)`;
  }
  if (action === 'delete') {
    const permErr = need(ctx, 'ManageGuild'); if (permErr) return permErr;
    const code = String(args.code || '').replace(/^.*\//, '');
    if (ctx.dryRun) return '[dry run] Invite deleted.';
    await g.invites.delete(code, reasonFor(ctx, args.reason));
    return `Deleted invite ${code}. (admin action #${record(ctx, 'manage_invite', 'delete', code, args, null, `deleted invite ${code}`)})`;
  }
  return `Not done: unknown manage_invite action "${action}".`;
}

// ---------- emoji and stickers ----------

export async function manage_emoji(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  const g = ctx.guild;
  if (action === 'list') {
    const em = await g.emojis.fetch(); const st = await g.stickers.fetch().catch(() => new Map());
    return `Emoji (${em.size}): ${[...em.values()].map((e) => `${e} :${e.name}:`).join(' ') || 'none'}\nStickers (${st.size}): ${[...st.values()].map((s) => s.name).join(', ') || 'none'}`;
  }
  const cap = countAction(ctx); if (cap) return cap;
  const permErr = need(ctx, 'ManageGuildExpressions'); if (permErr) return permErr;
  const reason = reasonFor(ctx, args.reason);
  if (action === 'add') {
    let url = args.image_url;
    if (!url || /^attach/i.test(url)) {
      const trig = ctx.triggerMessageId ? await (await ctx.client.channels.fetch(ctx.channelId)).messages.fetch(ctx.triggerMessageId).catch(() => null) : null;
      url = [...(trig?.attachments?.values() || [])].find((a) => /^image\//.test(a.contentType || ''))?.url;
      if (!url) return 'Not done: attach an image or give an image URL.';
    }
    const name = String(args.name || 'emoji').replace(/[^\w]/g, '_').slice(0, 32).padEnd(2, '_');
    if (ctx.dryRun) return `[dry run] Added :${name}:.`;
    const e = await g.emojis.create({ attachment: url, name, reason });
    return `Added ${e} :${e.name}:. (admin action #${record(ctx, 'manage_emoji', 'add', e.id, args, null, `added emoji ${e.name}`)}, undo removes it)`;
  }
  const e = g.emojis.cache.find((x) => x.name.toLowerCase() === String(args.emoji || '').replace(/:/g, '').toLowerCase() || x.id === String(args.emoji || '').match(/(\d{15,})/)?.[1]);
  if (!e) return `Not done: no emoji "${args.emoji}".`;
  if (action === 'rename') {
    if (ctx.dryRun) return '[dry run] Renamed.';
    const before = { name: e.name };
    await e.edit({ name: String(args.name).replace(/[^\w]/g, '_').slice(0, 32), reason });
    return `Renamed to :${e.name}:. (admin action #${record(ctx, 'manage_emoji', 'rename', e.id, args, before, 'renamed emoji')}, undoable)`;
  }
  if (action === 'delete') {
    const wait = needConfirm(ctx, 'manage_emoji', args, `delete emoji :${e.name}:`); if (wait) return wait;
    if (ctx.dryRun) return '[dry run] Deleted.';
    await e.delete(reason);
    return `Deleted :${e.name}:.`;
  }
  return `Not done: unknown manage_emoji action "${action}".`;
}

// ---------- giveaways ----------

const gwButton = (id, n, ended = false) => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`gw:${id}`).setLabel(ended ? `Ended (${n} entries)` : `Enter (${n})`).setEmoji('🎉').setStyle(ended ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(ended));
const gwEmbed = (gw, extra = '') => new EmbedBuilder().setTitle(`🎉 ${truncate(gw.prize, 240)}`).setColor(0xf1c40f)
  .setDescription(`${gw.status === 'running' ? `Ends <t:${Math.floor(gw.ends_at / 1000)}:R> (<t:${Math.floor(gw.ends_at / 1000)}:f>)` : `Ended <t:${Math.floor(gw.ends_at / 1000)}:f>`}\nWinners: ${gw.winners}${gw.required_role ? `\nRequires <@&${gw.required_role}>` : ''}\nHosted by <@${gw.host_id}>${extra ? `\n\n${extra}` : ''}`);

export async function giveaway(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  if (action === 'list') {
    const rows = q("SELECT g.*, (SELECT COUNT(*) FROM giveaway_entries e WHERE e.giveaway_id = g.id) n FROM giveaways g ORDER BY id DESC LIMIT 10").all();
    return rows.length ? rows.map((r) => `giveaway #${r.id} "${r.prize}" in <#${r.channel_id}>: ${r.status}, ${r.n} entries, ${r.status === 'running' ? `ends ${fmtTime(r.ends_at)}` : r.winner_ids ? `winners ${JSON.parse(r.winner_ids).map((w) => `<@${w}>`).join(' ')}` : ''}`).join('\n') : 'No giveaways yet.';
  }
  const cap = countAction(ctx); if (cap) return cap;
  if (action === 'start') {
    const c = await findChannel(args.channel || 'here', ctx, { categories: false });
    if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
    const ms = args.ends_at ? parseWhen(args.ends_at) - Date.now() : parseDuration(args.duration || '1d');
    if (!args.prize || !ms || ms < 60_000) return 'Not done: needs a prize and a duration of at least a minute.';
    const role = args.required_role ? findRole(args.required_role, ctx) : null;
    if (args.required_role && !role) return `Not done: no role "${args.required_role}".`;
    const gw = { prize: String(args.prize), winners: Math.max(1, Math.min(20, +args.winners || 1)), ends_at: Date.now() + ms, required_role: role?.id || null, host_id: ctx.asker.id, status: 'running' };
    if (ctx.dryRun) return `[dry run] Giveaway "${gw.prize}" in ${label(c)} until ${fmtTime(gw.ends_at)}.`;
    const id = q('INSERT INTO giveaways (channel_id, prize, winners, ends_at, required_role, host_id, status, created_at) VALUES (?,?,?,?,?,?,?,?)').run(c.id, gw.prize, gw.winners, gw.ends_at, gw.required_role, gw.host_id, 'running', Date.now()).lastInsertRowid;
    const msg = await c.send({ embeds: [gwEmbed({ ...gw, id })], components: [gwButton(id, 0)], allowedMentions: { parse: [] } });
    q('UPDATE giveaways SET message_id = ? WHERE id = ?').run(msg.id, id);
    return `Giveaway #${id} live in ${label(c)}: "${gw.prize}", ${gw.winners} winner(s), ends ${fmtTime(gw.ends_at)}. ${msg.url}`;
  }
  const gw = q('SELECT * FROM giveaways WHERE id = ?').get(+args.giveaway) || q("SELECT * FROM giveaways ORDER BY id DESC LIMIT 1").get();
  if (!gw) return 'Not done: no giveaway.';
  if (action === 'end') { if (gw.status !== 'running') return `#${gw.id} already ${gw.status}.`; if (ctx.dryRun) return '[dry run] Ended.'; return drawGiveaway(ctx.client, gw.id); }
  if (action === 'reroll') { if (gw.status !== 'ended') return `#${gw.id} hasn't ended.`; if (ctx.dryRun) return '[dry run] Rerolled.'; return drawGiveaway(ctx.client, gw.id, { reroll: true, count: +args.winners || 1 }); }
  if (action === 'cancel') {
    if (ctx.dryRun) return '[dry run] Canceled.';
    q("UPDATE giveaways SET status = 'canceled' WHERE id = ?").run(gw.id);
    const ch = await ctx.client.channels.fetch(gw.channel_id).catch(() => null);
    const msg = ch ? await ch.messages.fetch(gw.message_id).catch(() => null) : null;
    await msg?.edit({ embeds: [gwEmbed({ ...gw, status: 'canceled' }, 'Canceled.')], components: [gwButton(gw.id, 0, true)] }).catch(() => {});
    return `Canceled giveaway #${gw.id}.`;
  }
  return `Not done: unknown giveaway action "${action}".`;
}

async function drawGiveaway(client, id, { reroll = false, count = null } = {}) {
  const gw = q('SELECT * FROM giveaways WHERE id = ?').get(id);
  const ch = await client.channels.fetch(gw.channel_id).catch(() => null);
  if (!ch) { q("UPDATE giveaways SET status = 'ended' WHERE id = ?").run(id); return 'Channel is gone.'; }
  const prev = new Set(JSON.parse(gw.winner_ids || '[]'));
  const pool = [];
  for (const e of q('SELECT user_id FROM giveaway_entries WHERE giveaway_id = ?').all(id)) {
    if (reroll && prev.has(e.user_id)) continue;
    const m = await ch.guild.members.fetch(e.user_id).catch(() => null);
    if (m && (!gw.required_role || m.roles.cache.has(gw.required_role))) pool.push(m.id);
  }
  const n = Math.min(count || gw.winners, pool.length);
  const winners = [];
  while (winners.length < n) { const k = Math.floor(Math.random() * pool.length); winners.push(pool.splice(k, 1)[0]); }
  const total = q('SELECT COUNT(*) n FROM giveaway_entries WHERE giveaway_id = ?').get(id).n;
  q("UPDATE giveaways SET status = 'ended', winner_ids = ? WHERE id = ?").run(JSON.stringify(reroll ? [...prev, ...winners] : winners), id);
  const msg = await ch.messages.fetch(gw.message_id).catch(() => null);
  await msg?.edit({ embeds: [gwEmbed({ ...gw, status: 'ended' }, winners.length ? `Winner${winners.length > 1 ? 's' : ''}: ${winners.map((w) => `<@${w}>`).join(', ')}` : 'No valid entries.')], components: [gwButton(id, total, true)] }).catch(() => {});
  const text = winners.length ? `🎉 ${reroll ? 'New winner' : 'Congrats'} ${winners.map((w) => `<@${w}>`).join(', ')}! You won **${gw.prize}**.` : `Giveaway for **${gw.prize}** ended with no valid entries.`;
  await ch.send({ content: text, allowedMentions: { users: winners }, ...(msg ? { reply: { messageReference: msg.id, failIfNotExists: false } } : {}) }).catch(() => {});
  return `${reroll ? 'Rerolled' : 'Ended'} giveaway #${id}: ${winners.length ? winners.map((w) => `<@${w}>`).join(', ') : 'no valid entries'} (${total} entries).`;
}

async function onGiveawayButton(i) {
  const id = +i.customId.split(':')[1];
  const gw = q('SELECT * FROM giveaways WHERE id = ?').get(id);
  if (!gw || gw.status !== 'running' || gw.ends_at < Date.now()) return i.reply({ content: 'This giveaway is over.', ephemeral: true });
  if (gw.required_role && !i.member.roles.cache.has(gw.required_role)) return i.reply({ content: `You need the <@&${gw.required_role}> role to enter.`, ephemeral: true, allowedMentions: { parse: [] } });
  const had = q('SELECT 1 FROM giveaway_entries WHERE giveaway_id = ? AND user_id = ?').get(id, i.user.id);
  if (had) q('DELETE FROM giveaway_entries WHERE giveaway_id = ? AND user_id = ?').run(id, i.user.id);
  else q('INSERT INTO giveaway_entries (giveaway_id, user_id, ts) VALUES (?,?,?)').run(id, i.user.id, Date.now());
  const n = q('SELECT COUNT(*) n FROM giveaway_entries WHERE giveaway_id = ?').get(id).n;
  await i.update({ components: [gwButton(id, n)] }).catch(() => {});
  await i.followUp({ content: had ? 'You left the giveaway.' : "You're in. Click again to leave.", ephemeral: true }).catch(() => {});
}

// ---------- tickets ----------

export async function tickets(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  if (action === 'list') {
    const open = q("SELECT * FROM tickets WHERE status = 'open' ORDER BY opened_at").all();
    const panels = q('SELECT * FROM ticket_panels').all();
    return `${panels.length ? panels.map((p) => `panel #${p.id} in <#${p.channel_id}> "${p.title}"`).join('\n') : 'No ticket panels.'}\n${open.length ? `Open tickets: ${open.map((t) => `<#${t.thread_id}> by <@${t.user_id}> since ${fmtTime(t.opened_at)}`).join('; ')}` : 'No open tickets.'}`;
  }
  const cap = countAction(ctx); if (cap) return cap;
  if (action === 'create_panel') {
    const c = await findChannel(args.channel || 'here', ctx, { categories: false, threads: false });
    if (!c || c.ambiguous || c.type !== ChannelType.GuildText) return `Not done: tickets need a regular text channel ("${args.channel}").`;
    for (const f of ['CreatePrivateThreads', 'SendMessagesInThreads', 'ManageThreads']) { const e = need(ctx, f, c); if (e) return e; }
    const staff = [].concat(args.staff_roles || []).map((r) => findRole(r, ctx)).filter(Boolean);
    if (ctx.dryRun) return `[dry run] Ticket panel in ${label(c)}.`;
    const id = q('INSERT INTO ticket_panels (channel_id, title, staff_roles, created_by, created_at) VALUES (?,?,?,?,?)').run(c.id, String(args.title || 'Need something from the team?'), JSON.stringify(staff.map((r) => r.id)), ctx.asker.id, Date.now()).lastInsertRowid;
    const msg = await c.send({
      embeds: [new EmbedBuilder().setTitle(truncate(String(args.title || 'Need something from the team?'), 256)).setDescription(truncate(String(args.description || 'Open a ticket and only you and the team will see it.'), 4000)).setColor(0x5865f2)],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`tk:${id}`).setLabel(truncate(String(args.button || 'Open a ticket'), 80)).setEmoji('🎫').setStyle(ButtonStyle.Primary))],
      allowedMentions: { parse: [] },
    });
    q('UPDATE ticket_panels SET message_id = ? WHERE id = ?').run(msg.id, id);
    return `Ticket panel #${id} posted in ${label(c)}${staff.length ? `; ${staff.map((r) => r.name).join(', ')} get added to each ticket` : ''}. ${msg.url}`;
  }
  if (action === 'close') {
    const t = await findChannel(args.ticket || 'here', ctx, { categories: false });
    if (!t?.isThread?.() || !q('SELECT 1 FROM tickets WHERE thread_id = ?').get(t.id)) return 'Not done: that is not a ticket thread.';
    if (ctx.dryRun) return '[dry run] Closed.';
    await closeTicket(t, ctx.asker.name);
    return `Closed ${label(t)}.`;
  }
  return `Not done: unknown tickets action "${action}".`;
}

async function closeTicket(thread, by) {
  q("UPDATE tickets SET status = 'closed', closed_at = ? WHERE thread_id = ?").run(Date.now(), thread.id);
  await thread.send({ content: `Ticket closed by ${by}.`, allowedMentions: { parse: [] } }).catch(() => {});
  await thread.setLocked(true).catch(() => {});
  await thread.setArchived(true).catch(() => {});
}

async function onTicketButton(i) {
  const [kind, arg] = i.customId.split(':');
  if (kind === 'tkc') {
    const t = q('SELECT * FROM tickets WHERE thread_id = ?').get(arg);
    const member = await i.guild.members.fetch(i.user.id);
    if (!t) return i.reply({ content: 'Not a ticket.', ephemeral: true });
    if (t.user_id !== i.user.id && !isOperator(member) && !member.permissions.has(P.ManageThreads)) return i.reply({ content: 'Only the opener or staff can close this.', ephemeral: true });
    await i.reply({ content: 'Closing.', ephemeral: true });
    return closeTicket(i.channel, member.displayName);
  }
  const p = q('SELECT * FROM ticket_panels WHERE id = ?').get(+arg);
  if (!p) return i.reply({ content: 'This panel is gone.', ephemeral: true });
  const open = q("SELECT thread_id FROM tickets WHERE panel_id = ? AND user_id = ? AND status = 'open'").get(p.id, i.user.id);
  if (open) return i.reply({ content: `You already have one open: <#${open.thread_id}>`, ephemeral: true });
  await i.deferReply({ ephemeral: true });
  const ch = await i.client.channels.fetch(p.channel_id);
  const thread = await ch.threads.create({ name: truncate(`ticket-${i.user.username}`, 100), type: ChannelType.PrivateThread, invitable: false, reason: `Ticket for ${i.user.username}` });
  q("INSERT INTO tickets (thread_id, panel_id, user_id, opened_at, status) VALUES (?,?,?,?, 'open')").run(thread.id, p.id, i.user.id, Date.now());
  const staffIds = new Set();
  for (const rid of JSON.parse(p.staff_roles || '[]')) for (const m of i.guild.roles.cache.get(rid)?.members?.values() || []) if (!m.user.bot) staffIds.add(m.id);
  const staff = [...staffIds].slice(0, 20);
  for (const id of [i.user.id, ...staff]) await thread.members.add(id).catch(() => {});
  await thread.send({
    content: `<@${i.user.id}> this is your private ticket. Say what you need.${staff.length ? `\nTeam: ${staff.map((s) => `<@${s}>`).join(' ')}` : ''}`,
    allowedMentions: { users: [i.user.id, ...staff] },
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`tkc:${thread.id}`).setLabel('Close ticket').setStyle(ButtonStyle.Danger))],
  });
  return i.editReply({ content: `Opened ${thread}.` });
}

// ---------- audit log ----------

export async function audit_log(args, ctx) {
  const permErr = need(ctx, 'ViewAuditLog'); if (permErr) return permErr;
  const g = ctx.guild;
  const key = args.type ? Object.keys(AuditLogEvent).find((k) => isNaN(+k) && k.toLowerCase() === String(args.type).replace(/[_\s-]/g, '').toLowerCase()) : null;
  if (args.type && !key) return `Not done: unknown type "${args.type}". Examples: ChannelDelete, ChannelUpdate, MemberBanAdd, MemberKick, MemberRoleUpdate, MemberUpdate, MessageDelete, MessageBulkDelete, RoleUpdate, InviteCreate, AutoModerationBlockMessage.`;
  const user = args.user ? await findMember(args.user, ctx) : null;
  const logs = await g.fetchAuditLogs({ limit: Math.min(+args.limit || 15, 50), ...(key ? { type: AuditLogEvent[key] } : {}), ...(user ? { user: user.id } : {}) });
  if (!logs.entries.size) return 'Nothing in the audit log for that.';
  const name = (t) => (!t ? '' : t.guild && t.type !== undefined && ctx.place?.public && !everyoneCanRead(t) ? 'a private channel' : t.username || t.name || (t.id ? `<${t.id}>` : ''));
  return [...logs.entries.values()].map((e) => `${fmtTime(e.createdTimestamp)} ${e.executor?.username || '?'}: ${AuditLogEvent[e.action] || e.action} ${name(e.target)}${e.reason ? ` (reason: ${truncate(e.reason, 100)})` : ''}${e.changes?.length ? ` [${e.changes.slice(0, 4).map((c) => `${c.key}: ${truncate(JSON.stringify(c.old ?? ''), 30)} → ${truncate(JSON.stringify(c.new ?? ''), 30)}`).join('; ')}]` : ''}`).join('\n');
}

// ---------- server settings ----------

const VERIFY = { none: 0, low: 1, medium: 2, high: 3, very_high: 4, highest: 4 };
const FILTER = { off: 0, disabled: 0, no_roles: 1, members_without_roles: 1, all: 2, all_members: 2 };
const NOTIF = { all: 0, all_messages: 0, mentions: 1, only_mentions: 1 };

export async function manage_server(args, ctx) {
  const action = String(args.action || 'show').toLowerCase();
  const g = ctx.guild;
  const show = () => `${g.name}: ${g.memberCount} members; verification ${Object.keys(VERIFY).find((k) => VERIFY[k] === g.verificationLevel)}; explicit media filter ${Object.keys(FILTER).find((k) => FILTER[k] === g.explicitContentFilter)}; default notifications ${g.defaultMessageNotifications ? 'mentions only' : 'all messages'}; system channel ${g.systemChannel ? `#${g.systemChannel.name}` : 'none'}; rules channel ${g.rulesChannel ? `#${g.rulesChannel.name}` : 'none'}; boosts ${g.premiumSubscriptionCount} (tier ${g.premiumTier}); description: ${g.description || 'none'}.`;
  if (action === 'show') return show();
  const cap = countAction(ctx); if (cap) return cap;
  const permErr = need(ctx, 'ManageGuild'); if (permErr) return permErr;
  const patch = {}, before = {};
  const set = (k, v, b) => { patch[k] = v; before[k] = b; };
  if (args.name) set('name', truncate(String(args.name), 100), g.name);
  if (args.description !== undefined) set('description', String(args.description) || null, g.description);
  if (args.icon_url) set('icon', args.icon_url, g.iconURL({ size: 512 }));
  if (args.verification_level) { if (!(args.verification_level in VERIFY)) return 'Not done: verification is none, low, medium, high or very_high.'; set('verificationLevel', VERIFY[args.verification_level], g.verificationLevel); }
  if (args.explicit_filter) { if (!(args.explicit_filter in FILTER)) return 'Not done: explicit filter is off, no_roles or all.'; set('explicitContentFilter', FILTER[args.explicit_filter], g.explicitContentFilter); }
  if (args.default_notifications) set('defaultMessageNotifications', NOTIF[args.default_notifications] ?? 1, g.defaultMessageNotifications);
  for (const [arg, key] of [['system_channel', 'systemChannel'], ['rules_channel', 'rulesChannel']]) {
    if (args[arg] === undefined) continue;
    if (!args[arg] || /^none$/i.test(args[arg])) { set(key, null, g[`${key}Id`]); continue; }
    const c = await findChannel(args[arg], ctx, { categories: false, threads: false });
    if (!c || c.ambiguous) return `Not done: no single channel "${args[arg]}".`;
    set(key, c.id, g[`${key}Id`]);
  }
  if (!Object.keys(patch).length) return 'Not done: nothing to change.';
  if (ctx.dryRun) return `[dry run] Server settings: ${Object.keys(patch).join(', ')}.`;
  await g.edit({ ...patch, reason: reasonFor(ctx, args.reason) });
  return `Updated ${Object.keys(patch).join(', ')}. (admin action #${record(ctx, 'manage_server', 'edit', g.id, args, before, `server ${Object.keys(patch).join(', ')}`)}, undoable)\n${show()}`;
}

// ---------- starboard ----------

export async function starboard(args, ctx) {
  const action = String(args.action || 'show').toLowerCase();
  const cur = json('starboard', null);
  if (action === 'show') return cur?.channel ? `Starboard: messages with ${cur.threshold} ${cur.emoji} go to <#${cur.channel}>.` : 'Starboard is off.';
  if (action === 'disable') { if (ctx.dryRun) return '[dry run] Off.'; setSetting('starboard', JSON.stringify({ ...cur, channel: null })); return `Starboard off. (admin action #${record(ctx, 'starboard', 'disable', '', args, { starboard: cur }, 'starboard off')}, undoable)`; }
  const c = await findChannel(args.channel, ctx, { categories: false, threads: false });
  if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
  const next = { channel: c.id, threshold: Math.max(1, Math.min(50, +args.threshold || 3)), emoji: args.emoji || '⭐' };
  if (ctx.dryRun) return `[dry run] Starboard in ${label(c)}.`;
  setSetting('starboard', JSON.stringify(next));
  return `Starboard on: ${next.threshold} ${next.emoji} sends a message to ${label(c)} (only from channels everyone there can read). (admin action #${record(ctx, 'starboard', 'set', c.id, args, { starboard: cur }, `starboard #${c.name}`)}, undoable)`;
}

async function onReaction(reaction) {
  const sb = json('starboard', null);
  if (!sb?.channel) return;
  if (reaction.partial) reaction = await reaction.fetch().catch(() => null);
  if (!reaction || (reaction.emoji.name !== sb.emoji && reaction.emoji.toString() !== sb.emoji)) return;
  const msg = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
  if (!msg?.guild || msg.guild.id !== cfg.guildId || msg.channelId === sb.channel || msg.author?.bot) return;
  const star = await msg.client.channels.fetch(sb.channel).catch(() => null);
  if (!star) return;
  const sp = await placeFor(star).catch(() => null);
  if (msg.channel.type === ChannelType.PrivateThread || cfg.execChannelIds.has(baseOf(msg.channel)?.id) || !sp?.allowed?.has(baseOf(msg.channel)?.id)) return; // never surface a message to people who couldn't read it
  const count = reaction.count;
  const row = q('SELECT * FROM starboard_posts WHERE message_id = ?').get(msg.id);
  const head = `${sb.emoji} **${count}** <#${msg.channelId}>`;
  if (row) {
    const sm = await star.messages.fetch(row.star_message_id).catch(() => null);
    if (sm) await sm.edit({ content: head }).catch(() => {});
    q('UPDATE starboard_posts SET count = ? WHERE message_id = ?').run(count, msg.id);
    return;
  }
  if (count < sb.threshold) return;
  const e = new EmbedBuilder().setAuthor({ name: msg.member?.displayName || msg.author.username, iconURL: msg.author.displayAvatarURL() }).setDescription(truncate(msg.content || '\u200b', 4000)).setColor(0xf1c40f).setTimestamp(msg.createdAt).addFields({ name: 'Source', value: `[Jump](${msg.url})` });
  const img = [...msg.attachments.values()].find((a) => /^image\//.test(a.contentType || ''));
  if (img) e.setImage(img.url);
  const sm = await star.send({ content: head, embeds: [e], allowedMentions: { parse: [] } }).catch(() => null);
  if (sm) q('INSERT OR REPLACE INTO starboard_posts (message_id, star_message_id, count) VALUES (?,?,?)').run(msg.id, sm.id, count);
}

// ---------- member info (anyone may ask) ----------

export async function member_info(args, ctx) {
  const m = await findMember(args.member || 'me', ctx);
  if (!m) return `No member "${args.member}".`;
  const roles = [...m.roles.cache.values()].filter((r) => r.id !== ctx.guild.id).sort((a, b) => b.position - a.position).map((r) => r.name);
  const cases = ctx.isOperator ? q("SELECT COUNT(*) n, SUM(CASE WHEN type = 'warn' AND active = 1 THEN 1 ELSE 0 END) w FROM mod_cases WHERE user_id = ?").get(m.id) : null;
  return `${m.displayName} (@${m.user.username}${m.user.bot ? ', bot' : ''}): joined ${m.joinedTimestamp ? fmtTime(m.joinedTimestamp, true) : '?'}, account created ${fmtTime(m.user.createdTimestamp, true)}; roles: ${roles.join(', ') || 'none'}${m.premiumSinceTimestamp ? `; boosting since ${fmtTime(m.premiumSinceTimestamp, true)}` : ''}${m.isCommunicationDisabled() ? `; timed out until ${fmtTime(m.communicationDisabledUntilTimestamp)}` : ''}${m.voice?.channel && everyoneCanRead(m.voice.channel) ? `; in voice: ${m.voice.channel.name}` : ''}${cases ? `; mod record: ${cases.w || 0} active warnings, ${cases.n} cases` : ''}. Avatar: ${m.displayAvatarURL({ size: 256 })}`;
}

// ---------- undo for the tools above ----------

const UNDO_TOOLS = new Set(['infractions', 'lockdown', 'automod', 'role_panel', 'logging', 'announce', 'manage_event', 'manage_invite', 'manage_emoji', 'manage_server', 'starboard']);
async function undoPlus(r, b, ctx, reason) {
  const g = ctx.guild;
  if (r.tool === 'moderate' && r.action === 'tempban') { await g.members.unban(r.target, reason).catch(() => {}); q("UPDATE timed_actions SET status = 'done' WHERE kind = 'unban' AND target = ?").run(r.target); return true; }
  if (r.tool === 'moderate' && r.action === 'dehoist') { for (const x of b.nicks) { const m = await g.members.fetch(x.id).catch(() => null); await m?.setNickname(x.nick ?? null, reason).catch(() => {}); } return true; }
  if (r.tool === 'infractions') {
    if (r.action === 'escalation') setSetting('escalation', JSON.stringify(b.escalation || []));
    else if (r.action === 'remove') q('UPDATE mod_cases SET active = 1 WHERE id = ?').run(b.case);
    else if (r.action === 'clear') q(`UPDATE mod_cases SET active = 1 WHERE id IN (${b.cases.map(Number).join(',') || 0})`).run();
    return true;
  }
  if (r.tool === 'lockdown') {
    for (const c0 of b.channels) {
      const c = g.channels.cache.get(c0.id); if (!c) continue;
      for (const [id, snap, type] of [[g.id, c0.everyone, 0], [me(ctx).id, c0.bot, 1]]) {
        if (!snap) { await c.permissionOverwrites.delete(id, reason).catch(() => {}); continue; }
        const opts = {};
        for (const f of new PermissionsBitField(BigInt(snap.allow)).toArray()) opts[f] = true;
        for (const f of new PermissionsBitField(BigInt(snap.deny)).toArray()) opts[f] = false;
        await c.permissionOverwrites.create(id, opts, { reason, type }).catch((e) => console.warn('[lockdown] restore', c.name, e.message));
      }
    }
    invalidatePlaces();
    return true;
  }
  if (r.tool === 'automod') {
    const rule = await g.autoModerationRules.fetch(r.target).catch(() => null);
    if (r.action === 'create') { await rule?.delete(reason); return true; }
    if (r.action === 'delete') { await g.autoModerationRules.create({ name: b.name, eventType: b.eventType, triggerType: b.triggerType, triggerMetadata: b.triggerMetadata, actions: b.actions, enabled: b.enabled, exemptRoles: b.exemptRoles, exemptChannels: b.exemptChannels, reason }); return true; }
    if (!rule) return 'That rule no longer exists.';
    await rule.edit({ name: b.name, enabled: b.enabled, triggerMetadata: b.triggerMetadata, actions: b.actions, exemptRoles: b.exemptRoles, exemptChannels: b.exemptChannels, reason });
    return true;
  }
  if (r.tool === 'role_panel' && r.action === 'create') { const p = q('SELECT * FROM role_panels WHERE id = ?').get(+r.target); if (p) { const ch = await ctx.client.channels.fetch(p.channel_id).catch(() => null); await (await ch?.messages.fetch(p.message_id).catch(() => null))?.delete().catch(() => {}); q('DELETE FROM role_panels WHERE id = ?').run(p.id); } return true; }
  if (r.tool === 'logging') { setSetting('logging', JSON.stringify(b.logging || { channel: null, types: [] })); return true; }
  if (r.tool === 'starboard') { setSetting('starboard', JSON.stringify(b.starboard || null)); return true; }
  if (r.tool === 'announce') {
    const ch = await ctx.client.channels.fetch(b.channel).catch(() => null); const msg = await ch?.messages.fetch(r.target).catch(() => null);
    if (!msg) return 'That message is gone.';
    if (r.action === 'send') await msg.delete(); else await msg.edit({ content: b.content || null });
    return true;
  }
  if (r.tool === 'manage_event') {
    const e = await g.scheduledEvents.fetch(r.target).catch(() => null); if (!e) return 'That event is gone.';
    if (r.action === 'create') await e.delete(); else if (r.action === 'edit') await e.edit({ name: b.name, scheduledStartTime: new Date(b.scheduledStartTime), ...(b.scheduledEndTime ? { scheduledEndTime: new Date(b.scheduledEndTime) } : {}), description: b.description, reason });
    else return `#${r.id} can't be undone.`;
    return true;
  }
  if (r.tool === 'manage_invite' && r.action === 'create') { await g.invites.delete(r.target, reason).catch(() => {}); return true; }
  if (r.tool === 'manage_emoji') { const e = g.emojis.cache.get(r.target); if (!e) return 'That emoji is gone.'; if (r.action === 'add') await e.delete(reason); else if (r.action === 'rename') await e.edit({ name: b.name, reason }); return true; }
  if (r.tool === 'manage_server') { const patch = { ...b }; if ('icon' in patch && !patch.icon) patch.icon = null; await g.edit({ ...patch, reason }); return true; }
  return `#${r.id} (${r.tool}.${r.action}) can't be undone.`;
}
undoPlus.handles = (r) => UNDO_TOOLS.has(r.tool) || (r.tool === 'moderate' && (r.action === 'tempban' || r.action === 'dehoist'));

// ---------- wiring ----------

hooks.modPlus = moderatePlus;
for (const a of MOD_ACTIONS) hooks.modPlusActions.add(a);
hooks.undoPlus = undoPlus;
Object.assign(RUNNERS, { lockdown, automod, manage_emoji, infractions, role_panel, giveaway });

export const ADMIN_PLUS_TOOLS = Object.fromEntries(Object.entries({ infractions, lockdown, automod, role_panel, logging, announce, manage_event, manage_invite, manage_emoji, giveaway, tickets, audit_log, manage_server, starboard }).map(([k, f]) => [k, wrap(f)]));
export const PUBLIC_PLUS_TOOLS = { member_info: wrap(member_info) };

// Buttons and dropdowns from panels, giveaways and tickets.
export async function handleComponent(i) {
  if (!i.inGuild() || i.guildId !== cfg.guildId) return false;
  const k = i.customId.split(':')[0];
  try {
    if (k === 'rp' || k === 'rps') await onRoleComponent(i);
    else if (k === 'gw') await onGiveawayButton(i);
    else if (k === 'tk' || k === 'tkc') await onTicketButton(i);
    else return false;
  } catch (e) {
    console.error('[components]', e.message);
    const msg = { content: e?.code === 50013 ? "I'm missing a permission for that (my role may sit below that role)." : 'That failed on my end.', ephemeral: true };
    if (i.deferred || i.replied) await i.followUp(msg).catch(() => {}); else await i.reply(msg).catch(() => {});
  }
  return true;
}

export function startAdminPlus(client) {
  attachLogging(client);
  client.on(Events.MessageReactionAdd, (r) => onReaction(r).catch((e) => console.warn('[starboard]', e.message)));
  client.on(Events.MessageReactionRemove, (r) => onReaction(r).catch(() => {}));
  setInterval(async () => {
    const g = client.guilds.cache.get(cfg.guildId);
    if (!g) return;
    for (const t of q("SELECT * FROM timed_actions WHERE status = 'pending' AND due_at <= ?").all(Date.now())) {
      if (t.kind === 'unban') await g.members.unban(t.target, 'Elon Musk bot: tempban expired').catch(() => {});
      q("UPDATE timed_actions SET status = 'done' WHERE id = ?").run(t.id);
    }
    for (const gw of q("SELECT id FROM giveaways WHERE status = 'running' AND ends_at <= ?").all(Date.now())) await drawGiveaway(client, gw.id).catch((e) => console.warn('[giveaway]', e.message));
  }, 30_000).unref?.();
}
