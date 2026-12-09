// Live end-to-end test of every admin tool against a THROWAWAY server (never the club server).
// Usage: GUILD_ID=<test guild> OPERATOR_ID=<your user id> DB_PATH=/tmp/admin-test.db node scripts/admin-live-test.js
// Needs DISCORD_TOKEN in the environment and the bot invited to the test guild with the admin permissions.
import { Client, GatewayIntentBits, ChannelType, PermissionFlagsBits as P } from 'discord.js';

// Set PROD_GUILD_ID to your real server's id so this script refuses to run there by accident.
const CLUB = process.env.PROD_GUILD_ID || '';
const guildId = process.env.GUILD_ID;
const opId = process.env.OPERATOR_ID;
if (!guildId || guildId === CLUB) { console.error('Refusing: set GUILD_ID to a throwaway test server, not the club server.'); process.exit(1); }
process.env.OPERATOR_USER_IDS = opId;
process.env.OPERATOR_ROLE_IDS = '';
process.env.MTS_ROLE_ID = '';
process.env.DB_PATH = process.env.DB_PATH || '/tmp/admin-test.db';

const { ADMIN_TOOLS, applyAutoRoles, isOperator } = await import('../src/admin.js');
const { bindClient, placeFor, invalidatePlaces } = await import('../src/place.js');
const { upsertChannel } = await import('../src/db.js');

