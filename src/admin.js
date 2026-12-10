import { PermissionFlagsBits as P, ChannelType, OverwriteType } from 'discord.js';
import { cfg } from './config.js';
import { db, q, getSetting, setSetting } from './db.js';
import { fmtTime, truncate } from './util.js';
import { findMembers } from './roster.js';
import { everyoneCanRead, mtsCanRead, audienceLabel, invalidatePlaces } from './place.js';

// Server administration on behalf of the club's operators (the President role plus named people).
// Every action: checked against who asked, run with a Discord audit-log reason, written to admin_actions
// with its before-state so it can be undone, and destructive ones wait for a yes
// in a later message from the same person.

db.exec(`CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, operator_id TEXT, operator_name TEXT, channel_id TEXT,
  tool TEXT, action TEXT, target TEXT, params TEXT, before TEXT, result TEXT, status TEXT, undone_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS admin_pending (
  code TEXT PRIMARY KEY, ts INTEGER, operator_id TEXT, answer_id TEXT, tool TEXT, args TEXT, summary TEXT, status TEXT
)`);
try { db.exec('ALTER TABLE admin_pending ADD COLUMN channel_id TEXT'); } catch { /* already there */ }
try { db.exec('ALTER TABLE admin_actions ADD COLUMN answer_id TEXT'); } catch { /* already there */ }
const CONFIRM_MS = 15 * 60_000;

export const BOT_PERMISSIONS = '2842643328789751'; // what admin work needs (see docs/CONFIGURATION.md)
export const authorizeUrl = () => `https://discord.com/oauth2/authorize?client_id=${cfg.appId}&scope=bot%20applications.commands&permissions=${BOT_PERMISSIONS}&guild_id=${cfg.guildId}&disable_guild_select=true`;

const MAX_ACTIONS_PER_ANSWER = 30;
const BULK_CONFIRM = 10; // role changes touching more members than this need confirmation

