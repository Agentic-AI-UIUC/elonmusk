// Live end-to-end test of the admin-plus tools (MEE6/Dyno/Carl-bot parity) against a THROWAWAY server.
// Usage: GUILD_ID=<test guild> OPERATOR_ID=<your user id> DB_PATH=/tmp/admin-plus-test.db node scripts/admin-plus-live-test.js
import { Client, GatewayIntentBits, Partials, ChannelType, PermissionFlagsBits as P } from 'discord.js';

// Set PROD_GUILD_ID to your real server's id so this script refuses to run there by accident.
const CLUB = process.env.PROD_GUILD_ID || '';
const guildId = process.env.GUILD_ID;
const opId = process.env.OPERATOR_ID;
if (!guildId || guildId === CLUB) { console.error('Refusing: set GUILD_ID to a throwaway test server, not the club server.'); process.exit(1); }
process.env.OPERATOR_USER_IDS = opId;
process.env.OPERATOR_ROLE_IDS = '';
process.env.MTS_ROLE_ID = '';
process.env.DB_PATH = process.env.DB_PATH || '/tmp/admin-plus-test.db';
const MEE6 = '159985870458322944'; // a public bot account, never in this server: target for ban-by-id tests

const { ADMIN_TOOLS } = await import('../src/admin.js');
const { ADMIN_PLUS_TOOLS, PUBLIC_PLUS_TOOLS, handleComponent, startAdminPlus } = await import('../src/admin-plus.js');
const { bindClient, placeFor, invalidatePlaces } = await import('../src/place.js');
const { q } = await import('../src/db.js');
const T = { ...ADMIN_TOOLS, ...ADMIN_PLUS_TOOLS, ...PUBLIC_PLUS_TOOLS };

const client = new Client({
  rest: { rejectOnRateLimit: (r) => r.method !== 'GET' && Math.max(r.timeToReset || 0, r.retryAfter || 0, r.sublimitTimeout || 0) > 20_000 },
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildExpressions, GatewayIntentBits.GuildInvites, GatewayIntentBits.GuildScheduledEvents],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.GuildMember, Partials.User],
});
await client.login(process.env.DISCORD_TOKEN);
await new Promise((r) => (client.isReady() ? r() : client.once('clientReady', r)));
bindClient(client);
startAdminPlus(client);
const guild = await client.guilds.fetch(guildId);
await guild.members.fetch();
await guild.channels.fetch();
const member = await guild.members.fetch(opId);
const general = guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === 'general') || guild.channels.cache.find((c) => c.type === ChannelType.GuildText);