const client = new Client({ rest: { rejectOnRateLimit: (r) => r.method !== 'GET' && Math.max(r.timeToReset || 0, r.retryAfter || 0, r.sublimitTimeout || 0) > 20_000 }, intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
await client.login(process.env.DISCORD_TOKEN);
await new Promise((r) => (client.isReady() ? r() : client.once('clientReady', r)));
bindClient(client);
const guild = await client.guilds.fetch(guildId);
await guild.members.fetch();
await guild.channels.fetch();
const member = await guild.members.fetch(opId);
const general = guild.channels.cache.find((c) => c.type === ChannelType.GuildText);

let fails = 0, n = 0, answer = 0;
const ctxFor = async (extra = {}) => ({
  client, guild, member, asker: { id: member.id, name: member.displayName }, channelId: general.id,
  place: await placeFor(general, { fresh: true }).catch(() => null), dryRun: false, isOperator: true, answerId: `t${++answer}`, triggerMessageId: null, ...extra,
});
async function step(name, tool, args, expect, extra) {
  n++;
  let out;
  try { out = await ADMIN_TOOLS[tool](args, await ctxFor(extra)); } catch (e) { out = `THREW ${e.stack}`; }
  const ok = expect instanceof RegExp ? expect.test(out) : expect(out);
  if (!ok) fails++;
  console.log(`\n${ok ? 'PASS' : 'FAIL'} ${n}. ${name}\n  ${String(out).replace(/\n/g, '\n  ').slice(0, 1400)}`);
  return out;
}
const codeOf = (s) => s.match(/code ([A-Z0-9]{4})/)?.[1];
const idOf = (s) => +(s.match(/admin action #(\d+)/)?.[1] || 0);
const refresh = async () => { await new Promise((r) => setTimeout(r, 700)); invalidatePlaces(); }; // gateway events keep the cache current
const ch = (name) => guild.channels.cache.find((c) => c.name === name);
const check = (name, cond, detail = '') => { n++; if (!cond) fails++; console.log(`\n${cond ? 'PASS' : 'FAIL'} ${n}. ${name}${detail ? `\n  ${detail}` : ''}`); };

for (const c of [...guild.channels.cache.values()]) if (['Projects', 'Archive', 'old-chat', 'older-chat', 'temp-voice', 'topic-chat', 'dup'].includes(c.name)) await c.delete('admin test reset').catch(() => {});
for (const r of [...guild.roles.cache.values()]) if (r.name === 'member') await r.delete('admin test reset').catch(() => {});
await guild.channels.fetch();
console.log('operator?', isOperator(member), '| guild', guild.name, '| members', guild.memberCount);

// ---- read-only ----
await step('server_info', 'server_info', {}, /My permissions/);
await step('cleanup_report', 'cleanup_report', { idle_days: 30 }, /Cleanup report/);

// ---- channels ----
await step('create category', 'manage_channel', { action: 'create', type: 'category', name: 'Projects' }, /Created/);
await refresh();
const cr = await step('create text channel in category', 'manage_channel', { action: 'create', name: 'old-chat', category: 'Projects', topic: 'temp' }, /Created/);
await refresh();
const oc = ch('old-chat');
check('channel exists in Projects', oc && oc.parent?.name === 'Projects', oc ? `parent=${oc.parent?.name}` : 'missing');
const rn = await step('rename', 'manage_channel', { action: 'rename', channel: 'old-chat', name: 'older-chat' }, /older-chat/);
await refresh();
await step('create topic-chat', 'manage_channel', { action: 'create', name: 'topic-chat', category: 'Projects' }, /Created/);
await refresh();
await step('set_topic', 'manage_channel', { action: 'set_topic', channel: 'topic-chat', topic: 'archived soon' }, /topic/i);
await step('slowmode', 'manage_channel', { action: 'slowmode', channel: 'older-chat', slowmode_seconds: 30 }, /30/);
await step('move out of category', 'manage_channel', { action: 'move', channel: 'older-chat', category: 'none' }, /Moved|no category/i);
await refresh();
await step('move back', 'manage_channel', { action: 'move', channel: 'older-chat', category: 'Projects' }, /Moved/);
await step('position', 'manage_channel', { action: 'position', channel: 'older-chat', position: 0 }, /position/i);
const lk = await step('lock', 'manage_channel', { action: 'lock', channel: 'older-chat' }, /Locked/);
await refresh();
check('lock denies SendMessages for @everyone', ch('older-chat')?.permissionOverwrites.cache.get(guild.id)?.deny.has(P.SendMessages));
await step('unlock', 'manage_channel', { action: 'unlock', channel: 'older-chat' }, /Unlocked/);
await step('make_private to me', 'manage_channel', { action: 'make_private', channel: 'older-chat', private_to_users: ['me'] }, /private/i);
await refresh();
check('private: @everyone denied view, operator allowed', ch('older-chat')?.permissionOverwrites.cache.get(guild.id)?.deny.has(P.ViewChannel) && ch('older-chat')?.permissionOverwrites.cache.get(member.id)?.allow.has(P.ViewChannel));
await step('allow send for a member', 'manage_channel', { action: 'allow', channel: 'older-chat', member: 'me', permissions: ['send', 'threads'] }, /Allow|allow/);
await step('deny react for @everyone', 'manage_channel', { action: 'deny', channel: 'older-chat', role: '@everyone', permissions: ['react'] }, /Deny|deny|@everyone|everyone/);
await step('sync_permissions', 'manage_channel', { action: 'sync_permissions', channel: 'older-chat' }, /Synced/);
const ar = await step('archive', 'manage_channel', { action: 'archive', channel: 'older-chat' }, /Archive/);
await refresh();
check('archived into Archive category, read-only', ch('older-chat')?.parent?.name === 'Archive' && ch('older-chat')?.permissionOverwrites.cache.get(guild.id)?.deny.has(P.SendMessages), `parent=${ch('older-chat')?.parent?.name}`);
await step('undo archive', 'admin_log', { action: 'undo', id: idOf(ar) }, /Undid/);
await refresh();
check('undo restored it to Projects', ch('older-chat')?.parent?.name === 'Projects', `parent=${ch('older-chat')?.parent?.name}`);
await step('undo rename', 'admin_log', { action: 'undo', id: idOf(rn) }, /Undid/);
await refresh();
check('undo rename restored old-chat', !!ch('old-chat'));
await step('ambiguous / missing channel', 'manage_channel', { action: 'rename', channel: 'does-not-exist', name: 'x' }, /Not done|No channel|no channel/i);
const del = await step('delete asks for confirmation', 'manage_channel', { action: 'delete', channel: 'old-chat' }, /NEEDS CONFIRMATION/);
const code = codeOf(del);
await step('confirm in the same answer is refused', 'confirm_admin_action', { code }, /own next message/, { answerId: `t${answer}` });
// make the pending row's answer id match to simulate same-answer confirm
await step('confirm by someone else is refused', 'confirm_admin_action', { code }, /only the person/, { asker: { id: '1', name: 'rando' } });
await step('confirm works in a later message', 'confirm_admin_action', { code }, /Deleted/);
await refresh();
check('old-chat is gone', !ch('old-chat'));
await step('confirm twice is refused', 'confirm_admin_action', { code }, /No pending/);
const vc = await step('create voice channel', 'manage_channel', { action: 'create', type: 'voice', name: 'temp-voice', category: 'Projects' }, /Created/);
await step('undo create (empty) deletes it', 'admin_log', { action: 'undo', id: idOf(vc) }, /Undid/);
await refresh();
check('temp-voice gone', !ch('temp-voice'));

// ---- threads ----
const seed = await general.send('thread seed for admin test');
const th = await seed.startThread({ name: 'admin-test-thread' });
await th.send('hello from the thread');
upsertChannel(th);
await refresh();
const tr = await step('thread rename', 'manage_thread', { action: 'rename', thread: 'admin-test-thread', name: 'renamed-thread' }, /renamed-thread|Renamed|rename/i);
await step('thread lock', 'manage_thread', { action: 'lock', thread: th.id }, /lock/i);
await th.fetch();
check('thread locked', th.locked === true, `locked=${th.locked} archived=${th.archived}`);
await step('thread unlock', 'manage_thread', { action: 'unlock', thread: th.id }, /unlock/i);
await step('thread add_member', 'manage_thread', { action: 'add_member', thread: th.id, member: 'me' }, /Added|add/i);
await step('thread remove_member', 'manage_thread', { action: 'remove_member', thread: th.id, member: 'me' }, /Removed|remove/i);
await step('thread archive', 'manage_thread', { action: 'archive', thread: th.id }, /archive/i);
await step('thread unarchive', 'manage_thread', { action: 'unarchive', thread: th.id }, /Reopened|unarchive/i);
await step('undo thread rename', 'admin_log', { action: 'undo', id: idOf(tr) }, /Undid/);
await th.fetch();
check('thread name restored', th.name === 'admin-test-thread', th.name);
await step('bulk_archive idle threads in #general (idle 0 days)', 'manage_thread', { action: 'bulk_archive', channel: general.id, idle_days: 0 }, /Archived|archived|thread/i);
const td = await step('thread delete asks for confirmation', 'manage_thread', { action: 'delete', thread: th.id }, /NEEDS CONFIRMATION/);
await step('thread delete confirmed', 'confirm_admin_action', { code: codeOf(td) }, /Deleted|deleted/);

// ---- roles ----
const rc = await step('role create', 'manage_role', { action: 'create', name: 'member', color: '#5865F2' }, /Created/);
await step('role edit', 'manage_role', { action: 'edit', role: 'member', hoist: true, mentionable: false, color: '#ED4245' }, /Updated role member: .*color #ED4245/i);
const ra = await step('role add to me', 'manage_role', { action: 'add', role: 'member', members: ['me'] }, /Gave|gave/);
await member.fetch(true);
check('operator has member role', member.roles.cache.some((r) => r.name === 'member'));
await step('role list_members', 'manage_role', { action: 'list_members', role: 'member' }, /1|member/);
await step('undo role add', 'admin_log', { action: 'undo', id: idOf(ra) }, /Undid/);
await member.fetch(true);
check('undo removed member role', !member.roles.cache.some((r) => r.name === 'member'));
await step('add role to members_without_roles', 'manage_role', { action: 'add', role: 'member', members_without_roles: true }, /Gave|gave|nobody|No one|0/i);
await member.fetch(true);
await step('remove role from_role', 'manage_role', { action: 'remove', role: 'member', from_role: 'member' }, /Removed|removed|nobody|No one/i);
await step('refuse assigning a role above me', 'manage_role', { action: 'add', role: 'Elon Musk', members: ['me'] }, /Not done|managed|above/);

// ---- auto-roles ----
await step('auto_roles show (off)', 'auto_roles', { action: 'show' }, /off/);
await step('auto_roles set member + welcome', 'auto_roles', { action: 'set', roles: ['member'], welcome_channel: general.id, welcome_text: 'Welcome {user} (test, {name})' }, /ON/);
await member.fetch(true);
await applyAutoRoles(member);
await member.fetch(true);
check('applyAutoRoles gave member on join', member.roles.cache.some((r) => r.name === 'member'));
const recent = await general.messages.fetch({ limit: 3 });
check('welcome message posted', [...recent.values()].some((m) => m.content.startsWith('Welcome <@')), [...recent.values()].map((m) => m.content).join(' | ').slice(0, 200));
await step('auto_roles set min age 99999 days (hold)', 'auto_roles', { action: 'set', min_account_age_days: 99999 }, /held/);
await member.roles.remove(guild.roles.cache.find((r) => r.name === 'member'));
await member.fetch(true);
await applyAutoRoles(member);
await member.fetch(true);
check('young-account hold: no role given', !member.roles.cache.some((r) => r.name === 'member'));
const held = await general.messages.fetch({ limit: 2 });
check('hold flagged in review channel', [...held.values()].some((m) => m.content.includes('auto-roles held')));
await step('auto_roles set min age 0', 'auto_roles', { action: 'set', min_account_age_days: 0 }, /ON/);
const bf = await step('auto_roles backfill', 'auto_roles', { action: 'backfill' }, /Started|Nobody/);
await new Promise((r) => setTimeout(r, 3000));
await member.fetch(true);
check('backfill gave member to operator', member.roles.cache.some((r) => r.name === 'member'));
await step('auto_roles disable', 'auto_roles', { action: 'disable' }, /off/);
await step('auto_roles refuses a mod-power role', 'auto_roles', { action: 'set', roles: ['Elon Musk'] }, /Not done/);
const rd = await step('role delete asks for confirmation', 'manage_role', { action: 'delete', role: 'member' }, /NEEDS CONFIRMATION/);
await step('role delete confirmed', 'confirm_admin_action', { code: codeOf(rd) }, /Deleted/);

// ---- moderation ----
const m1 = await general.send('pin me');
const link = `https://discord.com/channels/${guild.id}/${general.id}/${m1.id}`;
const pn = await step('pin', 'moderate', { action: 'pin', message: link }, /pin/i);
await m1.fetch();
check('message pinned', m1.pinned === true);
await step('undo pin', 'admin_log', { action: 'undo', id: idOf(pn) }, /Undid/);
await m1.fetch();
check('message unpinned by undo', m1.pinned === false);
await step('delete_message of my own (no confirm)', 'moderate', { action: 'delete_message', message: link }, /Deleted|deleted/);
for (let i = 0; i < 3; i++) await general.send(`purge me ${i}`);
const pg = await step('purge asks for confirmation', 'moderate', { action: 'purge', channel: general.id, count: 3, contains: 'purge me' }, /NEEDS CONFIRMATION/);
await step('purge confirmed', 'confirm_admin_action', { code: codeOf(pg) }, /Deleted 3/);
await step('timeout an operator is refused', 'moderate', { action: 'timeout', member: 'me', minutes: 5 }, /Not done|never|operator|admin/i);
await step('kick an operator is refused', 'moderate', { action: 'kick', member: 'me' }, /Not done|never|operator|admin|owner/i);
await step('nickname for myself (bot)', 'moderate', { action: 'nickname', member: client.user.id, nickname: 'Elon (test)' }, /Set my nickname/);
const d1 = await guild.channels.create({ name: 'dup' }); const d2 = await guild.channels.create({ name: 'dup' });
await step('duplicate exact names are ambiguous', 'manage_channel', { action: 'rename', channel: 'dup', name: 'x' }, /could be/i);
await d1.delete(); await d2.delete();

// ---- log ----
await step('admin_log list', 'admin_log', { action: 'list', limit: 40 }, /#\d+/);

// cleanup what's left: categories created
await refresh();
for (const name of ['topic-chat', 'Projects', 'Archive']) { const c = ch(name); if (c) await c.delete('admin test cleanup').catch(() => {}); }
console.log(`\n==== ${n - fails}/${n} passed`);
await client.destroy();
process.exit(fails ? 1 : 0);
