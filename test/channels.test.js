import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, ChannelType } from 'discord.js';

process.env.GUILD_ID = process.env.GUILD_ID || 'GUILD';
const { cfg } = await import('../src/config.js');
cfg.guildId = 'GUILD';
const { modeForChannel, canAsk } = await import('../src/access.js');
const { askNamesRoleChange } = await import('../src/admin.js');
const { roleClaimUnchecked } = await import('../src/agent.js');

// A tiny server: @everyone reads by default; channels deny it with an overwrite.
const READ = P.ViewChannel | P.ReadMessageHistory;
const everyone = { id: 'GUILD', permissions: { bitfield: READ } };
const guild = { id: 'GUILD', roles: { everyone, cache: new Map([['GUILD', everyone]]) }, members: { me: null } };
const ow = (entries) => ({ cache: new Map(entries.map(([id, allow, deny]) => [id, { id, allow: { bitfield: allow }, deny: { bitfield: deny } }])) });
function chan(id, { type = ChannelType.GuildText, parentId = null, hidden = false, botCanSee = true } = {}) {
  return {
    id, type, parentId, guildId: 'GUILD', guild, isThread: () => false,
    permissionOverwrites: ow(hidden ? [['GUILD', 0n, P.ViewChannel]] : []),
    permissionsFor: (m) => ({ has: () => (m?.isBot ? botCanSee : !hidden) }),
  };
}
const thread = (id, parent, priv = false) => ({ id, parent, guildId: 'GUILD', guild, type: priv ? ChannelType.PrivateThread : ChannelType.PublicThread, isThread: () => true });
guild.members.me = { isBot: true };

test('answers wherever it can read, whatever the category (the exec move on Dec 9)', () => {
  const general = chan('G', { parentId: 'CHATS' });
  const exec = chan('E', { parentId: 'BOARD', hidden: true }); // moved out of the old MTS category
  const brandNew = chan('N', { parentId: 'SOMEWHERE-NEW' });
  const newPrivate = chan('NP', { hidden: true });
  assert.equal(modeForChannel(general), 'public');
  assert.equal(modeForChannel(exec), 'mts');
  assert.equal(modeForChannel(thread('T', exec)), 'mts');
  assert.equal(modeForChannel(brandNew), 'public');
  assert.equal(modeForChannel(newPrivate), 'mts');
  assert.equal(modeForChannel(thread('PT', general, true)), 'mts', 'a private thread is internal even under #general');
  assert.equal(modeForChannel(thread('PU', general)), 'public');
});

test('stays out of what it can\'t read, other servers, categories and ignored channels', () => {
  assert.equal(modeForChannel(chan('X', { hidden: true, botCanSee: false })), null);
  assert.equal(modeForChannel({ ...chan('O'), guildId: 'OTHER' }), null);
  assert.equal(modeForChannel(chan('C', { type: ChannelType.GuildCategory })), null);
  cfg.ignoreChannelIds.add('IGN');
  assert.equal(modeForChannel(chan('IGN')), null);
  assert.equal(modeForChannel(thread('IT', chan('IGN'))), null);
  cfg.ignoreChannelIds.delete('IGN');
  assert.equal(modeForChannel(chan('V', { type: ChannelType.GuildVoice })), 'public', 'voice-channel chat counts');
});

test('anyone who can read an internal channel may ask there', () => {
  const exec = chan('E', { hidden: true });
  const reader = { id: 'r', roles: { cache: new Map() }, permissions: { has: () => false } };
  const execAsReader = { ...exec, permissionsFor: () => ({ has: () => true }) };
  assert.equal(canAsk('mts', reader, execAsReader), true);
  assert.equal(canAsk('mts', reader, exec), false);
  assert.equal(canAsk('public', reader, chan('G')), true);
});

test('a role change runs only when the ask names the role and the people', () => {
  const role = { id: 'R2', name: 'FDE II' };
  const m = (id, displayName, username) => ({ id, displayName, user: { username } });
  const people = [m('1', 'Aarav Mittal | CS/EE \'28', 'skywalker'), m('2', 'syafino', 'syafino')];
  assert.equal(askNamesRoleChange('i need your help updating the roles for this server', { role, targets: people }), false, 'the Dec 9 ask');
  assert.equal(askNamesRoleChange('give FDE II to Aarav and syafino', { role, targets: people }), true);
  assert.equal(askNamesRoleChange('give <@&R2> to <@1> and <@2>', { role, targets: people }), true);
  assert.equal(askNamesRoleChange('give FDE II to aarav', { role, targets: people }), false, 'syafino was never named');
  assert.equal(askNamesRoleChange('make everyone FDE II', { role, targets: people }), false);
  assert.equal(askNamesRoleChange('give FDE II to everyone with MTS', { role, targets: people, fromRole: { id: 'M', name: 'MTS' } }), true);
  assert.equal(askNamesRoleChange('give me FDE II', { role, targets: [m('9', 'anirudh', 'anikoni')], askerId: '9' }), true);
});

test('claims about who holds a role need a fresh look', () => {
  const said = 'Correct. Roles are set up, none assigned to anyone yet.';
  assert.equal(roleClaimUnchecked(said, [], 'ok so the roles are there but we didnt assign them to anyone yet'), true);
  assert.equal(roleClaimUnchecked(said, [{ name: 'manage_role', args: { action: 'list_members', role: 'FDE II' }, result: 'FDE II: 0 members.' }], 'roles?'), false);
  assert.equal(roleClaimUnchecked('Factorio. Infinite automation.', [], 'favorite game'), false);
});

test('roles block lists colors and empty roles', async () => {
  const { db } = await import('../src/db.js');
  const { rosterBlock } = await import('../src/roster.js');
  db.prepare("INSERT OR REPLACE INTO roles (id, name, position, managed, bot_role, color, updated_at) VALUES ('r-fde1','fde i',5,0,0,15158332,1)").run();
  const b = rosterBlock();
  assert.match(b, /fde i \[#E74C3C\] \(0\): nobody holds it/);
  db.prepare("DELETE FROM roles WHERE id = 'r-fde1'").run();
});

test('live role facts note', async () => {
  const { liveRoleFacts, ROLE_STATE_Q } = await import('../src/answer.js');
  const mk = (id, name, color, members = []) => ({ id, name, color, position: 1, managed: false, members: new Map(members.map((m) => [m, { user: { username: m } }])) });
  const guild = { id: 'g', roles: { cache: new Map([['g', mk('g', '@everyone', 0)], ['f', mk('f', 'fde i', 15158332)], ['v', mk('v', 'vice president', 13047161, ['ada'])]]) } };
  const out = liveRoleFacts(guild);
  assert.match(out, /fde i: #E74C3C, held by nobody/);
  assert.match(out, /vice president: #C71579, held by @ada/);
  assert.ok(!/everyone/.test(out));
  assert.ok(ROLE_STATE_Q.test('what color are the fde roles right now?'));
  assert.ok(ROLE_STATE_Q.test('who has fde ii'));
});

test('perm-change claims without a tool count as unbacked', async () => {
  const { CLAIMS } = await import('../src/agent.js');
  const hit = (t) => CLAIMS.some(([k, re]) => k === 'admin' && re.test(t));
  assert.ok(hit('**Base role perms added:** ViewChannel, KickMembers'));
  assert.ok(hit('Granted the permissions to VP'));
  assert.ok(!hit('VP has no role-level permissions yet.'));
});