let fails = 0, n = 0, answer = 0;
const ctxFor = async (extra = {}) => ({
  client, guild, member, asker: { id: member.id, name: member.displayName }, channelId: general.id,
  place: await placeFor(general, { fresh: true }).catch(() => null), dryRun: false, isOperator: true, answerId: `p${++answer}`, triggerMessageId: null, ...extra,
});
async function step(name, tool, args, expect, extra) {
  n++;
  let out;
  try { out = await T[tool](args, await ctxFor(extra)); } catch (e) { out = `THREW ${e.stack}`; }
  const ok = expect instanceof RegExp ? expect.test(out) : expect(out);
  if (!ok) fails++;
  console.log(`\n${ok ? 'PASS' : 'FAIL'} ${n}. ${name}\n  ${String(out).replace(/\n/g, '\n  ').slice(0, 1200)}`);
  return String(out);
}
const check = (name, cond, detail = '') => { n++; if (!cond) fails++; console.log(`\n${cond ? 'PASS' : 'FAIL'} ${n}. ${name}${detail ? `\n  ${detail}` : ''}`); };
const codeOf = (s) => s.match(/code ([A-Z0-9]{4})/)?.[1];
const idOf = (s) => +(s.match(/admin action #(\d+)/)?.[1] || 0);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const refresh = async () => { await wait(700); invalidatePlaces(); };
const ch = (name) => guild.channels.cache.find((c) => c.name === name);
// Minimal stand-in for a button/select interaction from the operator.
const fakeI = (customId, extra = {}) => {
  const log = [];
  const i = {
    customId, guild, guildId: guild.id, user: member.user, member, client, channel: extra.channel || general, inGuild: () => true,
    deferred: false, replied: false, values: extra.values,
    reply: async (x) => { i.replied = true; log.push(x.content ?? x); }, update: async (x) => { log.push({ update: x }); },
    followUp: async (x) => { log.push(x.content ?? x); }, deferReply: async () => { i.deferred = true; }, editReply: async (x) => { log.push(x.content ?? x); },
  };
  return { i, log };
};

// reset leftovers from earlier runs
for (const c of [...guild.channels.cache.values()]) if (['mod-log', 'roles', 'general-copy', 'stars', 'tickets-here'].includes(c.name)) await c.delete('test reset').catch(() => {});
for (const r of [...guild.roles.cache.values()]) if (['pingme', 'gamer', 'staff'].includes(r.name)) await r.delete('test reset').catch(() => {});
for (const r of (await guild.autoModerationRules.fetch()).values()) await r.delete('test reset').catch(() => {});
for (const e of (await guild.emojis.fetch()).values()) if (e.name.startsWith('elontest')) await e.delete().catch(() => {});
await guild.bans.remove(MEE6).catch(() => {});
await guild.channels.fetch();

// ---- moderation ----
await step('warn an operator is refused', 'moderate', { action: 'warn', member: 'me', reason: 'test' }, /Not done/);
await step('voice mute an operator is refused', 'moderate', { action: 'voice_mute', member: 'me' }, /Not done/);
await step('dehoist (nobody eligible)', 'moderate', { action: 'dehoist' }, /Nobody|Dehoisted/);
const hb = await step('ban by id asks for confirmation', 'moderate', { action: 'ban', member: MEE6, reason: 'raid test' }, /NEEDS CONFIRMATION.*not in the server/);
await step('ban by id confirmed', 'confirm_admin_action', { code: codeOf(hb) }, /Banned/);
check('MEE6 is banned', !!(await guild.bans.fetch(MEE6).catch(() => null)));
await step('infractions shows the ban case', 'infractions', { action: 'list' }, /case #\d+ .*ban/);
await step('unban by id', 'moderate', { action: 'unban', member: MEE6 }, /Unbanned/);
check('MEE6 unbanned', !(await guild.bans.fetch({ user: MEE6, force: true }).catch(() => null)));
const tb = await step('tempban by id (slash-confirmed)', 'moderate', { action: 'tempban', member: MEE6, duration: '1m' }, /Banned for 1m/, { confirmed: true });
check('tempban queued an unban', !!q("SELECT 1 FROM timed_actions WHERE kind = 'unban' AND target = ? AND status = 'pending'").get(MEE6));
await step('undo tempban unbans', 'admin_log', { action: 'undo', id: idOf(tb) }, /Undid/);
check('unbanned after undo', !(await guild.bans.fetch({ user: MEE6, force: true }).catch(() => null)));
await step('escalation set', 'infractions', { action: 'escalation', rules: [{ warns: 3, action: 'timeout', minutes: 60 }, { warns: 5, action: 'kick' }] }, /3 warnings: timeout 1h; 5 warnings: kick/);
await step('escalation show', 'infractions', { action: 'escalation' }, /3 warnings/);
await step('staff note', 'infractions', { action: 'note', member: 'me', text: 'test note' }, /note case/);
await step('member record', 'infractions', { action: 'list', member: 'me' }, /note/);
await step('member_info', 'member_info', { member: 'me' }, /joined .*account created/);

// purge filters
const keep = await general.send('purge-test plain');
for (let i = 0; i < 2; i++) await general.send(`purge-test link https://example.com/${i}`);
const pg = await step('purge links only (needs confirm)', 'moderate', { action: 'purge', channel: general.id, count: 10, links: true, contains: 'purge-test' }, /NEEDS CONFIRMATION/);
await step('purge confirmed', 'confirm_admin_action', { code: codeOf(pg) }, /Deleted 2/);
check('non-link message survived', !!(await general.messages.fetch(keep.id).catch(() => null)));
await keep.delete().catch(() => {});

// ---- channels: clone ----
const cl = await step('clone #general', 'manage_channel', { action: 'clone', channel: general.id, name: 'general-copy' }, /Cloned/);
await refresh();
check('clone exists', !!ch('general-copy'));
await step('undo clone deletes it', 'admin_log', { action: 'undo', id: idOf(cl) }, /Undid/);

// ---- logging (staff-only channel) ----
await step('logging refuses a public channel', 'logging', { action: 'set', channel: general.id }, /public/);
await step('create private mod-log', 'manage_channel', { action: 'create', name: 'mod-log', private_to_users: ['me'] }, /Created/);
await refresh();
await step('logging set', 'logging', { action: 'set', channel: 'mod-log' }, /Logging messages, members, moderation, server/);
const del = await general.send('log me then delete');
q('INSERT OR REPLACE INTO messages (id, channel_id, author_id, author_name, author_bot, created_at, content) VALUES (?,?,?,?,?,?,?)').run(del.id, general.id, member.id, member.displayName, 0, Date.now(), 'log me then delete');
await del.delete();
await wait(2500);
const logMsgs = await ch('mod-log').messages.fetch({ limit: 10 });
check('mod-log got admin action entries', [...logMsgs.values()].some((m) => m.embeds[0]?.title?.startsWith('Admin action #')), [...logMsgs.values()].map((m) => m.embeds[0]?.title).join(' | '));

// ---- lockdown ----
const ld = await step('lockdown asks for confirmation', 'lockdown', { action: 'lock', notice: 'Test lockdown, back soon.' }, /NEEDS CONFIRMATION/);
const beforeOw = general.permissionOverwrites.cache.get(guild.id);
const beforeSnap = beforeOw ? `${beforeOw.allow.bitfield}/${beforeOw.deny.bitfield}` : 'none';
await step('lockdown confirmed', 'confirm_admin_action', { code: codeOf(ld) }, /Locked \d+ channels?/);
await refresh();
check('general is locked', general.permissionOverwrites.cache.get(guild.id)?.deny.has(P.SendMessages));
await step('lockdown status', 'lockdown', { action: 'status' }, /active/);
await step('lockdown unlock', 'lockdown', { action: 'unlock' }, /lifted/);
await refresh();
const afterOw = general.permissionOverwrites.cache.get(guild.id);
check('general overwrite restored exactly', (afterOw ? `${afterOw.allow.bitfield}/${afterOw.deny.bitfield}` : 'none') === beforeSnap, `${beforeSnap} vs ${afterOw ? `${afterOw.allow.bitfield}/${afterOw.deny.bitfield}` : 'none'}`);

// ---- automod ----
await step('automod list (empty)', 'automod', { action: 'list' }, /No AutoMod rules/);
await step('automod keyword rule with alert + timeout', 'automod', { action: 'create', type: 'keyword', name: 'bad words', keywords: ['badword', '*scamlink*'], alert_channel: 'mod-log', timeout: '5m', custom_message: 'Keep it clean.' }, /Created AutoMod rule/);
await step('automod invites rule', 'automod', { action: 'create', type: 'invites', name: 'no invites', alert_channel: 'mod-log' }, /Created/);
await step('automod spam rule', 'automod', { action: 'create', type: 'spam', name: 'spam' }, /Created/);
await step('automod mention spam rule', 'automod', { action: 'create', type: 'mention_spam', name: 'mention spam', mention_limit: 6 }, /max 6 mentions/);
await step('automod preset rule', 'automod', { action: 'create', type: 'preset', name: 'filters', presets: ['slurs', 'sexual'] }, /presets: slurs, sexual|presets: sexual, slurs/);
await step('automod disable', 'automod', { action: 'disable', rule: 'spam' }, /Disabled/);
await step('automod edit keywords', 'automod', { action: 'edit', rule: 'bad words', keywords: ['badword', 'worseword'] }, /worseword/);
const amd = await step('automod delete asks for confirmation', 'automod', { action: 'delete', rule: 'no invites' }, /NEEDS CONFIRMATION/);
const amdDone = await step('automod delete confirmed', 'confirm_admin_action', { code: codeOf(amd) }, /Deleted AutoMod rule/);
await step('undo the delete recreates it', 'admin_log', { action: 'undo', id: idOf(amdDone) }, /Undid/);
await step('automod list shows rules', 'automod', { action: 'list' }, (s) => /no invites/.test(s) && /bad words/.test(s) && /spam" .* off/.test(s));

// ---- role panel ----
await step('create role pingme', 'manage_role', { action: 'create', name: 'pingme' }, /Created/);
await step('create role gamer', 'manage_role', { action: 'create', name: 'gamer' }, /Created/);
await step('role panel refuses a power role', 'role_panel', { action: 'create', channel: general.id, roles: ['Elon Musk'] }, /Not done/);
const rp = await step('role panel create', 'role_panel', { action: 'create', channel: general.id, title: 'Test roles', roles: [{ role: 'pingme', emoji: '🔔' }, 'gamer'] }, /Posted role panel #(\d+)/);
const pid = +rp.match(/panel #(\d+)/)?.[1];
const pingme = guild.roles.cache.find((r) => r.name === 'pingme');
let f = fakeI(`rp:${pid}:${pingme.id}`);
await handleComponent(f.i);
await member.fetch(true);
check('button gave pingme', member.roles.cache.has(pingme.id), f.log.join(' | '));
f = fakeI(`rp:${pid}:${pingme.id}`);
await handleComponent(f.i);
await member.fetch(true);
check('second click removed pingme', !member.roles.cache.has(pingme.id), f.log.join(' | '));
await step('role panel to single-choice menu', 'role_panel', { action: 'edit', panel: pid, mode: 'single', style: 'menu' }, /updated/);
const gamer = guild.roles.cache.find((r) => r.name === 'gamer');
f = fakeI(`rps:${pid}`, { values: [gamer.id] });
await handleComponent(f.i);
await member.fetch(true);
check('dropdown gave gamer', member.roles.cache.has(gamer.id), f.log.join(' | '));
f = fakeI(`rps:${pid}`, { values: [] });
await handleComponent(f.i);
await member.fetch(true);
check('empty dropdown removed gamer', !member.roles.cache.has(gamer.id), f.log.join(' | '));
await step('role panel list', 'role_panel', { action: 'list' }, /Test roles/);
await step('role panel delete', 'role_panel', { action: 'delete', panel: pid }, /Deleted role panel/);

// ---- announce + poll ----
const an = await step('announce embed + pin', 'announce', { action: 'send', channel: general.id, text: 'Test announcement', embed: { title: 'Launch', description: 'Starship test', color: '#ff0000', fields: [{ name: 'When', value: 'Now', inline: true }] }, pin: true }, /Posted in .*pinned/);
const anLink = an.match(/https:\/\/discord\.com\/channels\/\S+/)?.[0];
await step('announce edit', 'announce', { action: 'edit', message: anLink, text: 'Edited announcement' }, /Edited/);
const pollOut = await step('announce poll', 'announce', { action: 'send', channel: general.id, poll: { question: 'Best rocket?', answers: ['Starship', 'Falcon 9'], duration_hours: 1 } }, /\(poll\)/);
await step('end poll', 'announce', { action: 'end_poll', message: pollOut.match(/https:\/\/discord\.com\/channels\/\S+/)?.[0] }, /Poll ended/);
await step('undo announcement deletes it', 'admin_log', { action: 'undo', id: idOf(an) }, /Undid/);

// ---- events ----
const start = new Date(Date.now() + 2 * 86400e3).toISOString();
const ev = await step('event create', 'manage_event', { action: 'create', name: 'Elon test launch', start, location: 'Siebel CS 2405', description: 'test' }, /Created event/);
await step('event list', 'manage_event', { action: 'list' }, /Elon test launch/);
await step('event edit', 'manage_event', { action: 'edit', event: 'Elon test launch', location: 'ECEB 1002' }, /Updated/);
await step('undo event create deletes it', 'admin_log', { action: 'undo', id: idOf(ev) }, /Undid/);

// ---- invites ----
const inv = await step('invite create', 'manage_invite', { action: 'create', channel: general.id, expires_hours: 1, max_uses: 3 }, /discord\.gg\//);
await step('invite list', 'manage_invite', { action: 'list' }, /\/3 uses/);
await step('undo invite deletes it', 'admin_log', { action: 'undo', id: idOf(inv) }, /Undid/);

// ---- emoji ----
const em = await step('emoji add from URL', 'manage_emoji', { action: 'add', name: 'elontest', image_url: client.user.displayAvatarURL({ extension: 'png', size: 128 }) }, /Added/);
await step('emoji rename', 'manage_emoji', { action: 'rename', emoji: 'elontest', name: 'elontest2' }, /Renamed/);
const emd = await step('emoji delete asks for confirmation', 'manage_emoji', { action: 'delete', emoji: 'elontest2' }, /NEEDS CONFIRMATION/);
await step('emoji delete confirmed', 'confirm_admin_action', { code: codeOf(emd) }, /Deleted/);

// ---- giveaway ----
const gw = await step('giveaway start', 'giveaway', { action: 'start', channel: general.id, prize: 'A Tesla (test)', duration: '10m', winners: 1 }, /Giveaway #(\d+) live/);
const gid = +gw.match(/Giveaway #(\d+)/)?.[1];
f = fakeI(`gw:${gid}`);
await handleComponent(f.i);
check('entered the giveaway', !!q('SELECT 1 FROM giveaway_entries WHERE giveaway_id = ? AND user_id = ?').get(gid, member.id), JSON.stringify(f.log).slice(0, 200));
await step('giveaway end draws the operator', 'giveaway', { action: 'end', giveaway: gid }, new RegExp(`<@${member.id}>`));
await step('giveaway reroll (no one else)', 'giveaway', { action: 'reroll', giveaway: gid }, /no valid entries/);
await step('giveaway list', 'giveaway', { action: 'list' }, /A Tesla/);

// ---- tickets ----
await step('ticket panel', 'tickets', { action: 'create_panel', channel: general.id, title: 'Need help?' }, /Ticket panel #(\d+)/);
const tpid = q('SELECT id FROM ticket_panels ORDER BY id DESC LIMIT 1').get().id;
f = fakeI(`tk:${tpid}`);
await handleComponent(f.i);
const t = q("SELECT * FROM tickets WHERE panel_id = ? AND status = 'open'").get(tpid);
check('ticket thread opened', !!t, f.log.join(' | '));
if (t) {
  const th = await client.channels.fetch(t.thread_id);
  check('ticket is a private thread with the opener', th.type === ChannelType.PrivateThread && !!(await th.members.fetch({ member: member.id }).catch(() => null)));
  await step('ticket close', 'tickets', { action: 'close', ticket: th.id }, /Closed/);
  await th.delete().catch(() => {});
}

// ---- audit log, server, starboard ----
await step('audit log', 'audit_log', { limit: 10 }, /[A-Z][a-z]+(Create|Update|Delete)/);
await step('audit log filtered', 'audit_log', { type: 'RoleCreate', limit: 5 }, /RoleCreate pingme|RoleCreate gamer/);
await step('server show', 'manage_server', { action: 'show' }, /verification/);
const sv = await step('server verification medium', 'manage_server', { action: 'edit', verification_level: 'medium' }, /Updated verificationLevel/);
check('verification is medium', (await guild.fetch()).verificationLevel === 2);
await step('undo server settings', 'admin_log', { action: 'undo', id: idOf(sv) }, /Undid/);
await step('create stars channel', 'manage_channel', { action: 'create', name: 'stars' }, /Created/);
await refresh();
await step('starboard set', 'starboard', { action: 'set', channel: 'stars', threshold: 2 }, /Starboard on/);
await step('starboard show', 'starboard', { action: 'show' }, /2 ⭐/);
await step('starboard disable', 'starboard', { action: 'disable' }, /off/);

// ---- plain "yes" confirms the newest pending action (no code) ----
await general.send('yes-test message');
const ny = await step('purge parks for a yes', 'moderate', { action: 'purge', channel: general.id, count: 1, contains: 'yes-test' }, (s) => /NEEDS CONFIRMATION/.test(s) && !/confirm [A-Z0-9]{4}/.test(s));
const { pendingFor } = await import('../src/admin.js');
check('pending visible for this operator + channel', pendingFor(member.id, general.id).some((p) => p.code === codeOf(ny)));
await step('confirm without a code takes the newest', 'confirm_admin_action', {}, /Deleted 1/);
await general.send('dry-test message');
check('dry-run pending can never be confirmed live', await (async () => {
  const d = await T.moderate({ action: 'purge', channel: general.id, count: 1, contains: 'dry-test' }, await ctxFor({ dryRun: true }));
  const out = await T.confirm_admin_action({ code: codeOf(d) }, await ctxFor());
  return /No pending/.test(out);
})());

// ---- public place hides private channel names ----
const pub = await ctxFor();
check('test #general is a public place', !!pub.place?.public);
const si = await T.server_info({}, pub);
check('server_info in public hides mod-log', !/mod-log/.test(si));

// cleanup
for (const name of ['mod-log', 'stars']) await ch(name)?.delete('test cleanup').catch(() => {});
for (const r of (await guild.autoModerationRules.fetch()).values()) await r.delete('test cleanup').catch(() => {});
for (const r of [...guild.roles.cache.values()]) if (['pingme', 'gamer'].includes(r.name)) await r.delete('test cleanup').catch(() => {});
for (const m of (await general.messages.fetch({ limit: 50 })).values()) if (m.author.id === client.user.id) await m.delete().catch(() => {});
console.log(`\n==== ${n - fails}/${n} passed`);
await client.destroy();
process.exit(fails ? 1 : 0);