// Did the asker's own message ask for this exact role change? It must name the role and every person (or the role
// they come from, or "me"). On Dec 9 "help me update the roles" turned into 14 assignments nobody asked for.
export function askNamesRoleChange(question, { role, targets, fromRole = null, askerId = null }) {
  const raw = String(question || '');
  const words = ` ${norm(raw).replace(/[^a-z0-9]+/g, ' ')} `;
  const said = (name) => { const n = norm(name).replace(/[^a-z0-9]+/g, ' ').trim(); return n.length >= 2 && words.includes(` ${n} `); };
  const roleSaid = raw.includes(`<@&${role.id}>`) || said(role.name);
  if (!roleSaid) return false;
  if (fromRole && (raw.includes(`<@&${fromRole.id}>`) || said(fromRole.name))) return true;
  return targets.every((m) => raw.includes(`<@${m.id}>`) || raw.includes(`<@!${m.id}>`) || said(m.displayName) || said(m.user?.username)
    || said(String(m.displayName || '').split(/[\s|(,]/)[0]) || said(m.user?.globalName) || (m.id === askerId && /\b(me|myself)\b/.test(words)));
}

// ---------- who may run admin tools ----------

export function isOperator(member) {
  if (!member) return false;
  if (cfg.operatorUserIds.has(member.id)) return true;
  return [...cfg.operatorRoleIds].some((r) => member.roles?.cache?.has(r));
}

export function operatorNames(guild) {
  const out = new Set();
  for (const id of cfg.operatorUserIds) { const m = guild?.members?.cache?.get(id); if (m) out.add(m.displayName); }
  for (const r of cfg.operatorRoleIds) for (const m of guild?.roles?.cache?.get(r)?.members?.values() || []) out.add(m.displayName);
  return [...out];
}

// ---------- helpers ----------

export const reasonFor = (ctx, why) => truncate(`Elon Musk bot for ${ctx.asker.name}${why ? `: ${why}` : ''}`, 500);
export const me = (ctx) => ctx.guild.members.me;
// Extension points filled in by admin-plus.js (no import cycle: admin-plus imports this file).
export const hooks = { modPlus: null, modPlusActions: new Set(), undoPlus: null, onRecord: null };

export const PERM_NAMES = { ManageChannels: 'Manage Channels', ManageRoles: 'Manage Roles', ManageMessages: 'Manage Messages', ManageThreads: 'Manage Threads',
  ModerateMembers: 'Timeout Members', KickMembers: 'Kick Members', BanMembers: 'Ban Members', ManageNicknames: 'Manage Nicknames', ManageGuild: 'Manage Server',
  ViewAuditLog: 'View Audit Log', PinMessages: 'Pin Messages', ManageEvents: 'Manage Events',
  MoveMembers: 'Move Members', MuteMembers: 'Mute Members', DeafenMembers: 'Deafen Members', ManageGuildExpressions: 'Manage Expressions', CreateInstantInvite: 'Create Invite' };

export function need(ctx, flag, channel = null) {
  const has = channel ? channel.permissionsFor(me(ctx))?.has(P[flag]) : me(ctx).permissions.has(P[flag]);
  if (has) return null;
  return `Not done: I don't have the ${PERM_NAMES[flag] || flag} permission${channel ? ` in ${label(channel)}` : ''} yet. A server admin (${cfg.adminContacts}; name them, don't @-ping them) has to grant it: open ${authorizeUrl()} and click Authorize (it updates my role), or give the "Elon Musk" role that permission in Server Settings > Roles.`;
}

export function label(c) {
  if (!c) return '?';
  if (c.type === ChannelType.GuildCategory) return `category "${c.name}"`;
  if (c.isThread?.()) return `thread "${c.name}" in #${c.parent?.name || '?'}`;
  return `#${c.name}`;
}

export function record(ctx, tool, action, target, params, before, result, status = 'done') {
  const r = q(`INSERT INTO admin_actions (ts, operator_id, operator_name, channel_id, tool, action, target, params, before, result, status, answer_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(Date.now(), ctx.asker.id, ctx.asker.name, ctx.channelId, tool, action, String(target || ''), JSON.stringify(params || {}), before ? JSON.stringify(before) : null, truncate(String(result || ''), 1500), status, ctx.answerId || null);
  ctx.actions = [...(ctx.actions || []), `${tool}:${action}`];
  try { hooks.onRecord?.(ctx, { id: r.lastInsertRowid, tool, action, target: String(target || ''), params: params || {}, result: String(result || ''), status }); } catch (e) { console.warn('[admin] onRecord', e.message); }
  return r.lastInsertRowid;
}

export function countAction(ctx) {
  ctx.adminCount = (ctx.adminCount || 0) + 1;
  return ctx.adminCount > MAX_ACTIONS_PER_ANSWER ? `Not done: at most ${MAX_ACTIONS_PER_ANSWER} admin actions per answer. Do the rest in another message.` : null;
}

// Destructive actions park here until the same operator says yes in a later message (answer.js shows the
// pending ones to the model). Dry runs park as 'dry-pending' so a test can never be confirmed for real.
export function needConfirm(ctx, tool, args, summary) {
  if (ctx.confirmed) return null;
  // The same action already waiting here (someone asked twice): reuse it instead of parking a duplicate.
  const same = pendingHere(ctx.channelId, { dry: !!ctx.dryRun }).find((p) => p.tool === tool && p.summary === summary);
  if (same) return `NEEDS CONFIRMATION (nothing done yet; already waiting since ${fmtTime(same.ts, true)}): ${summary}. If the current message is an operator's yes to it, call confirm_admin_action now instead of asking again. Otherwise say in one line what it will do and that an operator just has to say yes (within 15 minutes), then stop. (internal code ${same.code}; don't show it)`;
  const code = Math.random().toString(36).slice(2, 6).toUpperCase();
  q('INSERT INTO admin_pending (code, ts, operator_id, answer_id, tool, args, summary, status, channel_id) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(code, Date.now(), ctx.asker.id, ctx.answerId || '', tool, JSON.stringify(args), summary, ctx.dryRun ? 'dry-pending' : 'pending', ctx.channelId || null);
  return `NEEDS CONFIRMATION (nothing done yet): ${summary}. Say in one line what it will do and that ${ctx.asker.name} (or another operator) just has to say yes (within 15 minutes), then stop. (internal code ${code}; don't show it)`;
}

// Everything waiting for a yes in this channel, from any operator, newest first.
export function pendingHere(channelId, { dry = false } = {}) {
  return q(`SELECT * FROM admin_pending WHERE status = ? AND ts > ? AND (channel_id IS NULL OR channel_id = ?) ORDER BY ts DESC LIMIT 8`)
    .all(dry ? 'dry-pending' : 'pending', Date.now() - CONFIRM_MS, channelId || '');
}

// What this operator still has waiting for a yes, newest first.
export function pendingFor(operatorId, channelId, { dry = false } = {}) {
  return q(`SELECT * FROM admin_pending WHERE operator_id = ? AND status = ? AND ts > ? AND (channel_id IS NULL OR channel_id = ?) ORDER BY ts DESC LIMIT 5`)
    .all(operatorId, dry ? 'dry-pending' : 'pending', Date.now() - CONFIRM_MS, channelId || '');
}

// ---------- resolving things ----------

const norm = (s) => String(s || '').toLowerCase().replace(/[“”"'`‘’]/g, '').replace(/^[#@]/, '').replace(/\s+/g, ' ').trim();

// Two places share a name (category "old-projects" and #old-projects in Archive): let the asker's own
// message settle it before asking back. "under Archive" picks the one in Archive; "the category" or
// "the channels/threads" picks by kind. Only narrows when exactly one candidate fits.
export function settleFromAsk(top, question) {
  const ask = ` ${norm(String(question || '')).replace(/[^a-z0-9-]+/g, ' ')} `;
  if (!ask.trim()) return top;
  const byParent = top.filter((x) => { const p = norm(x.c.parent?.name || '').replace(/[^a-z0-9-]+/g, ' ').trim(); return p && ask.includes(` ${p} `); });
  if (byParent.length === 1) return byParent;
  const isCat = (x) => x.c.type === ChannelType.GuildCategory;
  if (/ categor(y|ies) /.test(ask) && top.filter(isCat).length === 1) return top.filter(isCat);
  if (/ (channels?|threads?|chats?) /.test(ask) && !/ categor(y|ies) /.test(ask) && top.filter((x) => !isCat(x)).length === 1) return top.filter((x) => !isCat(x));
  return top;
}

export async function findChannel(spec, ctx, { categories = true, threads = true } = {}) {
  const guild = ctx.guild;
  let s = String(spec || '').trim();
  if (!s || /^(here|this|this channel|this thread)$/i.test(s)) return guild.channels.cache.get(ctx.channelId) || ctx.client.channels.fetch(ctx.channelId).catch(() => null);
  const id = s.match(/discord(?:app)?\.com\/channels\/\d+\/(\d+)/)?.[1] || s.match(/^<#(\d+)>$/)?.[1] || (/^\d{15,}$/.test(s) ? s : null);
  if (id) return guild.channels.cache.get(id) || ctx.client.channels.fetch(id).catch(() => null);
  let parentHint = null;
  const m = s.match(/^(.+?)\s+(?:in|under)\s+#?([\w-]+)$/i);
  if (m) { s = m[1]; parentHint = norm(m[2]); }
  s = norm(s).replace(/^(the )?(category|channel|thread)\s+/, '').replace(/\s+(category|channel|thread)$/, '');
  const pool = [...guild.channels.cache.values()].filter((c) => (categories || c.type !== ChannelType.GuildCategory) && (threads || !c.isThread()));
  if (threads) {
    for (const r of q('SELECT id FROM channels WHERE is_thread = 1').all()) if (!guild.channels.cache.has(r.id)) pool.push({ lazyId: r.id, name: q('SELECT name FROM channels WHERE id = ?').get(r.id)?.name });
  }
  const score = (c) => { const n = norm(c.name); return n === s ? 4 : n.startsWith(s) ? 3 : n.includes(s) ? 2 : 0; };
  const hits = pool.map((c) => ({ c, s: score(c) + (parentHint && norm(c.parent?.name) === parentHint ? 0.5 : 0) })).filter((x) => x.s >= 2).sort((a, b) => b.s - a.s);
  if (!hits.length) return null;
  let top = hits.filter((x) => x.s === hits[0].s);
  if (top.length > 1) top = settleFromAsk(top, ctx.question);
  if (top.length > 1) return { ambiguous: top.slice(0, 6).map((x) => x.c.lazyId ? `thread "${x.c.name}"` : `${label(x.c)}${x.c.type !== ChannelType.GuildCategory && x.c.parent ? ` (in ${x.c.parent.name})` : ''}`) };
  const pick = top.find((x) => !x.c.lazyId)?.c || top[0].c;
  if (pick.lazyId) return ctx.client.channels.fetch(pick.lazyId).catch(() => null);
  return pick;
}

const ROLE_ALIASES = { mts: 'member of technical staff', 'mts role': 'member of technical staff', members: 'member', 'member role': 'member', 'open source': 'open source contributor', osc: 'open source contributor', president: 'president', founder: 'founder' };

export function findRole(spec, ctx) {
  const guild = ctx.guild;
  const s0 = String(spec || '').trim();
  const id = s0.match(/^<@&(\d+)>$/)?.[1] || (/^\d{15,}$/.test(s0) ? s0 : null);
  if (id) return guild.roles.cache.get(id) || null;
  const s = ROLE_ALIASES[norm(s0)] || norm(s0);
  const roles = [...guild.roles.cache.values()];
  return roles.find((r) => norm(r.name) === s) || roles.find((r) => norm(r.name).startsWith(s)) || roles.find((r) => norm(r.name).includes(s)) || null;
}

export async function findMember(spec, ctx) {
  const s = String(spec || '').trim().replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '');
  if (/^\d{15,}$/.test(s)) return ctx.guild.members.fetch(s).catch(() => null);
  if (/^(me|myself)$/i.test(s)) return ctx.member;
  const hit = findMembers(s, 1)[0];
  return hit ? ctx.guild.members.fetch(hit.id).catch(() => null) : null;
}

// Roles the bot may hand out or take away: below its own top role, not managed, not admin-bearing.
// Permissions that only exist server-wide (on roles), never in channel or category overrides.
export const SERVER_ONLY_PERMS = new Set(['Administrator', 'KickMembers', 'BanMembers', 'ManageGuild', 'ViewAuditLog', 'ViewGuildInsights',
  'ManageNicknames', 'ChangeNickname', 'ModerateMembers', 'ManageGuildExpressions', 'ManageEmojisAndStickers', 'CreateGuildExpressions', 'ViewCreatorMonetizationAnalytics']);

export function roleBlocker(role, ctx) {
  if (!role) return 'no such role';
  if (role.id === ctx.guild.id) return '@everyone is not assignable';
  if (role.managed && role.tags?.botId === me(ctx)?.id) return `"${role.name}" is my own role; Discord doesn't let me edit it. An admin changes it in Server Settings > Roles > ${role.name}, and drags it above any role I should manage`;
  if (role.managed) return `"${role.name}" is managed by an integration`;
  if (role.permissions.has(P.Administrator)) return `"${role.name}" has Administrator; change it in Server Settings yourself`;
  if (role.comparePositionTo(me(ctx).roles.highest) >= 0) return `"${role.name}" is above my highest role (drag "Elon Musk" above it in Server Settings > Roles)`;
  return null;
}

export const snapChannel = (c) => ({
  id: c.id, name: c.name, topic: c.topic ?? null, parentId: c.parentId ?? null, rateLimitPerUser: c.rateLimitPerUser ?? 0, position: c.rawPosition,
  overwrites: [...(c.permissionOverwrites?.cache?.values() || [])].map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() })),
  archived: c.archived ?? null, locked: c.locked ?? null,
});

async function restoreChannel(c, b, reason) {
  if (c.isThread?.()) {
    if (c.archived && ((b.name && c.name !== b.name) || (b.locked !== null && c.locked !== b.locked))) await c.setArchived(false, reason);
    if (b.name && c.name !== b.name) await c.setName(b.name, reason);
    if (b.locked !== null && c.locked !== b.locked) await c.setLocked(b.locked, reason);
    if (b.archived !== null && c.archived !== b.archived) await c.setArchived(b.archived, reason);
    return;
  }
  const patch = {};
  if (b.name && c.name !== b.name) patch.name = b.name;
  if (c.topic !== undefined && (c.topic ?? null) !== (b.topic ?? null)) patch.topic = b.topic;
  if (c.rateLimitPerUser !== undefined && (c.rateLimitPerUser ?? 0) !== (b.rateLimitPerUser ?? 0)) patch.rateLimitPerUser = b.rateLimitPerUser;
  if ((c.parentId ?? null) !== (b.parentId ?? null)) { patch.parent = b.parentId; patch.lockPermissions = false; }
  if (Object.keys(patch).length) await c.edit({ ...patch, reason });
  await c.permissionOverwrites.set(b.overwrites.map((o) => ({ id: o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) })), reason);
}

export function lastActivity(channelId) {
  return q('SELECT MAX(created_at) t, COUNT(*) n, SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) n30 FROM messages WHERE channel_id = ? OR parent_id = ?').get(Date.now() - 30 * 86400e3, channelId, channelId);
}

const TYPE_NAMES = { [ChannelType.GuildText]: 'text', [ChannelType.GuildVoice]: 'voice', [ChannelType.GuildCategory]: 'category', [ChannelType.GuildAnnouncement]: 'announcement', [ChannelType.GuildForum]: 'forum', [ChannelType.GuildStageVoice]: 'stage', [ChannelType.GuildMedia]: 'media' };

// In a place whose audience isn't everyone who could see a channel, show it without leaking content.
export const visibleName = (c, ctx) => (!ctx.place || ctx.place.kind === 'private' || ctx.place.allowed.has(c.id) || c.type === ChannelType.GuildCategory ? label(c) : ctx.place.public ? null : `#${c.name} (private)`);

// ---------- read-only views ----------

export async function server_info(args, ctx) {
  const g = ctx.guild;
  const section = String(args?.section || 'all');
  const out = [];
  const mine = me(ctx);
  if (section === 'all' || section === 'permissions') {
    const want = Object.keys(PERM_NAMES);
    const missing = want.filter((f) => !mine.permissions.has(P[f]));
    out.push(`**My permissions** (role "${mine.roles.highest.name}", position ${mine.roles.highest.position} of ${g.roles.cache.size - 1}): ${missing.length ? `missing ${missing.map((f) => PERM_NAMES[f]).join(', ')}. To grant them, a server admin opens ${authorizeUrl()}` : 'all admin permissions granted'}${mine.permissions.has(P.Administrator) ? ' (Administrator)' : ''}.`);
    const hidden = [...g.channels.cache.values()].filter((c) => !c.isThread() && !c.permissionsFor(mine)?.has(P.ViewChannel));
    if (hidden.length && ctx.place?.public) out.push(`${hidden.length} channels are hidden from me.`);
    else if (hidden.length) out.push(`Channels I can't see (${hidden.length}): ${hidden.map((c) => `${TYPE_NAMES[c.type] || 'channel'} ${c.name === '___hidden___' ? c.id : c.name}${c.parent ? ` in "${c.parent.name}"` : ''}`).join(', ')}. Cleanup can't touch these until I'm given access (Administrator, or View Channel on them).`);
    out.push(`Operators who can give me admin orders: ${operatorNames(g).join(', ')}.`);
  }
  if (section === 'all' || section === 'roles') {
    out.push('**Roles** (highest first):');
    for (const r of [...g.roles.cache.values()].sort((a, b) => b.position - a.position)) {
      if (r.id === g.id) continue;
      const blk = roleBlocker(r, ctx);
      const own = r.permissions.has(P.Administrator) ? 'Administrator' : r.permissions.toArray().filter((f) => PERM_NAMES[f] || SERVER_ONLY_PERMS.has(f)).join(', ');
      const ms = [...r.members.values()].filter((m) => !m.user.bot);
      out.push(`- ${r.name} <${r.id}>: ${ms.length} members${ms.length && ms.length <= 8 ? ` (${ms.map((m) => m.displayName).join(', ')})` : ''}, color ${r.color ? r.hexColor.toUpperCase() : 'none'}, role-level permissions: ${own || 'none of its own (only channel overrides)'}${r.managed ? ', managed' : ''}${r.hoist ? ', shown separately' : ''}${r.mentionable ? ', mentionable' : ''}${blk ? `; I can't edit or assign it: ${blk}` : ', I can assign it'}`);
    }
    const humans = [...g.members.cache.values()].filter((m) => !m.user.bot);
    const none = humans.filter((m) => m.roles.cache.size <= 1);
    out.push(`Members: ${humans.length} people; ${none.length} have no roles${none.length ? ` (newest: ${none.sort((a, b) => b.joinedTimestamp - a.joinedTimestamp).slice(0, 5).map((m) => `${m.displayName} joined ${fmtTime(m.joinedTimestamp)}`).join('; ')})` : ''}.`);
    const ar = autoRoleConfig();
    out.push(`Auto-roles on join: ${ar?.enabled ? `${ar.roles.map((id) => g.roles.cache.get(id)?.name || id).join(', ')}${ar.min_account_age_days ? `, accounts younger than ${ar.min_account_age_days} days held for review` : ''}${ar.welcome_channel ? `, welcome message in <#${ar.welcome_channel}>` : ''}` : 'off'}.`);
  }
  if (section === 'all' || section === 'channels') {
    out.push('**Channels** (by category; last activity, messages in the last 30 days, who can read):');
    const cats = [...g.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory).sort((a, b) => a.rawPosition - b.rawPosition);
    const groups = [[null, [...g.channels.cache.values()].filter((c) => !c.isThread() && c.type !== ChannelType.GuildCategory && !c.parentId)], ...cats.map((c) => [c, c.children.cache.filter((x) => !x.isThread()).map((x) => x)])];
    for (const [cat, chans] of groups) {
      if (!cat && !chans.length) continue;
      out.push(cat ? `${cat.name} (category${chans.length ? '' : ', EMPTY'})` : '(no category)');
      let privateCount = 0;
      for (const c of chans.sort((a, b) => a.rawPosition - b.rawPosition)) {
        const seen = c.permissionsFor(mine)?.has(P.ViewChannel);
        if (ctx.place?.public && (!seen || !visibleName(c, ctx))) { privateCount++; continue; }
        const a = lastActivity(c.id);
        const threads = q('SELECT COUNT(*) n FROM channels WHERE parent_id = ? AND is_thread = 1').get(c.id).n;
        out.push(`  - ${seen ? visibleName(c, ctx) : `[hidden from me: ${c.id}]`} ${TYPE_NAMES[c.type] || ''}${seen ? `, ${audienceLabel(c)}, last ${a.t ? fmtTime(a.t, true) : 'never'}, ${a.n30 || 0} msgs/30d${threads ? `, ${threads} threads` : ''}` : ''}${c.topic ? `, topic: ${truncate(c.topic, 60)}` : ''}`);
      }
      if (privateCount) out.push(`  - (${privateCount} private channel${privateCount > 1 ? 's' : ''}, not listed here)`);
    }
  }
  return out.join('\n');
}

export async function cleanup_report(args, ctx) {
  const g = ctx.guild;
  const idle = Math.max(+args?.idle_days || 60, 7);
  const cutoff = Date.now() - idle * 86400e3;
  const mine = me(ctx);
  const lines = [`Cleanup report (idle = no messages in ${idle} days). Nothing has been changed.`];
  const cats = [...g.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory);
  const empty = cats.filter((c) => !c.children.cache.size);
  const onlyHidden = cats.filter((c) => c.children.cache.size && c.children.cache.every((x) => !x.permissionsFor(mine)?.has(P.ViewChannel)));
  if (empty.length) lines.push(`Empty categories: ${empty.map((c) => `"${c.name}"`).join(', ')} (safe to delete).`);
  if (onlyHidden.length && ctx.place?.public) lines.push(`${onlyHidden.length} categories are hidden from me.`);
  else if (onlyHidden.length) lines.push(`Categories whose channels are all hidden from me: ${onlyHidden.map((c) => `"${c.name}" (${c.children.cache.size})`).join(', ')}. Can't judge them without access.`);
  const stale = [], never = [];
  for (const c of g.channels.cache.values()) {
    if (c.isThread() || c.type === ChannelType.GuildCategory || !c.permissionsFor(mine)?.has(P.ViewChannel)) continue;
    if ([ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type)) continue;
    const a = lastActivity(c.id);
    if (!a.t) never.push(c); else if (a.t < cutoff) stale.push([c, a]);
  }
  if (never.length) lines.push(`Text channels with no messages ever: ${never.map((c) => visibleName(c, ctx) || 'a private channel').join(', ')}.`);
  if (stale.length) lines.push(`Idle channels: ${stale.sort((x, y) => x[1].t - y[1].t).map(([c, a]) => `${visibleName(c, ctx) || 'a private channel'} (last ${fmtTime(a.t, true)}, ${a.n} msgs)`).join('; ')}.`);
  const idleThreads = q(`SELECT c.id, c.name, p.name pname, c.is_private, MAX(m.created_at) last, COUNT(m.id) n FROM channels c LEFT JOIN channels p ON p.id = c.parent_id
                         LEFT JOIN messages m ON m.channel_id = c.id WHERE c.is_thread = 1 GROUP BY c.id`).all();
  const emptyT = idleThreads.filter((t) => !t.n);
  const dupes = new Map();
  for (const t of idleThreads) { const k = norm(t.name); dupes.set(k, [...(dupes.get(k) || []), t]); }
  const dupList = [...dupes.values()].filter((v) => v.length > 1);
  const pubT = (t) => !ctx.place?.public || (!t.is_private && ctx.place.allowed.has(q('SELECT parent_id FROM channels WHERE id = ?').get(t.id)?.parent_id));
  if (emptyT.filter(pubT).length) lines.push(`Empty threads: ${emptyT.filter(pubT).map((t) => `"${t.name}" in #${t.pname}`).join(', ')}.`);
  if (dupList.length) lines.push(`Duplicate thread names: ${dupList.map((v) => v.map((t) => `"${t.name}" in #${t.pname} (${t.n} msgs)`).join(' vs ')).join('; ')}.`);
  const oldT = idleThreads.filter((t) => t.n && t.last < cutoff && !t.is_private);
  if (oldT.length) lines.push(`Threads idle ${idle}+ days (${oldT.length}): ${oldT.slice(0, 25).map((t) => `"${t.name}" in #${t.pname}`).join(', ')}${oldT.length > 25 ? ' …' : ''}. Discord auto-archives these; lock them if they should stay closed.`);
  const humans = [...g.members.cache.values()].filter((m) => !m.user.bot);
  const none = humans.filter((m) => m.roles.cache.size <= 1);
  if (none.length) lines.push(`${none.length} members have no roles auto_roles can fix new joins and backfill these.`);
  // Possible spam: young accounts that post links or the same text in several channels.
  const sus = q(`SELECT author_id, author_name, COUNT(DISTINCT channel_id) chans, COUNT(*) n, MAX(created_at) last FROM messages
                 WHERE author_bot = 0 AND created_at > ? AND (content LIKE '%http%' OR content LIKE '%discord.gg%' OR length(content) > 400)
                 GROUP BY author_id HAVING chans >= 3 OR n >= 8 ORDER BY chans DESC LIMIT 10`).all(Date.now() - 30 * 86400e3);
  const young = sus.map((r) => ({ ...r, m: g.members.cache.get(r.author_id) })).filter((r) => r.m && !r.m.user.bot && r.m.roles.cache.size <= 2 && Date.now() - r.m.user.createdTimestamp < 120 * 86400e3);
  if (young.length) lines.push(`Possible spam (new accounts posting links across channels, last 30 days): ${young.map((r) => `${r.author_name} (${r.n} msgs in ${r.chans} channels, account ${Math.round((Date.now() - r.m.user.createdTimestamp) / 86400e3)} days old)`).join('; ')}.`);
  const hidden = [...g.channels.cache.values()].filter((c) => !c.isThread() && c.type !== ChannelType.GuildCategory && !c.permissionsFor(mine)?.has(P.ViewChannel));
  if (hidden.length) lines.push(`${hidden.length} channels are hidden from me, so this report can't cover them.`);
  lines.push('Suggested next steps are up to the operator: archive (moves to an Archive category, read-only, reversible), lock, delete (needs confirm), or leave.');
  return lines.join('\n');
}

// ---------- channels ----------

const CH_TYPES = { text: ChannelType.GuildText, voice: ChannelType.GuildVoice, category: ChannelType.GuildCategory, announcement: ChannelType.GuildAnnouncement, forum: ChannelType.GuildForum, stage: ChannelType.GuildStageVoice };

async function archiveCategory(ctx, reason) {
  const g = ctx.guild;
  const name = getSetting('archive_category_name') || 'Archive';
  let cat = g.channels.cache.find((c) => c.type === ChannelType.GuildCategory && norm(c.name) === norm(name));
  if (!cat) {
    cat = await g.channels.create({ name, type: ChannelType.GuildCategory, position: 999, reason,
      permissionOverwrites: [{ id: g.id, deny: [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads, P.AddReactions] }, { id: me(ctx).id, allow: [P.ViewChannel, P.SendMessages, P.ManageChannels] }] });
  }
  return cat;
}

async function overwritesFor(ctx, { private_to_roles, private_to_users }) {
  const g = ctx.guild;
  const ow = [{ id: g.id, type: OverwriteType.Role, deny: [P.ViewChannel] }, { id: me(ctx).id, type: OverwriteType.Member, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageChannels] }];
  for (const r of [].concat(private_to_roles || [])) { const role = findRole(r, ctx); if (!role) throw new Error(`no role "${r}"`); ow.push({ id: role.id, type: OverwriteType.Role, allow: [P.ViewChannel, P.ReadMessageHistory, P.SendMessages] }); }
  for (const u of [].concat(private_to_users || [])) { const m = await findMember(u, ctx); if (!m) throw new Error(`no member "${u}"`); ow.push({ id: m.id, type: OverwriteType.Member, allow: [P.ViewChannel, P.ReadMessageHistory, P.SendMessages] }); }
  return ow;
}

export async function manage_channel(args, ctx) {
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action || '').toLowerCase();
  const reason = reasonFor(ctx, args.reason);
  const g = ctx.guild;
  const permErr = need(ctx, 'ManageChannels'); if (permErr) return permErr;

  if (action === 'create') {
    const type = CH_TYPES[String(args.type || 'text').toLowerCase()] ?? ChannelType.GuildText;
    if (!args.name) return 'Not done: a new channel needs a name.';
    let parent = null;
    if (args.category && type !== ChannelType.GuildCategory) {
      parent = await findChannel(args.category, ctx, { threads: false });
      if (parent?.ambiguous) return `Not done: category "${args.category}" could be ${parent.ambiguous.join(' / ')}.`;
      if (!parent || parent.type !== ChannelType.GuildCategory) return `Not done: no category "${args.category}".`;
    }
    let permissionOverwrites;
    try { permissionOverwrites = args.private_to_roles || args.private_to_users ? await overwritesFor(ctx, args) : undefined; } catch (e) { return `Not done: ${e.message}.`; }
    if (ctx.dryRun) return `[dry run] Created ${TYPE_NAMES[type]} channel "${args.name}"${parent ? ` in "${parent.name}"` : ''}${permissionOverwrites ? ' (private)' : ''}.`;
    const c = await g.channels.create({ name: args.name, type, parent: parent?.id, topic: args.topic || undefined, rateLimitPerUser: args.slowmode_seconds || undefined, permissionOverwrites, reason });
    const id = record(ctx, 'manage_channel', 'create', c.id, args, null, `created ${label(c)}`);
    invalidatePlaces();
    return `Created ${label(c)} <#${c.id}>${parent ? ` in "${parent.name}"` : ''}${permissionOverwrites ? `, private to ${[...(args.private_to_roles || []), ...(args.private_to_users || [])].join(', ')}` : ''}. (admin action #${id}, undo deletes it if it's still empty)`;
  }

  const c = await findChannel(args.channel, ctx, { threads: false });
  if (!c) return `Not done: no channel or category "${args.channel}".`;
  if (c.ambiguous) return `Not done: "${args.channel}" could be ${c.ambiguous.join(' / ')}. If the asker's words settle it ("under Archive", "the channel", "the category"), call again with "<name> in <category>" or "category <name>"; otherwise ask which. Either way, say so in the reply.`;
  if (c.isThread?.()) return 'Not done: that is a thread; use manage_thread.';
  if (!c.permissionsFor(me(ctx))?.has(P.ViewChannel)) return `Not done: I can't see ${label(c)}.`;
  const before = snapChannel(c);
  const done = (what, undoable = true) => {
    const id = record(ctx, 'manage_channel', action, c.id, args, undoable ? before : null, what);
    invalidatePlaces();
    return `${what}. (admin action #${id}${undoable ? ', undoable' : ''})`;
  };
  const dry = (what) => `[dry run] ${what}.`;

  switch (action) {
    case 'clone': {
      if (c.type === ChannelType.GuildCategory) return 'Not done: Discord does not clone categories; create a new one.';
      if (ctx.dryRun) return dry(`Cloned ${label(c)}`);
      const n = await c.clone({ name: args.name || `${c.name}-copy`, reason });
      const id = record(ctx, 'manage_channel', 'create', n.id, args, null, `cloned ${label(c)} as ${label(n)}`);
      invalidatePlaces();
      return `Cloned ${label(c)} as <#${n.id}> (same permissions, topic, slowmode and category; no messages). (admin action #${id}, undo deletes it if it's still empty)`;
    }
    case 'rename': {
      if (!args.name) return 'Not done: new name missing.';
      if (ctx.dryRun) return dry(`Renamed ${label(c)} to "${args.name}"`);
      await c.setName(args.name, reason); return done(`Renamed ${before.name} to ${label(c)}`);
    }
    case 'set_topic': {
      if (ctx.dryRun) return dry(`Set the topic of ${label(c)}`);
      await c.setTopic(args.topic || null, reason); return done(`Set the topic of ${label(c)} to "${truncate(args.topic || '', 120)}"`);
    }
    case 'slowmode': {
      const s = Math.max(0, Math.min(21600, Math.round(+args.slowmode_seconds || 0)));
      if (ctx.dryRun) return dry(`Slowmode ${s}s on ${label(c)}`);
      await c.setRateLimitPerUser(s, reason); return done(`Slowmode on ${label(c)} set to ${s ? `${s} seconds` : 'off'}`);
    }
    case 'move': {
      const top = !args.category || /^(none|no category|top|top level|uncategorized|-)$/i.test(String(args.category).trim());
      const cat = top ? null : await findChannel(args.category, ctx, { threads: false });
      if (!top && (!cat || cat.ambiguous || cat.type !== ChannelType.GuildCategory)) return `Not done: no single category "${args.category}".`;
      if (ctx.dryRun) return dry(`Moved ${label(c)} to ${cat ? `"${cat.name}"` : 'no category'}`);
      await c.setParent(cat?.id || null, { lockPermissions: !!args.sync_permissions, reason });
      if (args.position !== undefined) await c.setPosition(+args.position, { reason });
      return done(`Moved ${label(c)} to ${cat ? `"${cat.name}"` : 'the top level'}${args.sync_permissions ? ' and synced its permissions' : ''}`);
    }
    case 'position': {
      if (ctx.dryRun) return dry(`Moved ${label(c)} to position ${args.position}`);
      await c.setPosition(+args.position || 0, { reason }); return done(`Moved ${label(c)} to position ${args.position}`);
    }
    case 'lock': case 'unlock': {
      const lock = action === 'lock';
      if (ctx.dryRun) return dry(`${lock ? 'Locked' : 'Unlocked'} ${label(c)}`);
      await c.permissionOverwrites.edit(g.id, { SendMessages: lock ? false : null, SendMessagesInThreads: lock ? false : null, CreatePublicThreads: lock ? false : null, AddReactions: lock ? false : null }, { reason });
      await c.permissionOverwrites.edit(me(ctx).id, { SendMessages: true, ViewChannel: true }, { reason }).catch(() => {});
      return done(`${lock ? 'Locked' : 'Unlocked'} ${label(c)}: ${lock ? 'people can still read it, nobody but mods can post' : 'posting is back to normal'}`);
    }
    case 'archive': {
      if (c.type === ChannelType.GuildCategory) return 'Not done: archive works on channels; to clear a category, archive its channels then delete it.';
      if (ctx.dryRun) return dry(`Archived ${label(c)} (moved to the Archive category, read-only)`);
      const cat = await archiveCategory(ctx, reason);
      await c.permissionOverwrites.edit(me(ctx).id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }, { reason }).catch(() => {});
      await c.permissionOverwrites.edit(g.id, { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false, AddReactions: false }, { reason });
      await c.setParent(cat.id, { lockPermissions: false, reason });
      return done(`Archived ${label(c)}: moved to "${cat.name}" and made read-only (same people can still read it)`);
    }
    case 'make_private': case 'set_access': {
      let ow;
      try { ow = await overwritesFor(ctx, args); } catch (e) { return `Not done: ${e.message}.`; }
      if (ctx.dryRun) return dry(`Made ${label(c)} private to ${[...(args.private_to_roles || []), ...(args.private_to_users || [])].join(', ')}`);
      await c.permissionOverwrites.set(ow, reason);
      const names = ow.slice(2).map((o) => (o.type === OverwriteType.Role ? `@${g.roles.cache.get(o.id)?.name}` : g.members.cache.get(o.id)?.displayName || o.id));
      return done(`${label(c)} is now private: only ${names.join(', ') || 'admins'} (plus admins and me) can see it`);
    }
    case 'allow': case 'deny': {
      const who = args.role ? findRole(args.role, ctx) : args.member ? await findMember(args.member, ctx) : null;
      if (!who) return `Not done: say which role or member to ${action}.`;
      const flags = [].concat(args.permissions || ['view']).map((p) => ({ view: 'ViewChannel', read: 'ViewChannel', send: 'SendMessages', post: 'SendMessages', threads: 'SendMessagesInThreads', history: 'ReadMessageHistory', react: 'AddReactions', connect: 'Connect', speak: 'Speak' }[norm(p)] || p)).filter((p) => P[p] !== undefined);
      if (!flags.length) return 'Not done: permissions must be like view, send, threads, history, react, connect, speak.';
      // Kick, ban, timeout and the like are server-wide: a channel or category override with them does nothing
      // (on Dec 9 it "gave" VPs kick/ban on the board / exec category and told the president they could now ban).
      const serverOnly = flags.filter((f) => SERVER_ONLY_PERMS.has(f));
      const chanFlags = flags.filter((f) => !SERVER_ONLY_PERMS.has(f));
      const skipped = serverOnly.length ? ` Not applied: ${serverOnly.join(', ')} only work on the role itself (Server Settings > Roles), never on a channel or category, so this did not give anyone those.` : '';
      if (!chanFlags.length) return `Not done: ${serverOnly.join(', ')} are server-wide permissions; a channel or category override can't grant them. They have to be set on the role itself in Server Settings > Roles.`;
      if (ctx.dryRun) return dry(`${action} ${chanFlags.join(', ')} for ${who.name || who.displayName} in ${label(c)}`) + skipped;
      await c.permissionOverwrites.edit(who.id, Object.fromEntries(chanFlags.map((f) => [f, action === 'allow'])), { reason });
      return done(`${action === 'allow' ? 'Allowed' : 'Denied'} ${chanFlags.join(', ')} for ${who.name || who.displayName} in ${label(c)}`) + skipped;
    }
    case 'sync_permissions': {
      if (!c.parent) return 'Not done: it has no category to sync with.';
      if (ctx.dryRun) return dry(`Synced ${label(c)} with "${c.parent.name}"`);
      await c.lockPermissions(); return done(`Synced ${label(c)}'s permissions with "${c.parent.name}"`);
    }
    case 'delete': {
      const a = lastActivity(c.id);
      const kids = c.type === ChannelType.GuildCategory ? c.children.cache.size : 0;
      if (kids) return `Not done: category "${c.name}" still has ${kids} channels. Move or delete them first.`;
      const summary = `delete ${label(c)} for good (${a.n || 0} messages${a.t ? `, last ${fmtTime(a.t, true)}` : ''}). This can't be undone; archive is the reversible option`;
      const wait = needConfirm(ctx, 'manage_channel', args, summary); if (wait) return wait;
      if (ctx.dryRun) return dry(`Deleted ${label(c)}`);
      await c.delete(reason);
      const id = record(ctx, 'manage_channel', 'delete', c.id, args, before, `deleted ${before.name}`);
      invalidatePlaces();
      return `Deleted ${before.name}. (admin action #${id}, not undoable)`;
    }
    default: return `Not done: unknown channel action "${action}".`;
  }
}

// ---------- threads ----------

export async function manage_thread(args, ctx) {
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action || '').toLowerCase();
  const reason = reasonFor(ctx, args.reason);
  if (action === 'bulk_archive' || action === 'bulk_lock') {
    const parent = await findChannel(args.channel, ctx, { threads: false });
    if (!parent || parent.ambiguous || parent.isThread?.()) return `Not done: no single channel "${args.channel}".`;
    const permErr = need(ctx, 'ManageThreads', parent); if (permErr) return permErr;
    const idle = args.idle_days === undefined || args.idle_days === null ? 14 : Math.max(0, +args.idle_days || 0);
    const active = await parent.threads.fetchActive().catch(() => null);
    const targets = [...(active?.threads?.values() || [])].filter((t) => t.parentId === parent.id && (t.lastMessage?.createdTimestamp || lastActivity(t.id).t || t.createdTimestamp) < Date.now() - idle * 86400e3);
    if (!targets.length) return `No open threads in ${label(parent)} idle ${idle}+ days.`;
    if (ctx.dryRun) return `[dry run] Would ${action === 'bulk_lock' ? 'lock and archive' : 'archive'} ${targets.length} threads in ${label(parent)}: ${targets.map((t) => `"${t.name}"`).join(', ')}.`;
    const done = [];
    for (const t of targets) {
      try {
        const b = snapChannel(t);
        if (action === 'bulk_lock') await t.setLocked(true, reason);
        await t.setArchived(true, reason);
        record(ctx, 'manage_thread', action === 'bulk_lock' ? 'lock' : 'archive', t.id, { thread: t.id }, b, `archived "${t.name}"`);
        done.push(`"${t.name}"`);
      } catch (e) { done.push(`"${t.name}" (failed: ${e.message})`); }
    }
    return `${action === 'bulk_lock' ? 'Locked and archived' : 'Archived'} ${done.length} threads in ${label(parent)}: ${done.join(', ')}. Each is undoable from admin_log.`;
  }
  const t = await findChannel(args.thread, ctx, { categories: false });
  if (!t) return `Not done: no thread "${args.thread}".`;
  if (t.ambiguous) return `Not done: "${args.thread}" could be ${t.ambiguous.join(' / ')}. Ask which.`;
  if (!t.isThread?.()) {
    // People call channels threads all the time ("delete the old-projects thread"). Do what they meant.
    if (['archive', 'lock', 'unlock', 'rename', 'delete'].includes(action)) {
      ctx.adminCount = Math.max(0, (ctx.adminCount || 1) - 1);
      return manage_channel({ ...args, channel: t.id, thread: undefined }, ctx);
    }
    return `Not done: ${label(t)} is a channel, not a thread; use manage_channel for ${action}.`;
  }
  const permErr = need(ctx, 'ManageThreads', t.parent); if (permErr) return permErr;
  const before = snapChannel(t);
  const done = (what, undoable = true) => `${what}. (admin action #${record(ctx, 'manage_thread', action, t.id, args, undoable ? before : null, what)}${undoable ? ', undoable' : ''})`;
  if (ctx.dryRun) return `[dry run] ${action} ${label(t)}.`;
  switch (action) {
    case 'archive': await t.setArchived(true, reason); return done(`Archived ${label(t)}`);
    case 'unarchive': await t.setArchived(false, reason); return done(`Reopened ${label(t)}`);
    case 'lock': if (t.archived) await t.setArchived(false, reason); await t.setLocked(true, reason); await t.setArchived(true, reason); return done(`Locked and archived ${label(t)} (only mods can reopen it)`);
    case 'unlock': if (t.archived) await t.setArchived(false, reason); await t.setLocked(false, reason); return done(`Unlocked ${label(t)}`);
    case 'rename': if (!args.name) return 'Not done: new name missing.'; await t.setName(args.name, reason); return done(`Renamed "${before.name}" to ${label(t)}`);
    case 'add_member': case 'remove_member': {
      const m = await findMember(args.member, ctx);
      if (!m) return `Not done: no member "${args.member}".`;
      if (action === 'add_member') await t.members.add(m.id); else await t.members.remove(m.id);
      return done(`${action === 'add_member' ? 'Added' : 'Removed'} ${m.displayName} ${action === 'add_member' ? 'to' : 'from'} ${label(t)}`, false);
    }
    case 'delete': {
      const a = lastActivity(t.id);
      const wait = needConfirm(ctx, 'manage_thread', args, `delete ${label(t)} for good (${a.n || 0} messages)`); if (wait) return wait;
      await t.delete(reason);
      return `Deleted ${before.name}. (admin action #${record(ctx, 'manage_thread', 'delete', t.id, args, null, `deleted thread ${before.name}`)}, not undoable)`;
    }
    default: return `Not done: unknown thread action "${action}".`;
  }
}

// ---------- roles ----------

export async function manage_role(args, ctx) {
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action || '').toLowerCase();
  const reason = reasonFor(ctx, args.reason);
  const g = ctx.guild;
  const permErr = need(ctx, 'ManageRoles'); if (permErr && action !== 'list_members') return permErr;

  if (action === 'create') {
    if (!args.name) return 'Not done: role name missing.';
    if (ctx.dryRun) return `[dry run] Created role "${args.name}".`;
    const r = await g.roles.create({ name: args.name, ...(args.color ? { colors: { primaryColor: args.color } } : {}), hoist: !!args.hoist, mentionable: !!args.mentionable, permissions: [], reason });
    return `Created role ${r.name} <${r.id}> with no extra permissions. (admin action #${record(ctx, 'manage_role', 'create', r.id, args, null, `created role ${r.name}`)}, undo deletes it)`;
  }
  const role = findRole(args.role, ctx);
  if (!role) return `Not done: no role "${args.role}". Roles: ${[...g.roles.cache.values()].filter((r) => r.id !== g.id).map((r) => r.name).join(', ')}.`;

  if (action === 'list_members') {
    const ms = [...role.members.values()].filter((m) => !m.user.bot);
    return `${role.name}: ${ms.length} members${ms.length <= 60 ? `: ${ms.map((m) => m.displayName).join(', ')}` : ''}.`;
  }
  const blk = roleBlocker(role, ctx);
  if (blk) return `Not done: ${blk}.`;

  if (action === 'edit') {
    const before = { name: role.name, colors: { primaryColor: role.hexColor }, hoist: role.hoist, mentionable: role.mentionable };
    const patch = {};
    if (args.name) patch.name = args.name;
    if (args.color) patch.colors = { primaryColor: args.color };
    if (args.hoist !== undefined) patch.hoist = !!args.hoist;
    if (args.mentionable !== undefined) patch.mentionable = !!args.mentionable;
    if (!Object.keys(patch).length) return 'Not done: nothing to change (name, color, hoist, mentionable).';
    if (ctx.dryRun) return `[dry run] Edited role ${role.name}: ${JSON.stringify(patch)}.`;
    await role.edit({ ...patch, reason });
    return `Updated role ${role.name}: ${Object.entries(patch).map(([k, v]) => `${k === 'colors' ? 'color' : k} ${k === 'colors' ? v.primaryColor : v}`).join(', ')}. (admin action #${record(ctx, 'manage_role', 'edit', role.id, args, before, `edited ${role.name}`)}, undoable)`;
  }
  if (action === 'delete') {
    const wait = needConfirm(ctx, 'manage_role', args, `delete role "${role.name}" (${role.members.size} members lose it). Not undoable`); if (wait) return wait;
    if (ctx.dryRun) return `[dry run] Deleted role ${role.name}.`;
    const name = role.name; await role.delete(reason);
    return `Deleted role ${name}. (admin action #${record(ctx, 'manage_role', 'delete', role.id, args, null, `deleted role ${name}`)}, not undoable)`;
  }
  if (action === 'add' || action === 'remove') {
    // Targets: named members, everyone holding another role, and/or everyone with no roles at all.
    let targets = [];
    for (const s of [].concat(args.members || [])) {
      const m = await findMember(s, ctx);
      if (!m) return `Not done: no member "${s}".`;
      targets.push(m);
    }
    if (args.from_role) {
      const fr = findRole(args.from_role, ctx);
      if (!fr) return `Not done: no role "${args.from_role}".`;
      targets.push(...fr.members.values());
    }
    if (args.members_without_roles) targets.push(...[...g.members.cache.values()].filter((m) => m.roles.cache.size <= 1));
    targets = [...new Map(targets.filter((m) => !m.user.bot).map((m) => [m.id, m])).values()];
    targets = targets.filter((m) => (action === 'add' ? !m.roles.cache.has(role.id) : m.roles.cache.has(role.id)));
    if (!targets.length) return `Nothing to do: ${action === 'add' ? 'they already have' : "they don't have"} ${role.name}.`;
    const fromRole = args.from_role ? findRole(args.from_role, ctx) : null;
    const asked = ctx.question == null || askNamesRoleChange(ctx.question, { role, targets, fromRole, askerId: ctx.asker?.id });
    if (targets.length > BULK_CONFIRM || (action === 'remove' && role.id === cfg.mtsRoleId) || !asked) {
      const wait = needConfirm(ctx, 'manage_role', args, `${action} role "${role.name}" ${action === 'add' ? 'to' : 'from'} ${targets.length} member${targets.length === 1 ? '' : 's'} (${targets.slice(0, 12).map((m) => m.displayName).join(', ')}${targets.length > 12 ? ', …' : ''})${asked ? '' : '. Their message did not name this role and these people, so show them exactly who gets what'}`);
      if (wait) return wait;
    }
    if (ctx.dryRun) return `[dry run] ${action === 'add' ? 'Gave' : 'Removed'} ${role.name} ${action === 'add' ? 'to' : 'from'} ${targets.length}: ${targets.slice(0, 15).map((m) => m.displayName).join(', ')}.`;
    if (targets.length > 10) {
      // Big batches run in the background so the answer doesn't wait on Discord rate limits.
      const id = record(ctx, 'manage_role', action, role.id, { ...args, count: targets.length }, { members: targets.map((m) => m.id), role: role.id }, `started: ${action} ${role.name} for ${targets.length}`, 'running');
      (async () => {
        let ok = 0, fail = 0;
        for (const m of targets) {
          try { if (action === 'add') await m.roles.add(role, reason); else await m.roles.remove(role, reason); ok++; } catch { fail++; }
        }
        q("UPDATE admin_actions SET status = 'done', result = ? WHERE id = ?").run(`${action} ${role.name}: ${ok} done, ${fail} failed`, id);
      })();
      return `Started: ${action === 'add' ? 'giving' : 'removing'} ${role.name} ${action === 'add' ? 'to' : 'from'} ${targets.length} members in the background (about ${Math.ceil(targets.length / 4)} seconds). (admin action #${id}, undoable; admin_log shows when it's finished)`;
    }
    for (const m of targets) { if (action === 'add') await m.roles.add(role, reason); else await m.roles.remove(role, reason); }
    const id = record(ctx, 'manage_role', action, role.id, args, { members: targets.map((m) => m.id), role: role.id }, `${action} ${role.name}: ${targets.map((m) => m.displayName).join(', ')}`);
    invalidatePlaces();
    return `${action === 'add' ? 'Gave' : 'Removed'} ${role.name} ${action === 'add' ? 'to' : 'from'} ${targets.map((m) => `<@${m.id}>`).join(', ')}. (admin action #${id}, undoable)`;
  }
  return `Not done: unknown role action "${action}".`;
}

// ---------- moderation ----------

export async function moderate(args, ctx) {
  if (hooks.modPlus && hooks.modPlusActions.has(String(args.action || '').toLowerCase())) return hooks.modPlus(args, ctx);
  const cap = countAction(ctx); if (cap) return cap;
  const action = String(args.action || '').toLowerCase();
  const reason = reasonFor(ctx, args.reason);
  const g = ctx.guild;

  if (action === 'purge') {
    const c = await findChannel(args.channel || 'here', ctx, { categories: false });
    if (!c || c.ambiguous) return `Not done: no single channel "${args.channel}".`;
    const permErr = need(ctx, 'ManageMessages', c.isThread?.() ? c.parent : c); if (permErr) return permErr;
    const count = Math.max(1, Math.min(200, +args.count || 20));
    const from = args.from_member ? await findMember(args.from_member, ctx) : null;
    if (args.from_member && !from) return `Not done: no member "${args.from_member}".`;
    const needle = args.contains ? String(args.contains).toLowerCase() : null;
    const afterId = String(args.after || '').match(/(\d{15,})\D*$/)?.[1] || null;
    let picked = [], before = String(args.before || '').match(/(\d{15,})\D*$/)?.[1] || undefined;
    for (let i = 0; i < 5 && picked.length < count; i++) {
      const batch = await c.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (!batch.size) break;
      before = batch.last().id;
      for (const m of batch.values()) {
        if (m.id === ctx.triggerMessageId) continue;
        if (from && m.author.id !== from.id) continue;
        if (args.bots_only && !m.author.bot) continue;
        if (needle && !(m.content || '').toLowerCase().includes(needle)) continue;
        if (args.humans_only && m.author.bot) continue;
        if (args.links && !/https?:\/\/|discord\.gg\//i.test(m.content || '')) continue;
        if (args.attachments && !m.attachments.size) continue;
        if (args.images && ![...m.attachments.values()].some((a) => /^image\//.test(a.contentType || ''))) continue;
        if (args.embeds && !m.embeds.length) continue;
        if (args.mentions && !m.mentions.users.size && !m.mentions.everyone) continue;
        if (afterId && BigInt(m.id) <= BigInt(afterId)) continue;
        picked.push(m);
        if (picked.length >= count) break;
      }
    }
    picked = picked.filter((m) => Date.now() - m.createdTimestamp < 14 * 86400e3 - 60_000);
    if (!picked.length) return 'Nothing matched (Discord only bulk-deletes messages under 14 days old).';
    const wait = needConfirm(ctx, 'moderate', args, `delete ${picked.length} messages in ${label(c)}${from ? ` from ${from.displayName}` : ''}${needle ? ` containing "${needle}"` : ''} (newest: "${truncate(picked[0].content || '[attachment]', 60)}")`);
    if (wait) return wait;
    if (ctx.dryRun) return `[dry run] Deleted ${picked.length} messages in ${label(c)}.`;
    const res = await c.bulkDelete(picked.map((m) => m.id), true);
    return `Deleted ${res.size} messages in ${label(c)}. (admin action #${record(ctx, 'moderate', 'purge', c.id, args, null, `purged ${res.size}`)}, not undoable)`;
  }

  if (action === 'pin' || action === 'unpin' || action === 'delete_message') {
    const mm = String(args.message || '').match(/channels\/\d+\/(\d+)\/(\d+)/);
    if (!mm) return 'Not done: pass the message link.';
    const c = await ctx.client.channels.fetch(mm[1]).catch(() => null);
    const msg = c ? await c.messages.fetch(mm[2]).catch(() => null) : null;
    if (!msg) return 'Not done: I can\'t open that message.';
    if (ctx.dryRun) return `[dry run] ${action} on "${truncate(msg.content, 60)}".`;
    if (action === 'delete_message') {
      const permErr = msg.author.id === me(ctx).id ? null : need(ctx, 'ManageMessages', c.isThread?.() ? c.parent : c); if (permErr) return permErr;
      const wait = msg.author.id === me(ctx).id ? null : needConfirm(ctx, 'moderate', args, `delete ${msg.author.username}'s message "${truncate(msg.content, 80)}" in ${label(c)}`); if (wait) return wait;
      await msg.delete();
      return `Deleted the message. (admin action #${record(ctx, 'moderate', 'delete_message', msg.id, args, null, `deleted message by ${msg.author.username}`)})`;
    }
    const permErr = need(ctx, 'PinMessages', c.isThread?.() ? c.parent : c) && need(ctx, 'ManageMessages', c.isThread?.() ? c.parent : c); if (permErr) return permErr;
    if (action === 'pin') await msg.pin(reason); else await msg.unpin(reason);
    return `${action === 'pin' ? 'Pinned' : 'Unpinned'} the message in ${label(c)}. (admin action #${record(ctx, 'moderate', action, msg.id, args, { channel: c.id }, action)}, undoable)`;
  }

  const m = await findMember(args.member, ctx);
  if (!m) return `Not done: no member "${args.member}".`;
  if (m.id === me(ctx).id) {
    if (action !== 'nickname') return 'Not done: that is me.';
    const before = { nick: m.nickname };
    if (ctx.dryRun) return `[dry run] Set my nickname to "${args.nickname || ''}".`;
    await m.setNickname(args.nickname || null, reason);
    return `Set my nickname to "${args.nickname || '(none)'}". (admin action #${record(ctx, 'moderate', 'nickname', m.id, args, before, 'nickname')}, undoable)`;
  }
  if (m.id === g.ownerId || m.permissions.has(P.Administrator) || isOperator(m)) return `Not done: ${m.displayName} is an admin or operator; I don't moderate them.`;
  if (m.roles.highest.comparePositionTo(me(ctx).roles.highest) >= 0) return `Not done: ${m.displayName}'s role is above mine.`;
  switch (action) {
    case 'timeout': {
      const permErr = need(ctx, 'ModerateMembers'); if (permErr) return permErr;
      const mins = Math.max(1, Math.min(40320, Math.round(+args.minutes || 60)));
      if (ctx.dryRun) return `[dry run] Timed out ${m.displayName} for ${mins} min.`;
      await m.timeout(mins * 60_000, reason);
      return `Timed out ${m.displayName} for ${mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins} min`} (until ${fmtTime(Date.now() + mins * 60_000)}). (admin action #${record(ctx, 'moderate', 'timeout', m.id, args, { member: m.id }, `timeout ${mins}m`)}, undo removes it)`;
    }
    case 'untimeout': {
      const permErr = need(ctx, 'ModerateMembers'); if (permErr) return permErr;
      if (ctx.dryRun) return `[dry run] Removed ${m.displayName}'s timeout.`;
      await m.timeout(null, reason);
      return `Removed ${m.displayName}'s timeout. (admin action #${record(ctx, 'moderate', 'untimeout', m.id, args, null, 'untimeout')})`;
    }
    case 'nickname': {
      const permErr = need(ctx, 'ManageNicknames'); if (permErr) return permErr;
      const before = { nick: m.nickname };
      if (ctx.dryRun) return `[dry run] Set ${m.user.username}'s nickname to "${args.nickname || ''}".`;
      await m.setNickname(args.nickname || null, reason);
      return `Set ${m.user.username}'s nickname to "${args.nickname || '(none)'}". (admin action #${record(ctx, 'moderate', 'nickname', m.id, args, before, 'nickname')}, undoable)`;
    }
    case 'kick': {
      const permErr = need(ctx, 'KickMembers'); if (permErr) return permErr;
      const wait = needConfirm(ctx, 'moderate', args, `kick ${m.displayName} (@${m.user.username}, joined ${fmtTime(m.joinedTimestamp, true)}) from the server`); if (wait) return wait;
      if (ctx.dryRun) return `[dry run] Kicked ${m.displayName}.`;
      await m.kick(reason);
      return `Kicked ${m.displayName}. They can rejoin with an invite. (admin action #${record(ctx, 'moderate', 'kick', m.id, args, null, 'kick')})`;
    }
    case 'ban': {
      const permErr = need(ctx, 'BanMembers'); if (permErr) return permErr;
      const days = Math.max(0, Math.min(7, +args.delete_days || 0));
      const wait = needConfirm(ctx, 'moderate', args, `ban ${m.displayName} (@${m.user.username})${days ? ` and delete their last ${days} days of messages` : ''}`); if (wait) return wait;
      if (ctx.dryRun) return `[dry run] Banned ${m.displayName}.`;
      await g.members.ban(m.id, { reason, deleteMessageSeconds: days * 86400 });
      return `Banned ${m.displayName}. (admin action #${record(ctx, 'moderate', 'ban', m.id, args, { member: m.id }, 'ban')}, undo unbans)`;
    }
    default: return `Not done: unknown moderation action "${action}".`;
  }
}

// ---------- auto-roles on join ----------

export function autoRoleConfig() {
  try { return JSON.parse(getSetting('auto_roles') || 'null'); } catch { return null; }
}

export async function auto_roles(args, ctx) {
  const action = String(args.action || 'show').toLowerCase();
  const g = ctx.guild;
  const cur = autoRoleConfig() || { enabled: false, roles: [] };
  const show = (c) => `Auto-roles: ${c.enabled ? 'ON' : 'off'}. New members get ${c.roles.length ? c.roles.map((id) => g.roles.cache.get(id)?.name || id).join(', ') : '(no roles set)'}${c.min_account_age_days ? `; accounts younger than ${c.min_account_age_days} days are held${c.review_channel ? ` and flagged in <#${c.review_channel}>` : ''} instead` : ''}${c.welcome_channel ? `; welcome message in <#${c.welcome_channel}>: "${truncate(c.welcome_text || DEFAULT_WELCOME, 160)}"` : ''}. Since ${c.since ? fmtTime(c.since, true) : 'n/a'}.`;
  if (action === 'show') return show(cur);
  const permErr = need(ctx, 'ManageRoles'); if (permErr && action !== 'disable') return permErr;
  if (action === 'disable') {
    if (ctx.dryRun) return '[dry run] Auto-roles off.';
    setSetting('auto_roles', JSON.stringify({ ...cur, enabled: false }));
    record(ctx, 'auto_roles', 'disable', '', args, cur, 'disabled');
    return show({ ...cur, enabled: false });
  }
  if (action === 'set') {
    const roles = [];
    for (const r of [].concat(args.roles || [])) {
      const role = findRole(r, ctx);
      const blk = roleBlocker(role, ctx);
      if (blk) return `Not done: ${r}: ${blk}.`;
      if (role.id === cfg.mtsRoleId || role.permissions.has(P.ManageMessages) || role.permissions.has(P.ManageChannels)) return `Not done: "${role.name}" carries access or mod powers; I won't hand it to everyone who joins.`;
      roles.push(role.id);
    }
    if (!roles.length && !cur.roles.length) return 'Not done: which role(s) should new members get? (e.g. "member")';
    let welcome = cur.welcome_channel || null, review = cur.review_channel || null;
    if (args.welcome_channel !== undefined) {
      if (!args.welcome_channel || /^(none|off)$/i.test(args.welcome_channel)) welcome = null;
      else { const c = await findChannel(args.welcome_channel, ctx, { categories: false }); if (!c || c.ambiguous) return `Not done: no single channel "${args.welcome_channel}".`; welcome = c.id; }
    }
    if (args.review_channel) { const c = await findChannel(args.review_channel, ctx, { categories: false }); if (!c || c.ambiguous) return `Not done: no single channel "${args.review_channel}".`; review = c.id; }
    const next = {
      enabled: true, roles: roles.length ? roles : cur.roles, since: cur.enabled ? cur.since : Date.now(),
      min_account_age_days: args.min_account_age_days !== undefined ? Math.max(0, +args.min_account_age_days || 0) : (cur.min_account_age_days || 0),
      welcome_channel: welcome, welcome_text: args.welcome_text !== undefined ? args.welcome_text : cur.welcome_text, review_channel: review || ctx.channelId,
    };
    if (ctx.dryRun) return `[dry run] ${show(next)}`;
    setSetting('auto_roles', JSON.stringify(next));
    record(ctx, 'auto_roles', 'set', '', args, cur, 'set');
    return `${show(next)} (from now on; use action backfill for people who already joined without a role)`;
  }
  if (action === 'backfill') {
    const c = cur.enabled ? cur : null;
    if (!c?.roles?.length) return 'Not done: turn auto-roles on first (action set with the roles).';
    const missing = [...g.members.cache.values()].filter((m) => !m.user.bot && !m.pending && m.roles.cache.size <= 1);
    if (!missing.length) return 'Nobody is missing a role.';
    const wait = missing.length > BULK_CONFIRM ? needConfirm(ctx, 'auto_roles', args, `give ${c.roles.map((id) => g.roles.cache.get(id)?.name).join(', ')} to the ${missing.length} members who have no roles (joined ${fmtTime(Math.min(...missing.map((m) => m.joinedTimestamp)), true)} to ${fmtTime(Math.max(...missing.map((m) => m.joinedTimestamp)), true)})`) : null;
    if (wait) return wait;
    if (ctx.dryRun) return `[dry run] Backfill ${missing.length} members.`;
    const id = record(ctx, 'auto_roles', 'backfill', '', { count: missing.length }, { members: missing.map((m) => m.id), roles: c.roles }, `started backfill of ${missing.length}`, 'running');
    (async () => {
      let ok = 0, fail = 0;
      for (const m of missing) { try { await m.roles.add(c.roles, reasonFor(ctx, 'auto-role backfill')); ok++; } catch { fail++; } }
      q("UPDATE admin_actions SET status = 'done', result = ? WHERE id = ?").run(`backfill: ${ok} done, ${fail} failed`, id);
    })();
    return `Started: giving ${c.roles.map((rid) => g.roles.cache.get(rid)?.name).join(', ')} to ${missing.length} members with no roles, in the background (about ${Math.ceil(missing.length / 4)} seconds). (admin action #${id}, undoable)`;
  }
  return `Not done: unknown auto_roles action "${action}".`;
}

const DEFAULT_WELCOME = 'Welcome to Agentic AI @ UIUC, {user}. Lectures, build nights and events land in #announcements; say hi in #general.';

// Called on GuildMemberAdd (and by the periodic sweep for anyone who joined while the bot was offline).
export async function applyAutoRoles(member, { sweep = false } = {}) {
  const c = autoRoleConfig();
  if (!c?.enabled || !c.roles?.length || member.user.bot || member.guild.id !== cfg.guildId) return;
  if (member.pending) return; // finish Discord's membership screening first; GuildMemberUpdate retries
  const roles = c.roles.filter((id) => !member.roles.cache.has(id) && member.guild.roles.cache.has(id));
  if (!roles.length) return;
  const ageDays = (Date.now() - member.user.createdTimestamp) / 86400e3;
  if (c.min_account_age_days && ageDays < c.min_account_age_days) {
    if (sweep) return;
    if (c.review_channel) {
      const ch = await member.client.channels.fetch(c.review_channel).catch(() => null);
      await ch?.send({ content: `-# auto-roles held: <@${member.id}> (@${member.user.username}) joined with a ${Math.max(0, Math.round(ageDays))}-day-old account. Ask me to "give ${member.user.username} member" if they're legit.`, allowedMentions: { parse: [] } }).catch(() => {});
    }
    return;
  }
  try {
    await member.roles.add(roles, 'Elon Musk bot: auto-role on join');
    q(`INSERT INTO admin_actions (ts, operator_id, operator_name, tool, action, target, params, before, result, status) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(Date.now(), 'auto', 'auto-roles', 'auto_roles', 'join', member.id, '{}', JSON.stringify({ members: [member.id], roles }), `gave ${roles.length} role(s) to ${member.user.username}`, 'done');
  } catch (e) { console.warn('[auto-roles]', member.user.username, e.message); return; }
  if (!sweep && c.welcome_channel) {
    const ch = await member.client.channels.fetch(c.welcome_channel).catch(() => null);
    const text = String(c.welcome_text || DEFAULT_WELCOME).replace(/\{user\}/g, `<@${member.id}>`).replace(/\{name\}/g, member.displayName);
    await ch?.send({ content: text, allowedMentions: { users: [member.id] } }).catch(() => {});
  }
}

export function startAutoRoleSweep(client) {
  setInterval(async () => {
    const c = autoRoleConfig();
    if (!c?.enabled) return;
    const g = client.guilds.cache.get(cfg.guildId);
    for (const m of g?.members?.cache?.values() || []) {
      if (m.user.bot || m.roles.cache.size > 1 || (c.since && m.joinedTimestamp < c.since)) continue;
      await applyAutoRoles(m, { sweep: true }).catch(() => {});
    }
  }, 30 * 60_000).unref?.();
}

// ---------- log, undo, confirm ----------

export async function admin_log(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  if (action === 'list') {
    // Only actions asked for from channels this place's whole audience can read (exec asks stay in exec).
    const parentOf = (id) => q('SELECT parent_id, is_thread FROM channels WHERE id = ?').get(id || '');
    const okHere = (r) => !ctx.place || !r.channel_id || ctx.place.allowed.has(r.channel_id) || ctx.place.allowed.has(parentOf(r.channel_id)?.parent_id) || r.channel_id === ctx.channelId;
    const rows = q('SELECT * FROM admin_actions ORDER BY id DESC LIMIT 200').all().filter(okHere).slice(0, Math.min(+args.limit || 15, 40));
    if (!rows.length) return 'No admin actions yet.';
    return rows.map((r) => `#${r.id} ${fmtTime(r.ts, true)} ${r.operator_name}: ${r.tool}.${r.action} ${r.result ? `(${truncate(r.result, 140)})` : ''}${r.status !== 'done' ? ` [${r.status}]` : ''}${r.undone_at ? ' [undone]' : r.before ? ' [undoable]' : ''}`).join('\n');
  }
  if (action !== 'undo') return `Not done: unknown admin_log action "${action}".`;
  // "Undo that": everything one ask did, newest first (a partial undo on Dec 9 left a role it had handed out).
  if (args.batch) {
    const r0 = q('SELECT * FROM admin_actions WHERE id = ?').get(+args.id);
    if (!r0) return `No admin action #${args.id}.`;
    const rows = r0.answer_id
      ? q("SELECT id FROM admin_actions WHERE answer_id = ? AND undone_at IS NULL AND tool != 'admin_log' ORDER BY id DESC").all(r0.answer_id)
      : q("SELECT id FROM admin_actions WHERE operator_id = ? AND channel_id = ? AND ABS(ts - ?) < 120000 AND undone_at IS NULL AND tool != 'admin_log' ORDER BY id DESC").all(r0.operator_id, r0.channel_id, r0.ts);
    if (!rows.length) return `Nothing left to undo from the ask behind #${r0.id}.`;
    const out = [];
    for (const { id } of rows) out.push(await admin_log({ action: 'undo', id }, ctx));
    return `Undo of the whole ask behind #${r0.id} (${rows.length} actions):\n${out.map((x) => `- ${x}`).join('\n')}`;
  }
  const cap = countAction(ctx); if (cap) return cap;
  const r = q('SELECT * FROM admin_actions WHERE id = ?').get(+args.id);
  if (!r) return `No admin action #${args.id}.`;
  if (r.undone_at) return `#${r.id} was already undone.`;
  if (!r.before && !['create'].includes(r.action) && !hooks.undoPlus?.handles(r)) return `#${r.id} (${r.tool}.${r.action}) can't be undone.`;
  const b = r.before ? JSON.parse(r.before) : null;
  const reason = reasonFor(ctx, `undo #${r.id}`);
  const g = ctx.guild;
  if (ctx.dryRun) return `[dry run] Undid #${r.id}.`;
  try {
    if (hooks.undoPlus?.handles(r)) { const res = await hooks.undoPlus(r, b, ctx, reason); if (res !== true) return res; }
    else if (r.tool === 'manage_channel' && r.action === 'create') {
      const c = await ctx.client.channels.fetch(r.target).catch(() => null);
      if (!c) return 'It is already gone.';
      if (lastActivity(c.id).n) return `Not done: ${label(c)} has messages now; delete it explicitly if you mean it.`;
      await c.delete(reason);
    } else if ((r.tool === 'manage_channel' || r.tool === 'manage_thread') && b) {
      const c = await ctx.client.channels.fetch(r.target).catch(() => null);
      if (!c) return 'That channel no longer exists.';
      await restoreChannel(c, b, reason);
    } else if ((r.tool === 'manage_role' && (r.action === 'add' || r.action === 'remove')) || (r.tool === 'auto_roles' && (r.action === 'backfill' || r.action === 'join'))) {
      const roleIds = b.roles || [b.role];
      for (const id of b.members) {
        const m = await g.members.fetch(id).catch(() => null);
        if (!m) continue;
        if (r.action === 'remove') await m.roles.add(roleIds, reason).catch(() => {}); else await m.roles.remove(roleIds, reason).catch(() => {});
      }
    } else if (r.tool === 'manage_role' && r.action === 'create') {
      const role = g.roles.cache.get(r.target); if (role) await role.delete(reason);
    } else if (r.tool === 'manage_role' && r.action === 'edit') {
      const role = g.roles.cache.get(r.target); if (role) await role.edit({ ...b, reason });
    } else if (r.tool === 'auto_roles') {
      setSetting('auto_roles', JSON.stringify(b));
    } else if (r.tool === 'moderate') {
      if (r.action === 'timeout') { const m = await g.members.fetch(r.target).catch(() => null); await m?.timeout(null, reason); }
      else if (r.action === 'ban') await g.members.unban(r.target, reason);
      else if (r.action === 'nickname') { const m = await g.members.fetch(r.target).catch(() => null); await m?.setNickname(b.nick ?? null, reason); }
      else if (r.action === 'pin' || r.action === 'unpin') { const c = await ctx.client.channels.fetch(b.channel); const msg = await c.messages.fetch(r.target); if (r.action === 'pin') await msg.unpin(reason); else await msg.pin(reason); }
      else return `#${r.id} can't be undone.`;
    } else return `#${r.id} can't be undone.`;
  } catch (e) { return `Undo of #${r.id} failed: ${e.message}`; }
  q('UPDATE admin_actions SET undone_at = ? WHERE id = ?').run(Date.now(), r.id);
  invalidatePlaces();
  record(ctx, 'admin_log', 'undo', String(r.id), args, null, `undid #${r.id} (${r.tool}.${r.action})`);
  return `Undid admin action #${r.id} (${r.tool}.${r.action}: ${truncate(r.result || '', 100)}).`;
}

// Discord's own refusals, in words an operator can act on.
export function wrap(fn) {
  return async (args, ctx) => {
    try { return await fn(args, ctx); } catch (e) {
      if (e?.name === 'RateLimitError' || e?.constructor?.name === 'RateLimitError') return `Not done: Discord rate limit, try again in about ${Math.ceil(Math.max(e.timeToReset || 0, e.retryAfter || 0, e.sublimitTimeout || 0, 60000) / 60000)} min. (Renames and topic edits are capped at 2 per 10 minutes per channel.)`;
      if (e?.code === 50013) return `Not done: Discord says I'm missing a permission for that (${e.method || ''} ${e.url?.split('/v10')[1] || ''}). Usually a channel override blocks me or the target sits above my role; giving my role Administrator, or moving it higher in Server Settings > Roles, fixes it.`;
      if (e?.code === 50001) return 'Not done: I can\'t see that channel (Missing Access).';
      if (e?.code === 10003 || e?.code === 10008 || e?.code === 10007 || e?.code === 10011) return `Not done: it no longer exists (${e.message}).`;
      if (e?.code === 50035) return `Not done: Discord rejected the values: ${e.message}`;
      throw e;
    }
  };
}

export const RUNNERS = {};
// Any operator may say yes to an action waiting in the same channel (they could have asked for it themselves).
// A yes never reaches across channels, and an answer can't confirm what it parked itself.
// A bare reply that answers a waiting go-ahead (index.js lets it through without an @ when something waits).
export const GO_AHEAD = /^\s*(?:yes|yep|yeah|yup|ya|ye|y|sure|ok(?:ay)?|confirm(?:ed)?|do it|go ahead|go for it|send it|delete (?:it|them|both)|no|nope|nah|cancel|stop|don'?t|nvm|never ?mind)\b[^\n]{0,40}$/i;
const SAYS_YES = /\b(yes|yep|yeah|yup|ya|ye|y|sure|ok|okay|k|confirm(ed)?|do it|go ahead|go for it|send it|approved?|proceed|delete (it|them|both|all)|both|all of them|lgtm)\b/i;
const SAYS_NO = /\b(no|nope|nah|cancel|stop|don'?t|do not|nvm|never ?mind|hold (on|off)|wait|abort)\b/i;

// A runner result that changed nothing.
const RUN_FAILED = /^(?:Not |Could not|No |Nothing|Tool error|NEEDS CONFIRMATION)/;

export async function confirm_admin_action(args, ctx) {
  const want = ctx.dryRun ? 'dry-pending' : 'pending';
  // A waiting action runs only on someone actually saying yes now. The model once confirmed an older
  // waiting delete while answering a brand-new request.
  if (typeof ctx.question === 'string') {
    if (args.cancel ? !SAYS_NO.test(ctx.question) : !SAYS_YES.test(ctx.question))
      return `Not done: this message isn't a ${args.cancel ? 'no' : 'yes'} to the waiting action. Leave it waiting (or ask), and handle what they asked now.`;
  }
  const code = String(args.code || '').toUpperCase().trim();
  const fresh = (p) => p && !(p.answer_id && p.answer_id === ctx.answerId);
  let list;
  if (code) list = [q('SELECT * FROM admin_pending WHERE code = ?').get(code)].filter(Boolean);
  else {
    const here = pendingHere(ctx.channelId, { dry: !!ctx.dryRun }).filter(fresh);
    const mine = here.filter((p) => p.operator_id === ctx.asker.id);
    list = args.all ? here : [mine[0] || here[0]].filter(Boolean);
  }
  if (!list.length || list.some((p) => p.status !== want)) return `No pending action${code ? ` with code ${code}` : ''} waiting in this channel.`;
  if (args.cancel) {
    for (const p of list) q("UPDATE admin_pending SET status = 'cancelled' WHERE code = ?").run(p.code);
    return `Cancelled, nothing changed: ${list.map((p) => p.summary).join('; ')}.`;
  }
  const ok = [], out = [];
  for (const p of list) {
    if (!fresh(p)) { out.push(`Not done: ${p.summary}. It was asked for in this same message; it needs a yes in a later one.`); continue; }
    if (p.channel_id && p.channel_id !== ctx.channelId) { out.push(`Not done: ${p.summary}. That was asked for in another channel; say yes there.`); continue; }
    if (Date.now() - p.ts > CONFIRM_MS) { q("UPDATE admin_pending SET status = 'expired' WHERE code = ?").run(p.code); out.push(`Not done: ${p.summary}. It expired (15 minutes); ask again.`); continue; }
    q("UPDATE admin_pending SET status = 'confirmed' WHERE code = ?").run(p.code);
    const run = RUNNERS[p.tool];
    if (!run) { out.push(`Not done: unknown pending tool ${p.tool}.`); continue; }
    const by = p.operator_id === ctx.asker.id ? '' : ` (asked by ${ctx.guild?.members?.cache?.get(p.operator_id)?.displayName || 'another operator'}, confirmed by ${ctx.asker.name})`;
    // Each item answers for itself. A missing permission on the second of two deletes used to throw past the
    // first one's result, and "Not done: missing a permission" didn't say which item it was about.
    let r;
    try { r = String(await wrap(run)(JSON.parse(p.args), { ...ctx, confirmed: true, adminCount: 0 }) ?? ''); } catch (e) { r = `Not done: ${e?.message || e}`; }
    if (RUN_FAILED.test(r)) {
      q("UPDATE admin_pending SET status = 'failed' WHERE code = ?").run(p.code);
      out.push(`Not done: ${p.summary}: ${r.replace(/^Not done:\s*/i, '')}${by}`);
    } else ok.push(`${r}${by}`);
  }
  // What happened first, then what didn't. The answer's claim check reads a result that opens with "Not done" as
  // nothing done, so a success after a failure would otherwise go unreported.
  return [...ok, ...out].join('\n');
}
Object.assign(RUNNERS, { manage_channel, manage_thread, manage_role, moderate, auto_roles });

export const ADMIN_TOOLS = Object.fromEntries(Object.entries({ server_info, cleanup_report, manage_channel, manage_thread, manage_role, moderate, auto_roles, admin_log, confirm_admin_action }).map(([k, f]) => [k, wrap(f)]));
