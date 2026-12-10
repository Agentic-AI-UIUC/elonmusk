import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';

const { settleFromAsk, confirm_admin_action, RUNNERS } = await import('../src/admin.js');
const { q } = await import('../src/db.js');

const category = { c: { name: 'old-projects', type: ChannelType.GuildCategory, parent: null } };
const channel = { c: { name: 'old-projects', type: ChannelType.GuildText, parent: { name: 'Archive' } } };

test('the asker\'s words settle a name clash', () => {
  assert.deepEqual(settleFromAsk([category, channel], 'Please delete old-projects and past-events threads under Archive'), [channel]);
  assert.deepEqual(settleFromAsk([category, channel], 'delete the old-projects category'), [category]);
  assert.deepEqual(settleFromAsk([category, channel], 'delete the old-projects channel'), [channel]);
  assert.equal(settleFromAsk([category, channel], 'delete old-projects').length, 2, 'no hint: still ambiguous, so the bot asks');
});

test('a waiting action only runs on an actual yes or no', async () => {
  const ctx = { dryRun: true, channelId: 'E', answerId: 'a1', asker: { id: '1', name: 'Tester' } };
  assert.match(await confirm_admin_action({}, { ...ctx, question: "what's on the exec agenda this week?" }), /isn't a yes/);
  assert.match(await confirm_admin_action({ cancel: true }, { ...ctx, question: 'yes do it' }), /isn't a no/);
  assert.match(await confirm_admin_action({}, { ...ctx, question: 'might have to ping it - yes' }), /No pending action/, 'a real yes gets past the guard');
});

test('a yes to several waiting actions reports each one, even when one is missing a permission', async () => {
  const real = RUNNERS.manage_channel;
  RUNNERS.manage_channel = async (args) => {
    if (args.channel === 'old-projects') { const e = new Error('Missing Permissions'); e.code = 50013; e.method = 'DELETE'; e.url = 'https://discord.com/api/v10/channels/1'; throw e; }
    return `Deleted #${args.channel} (admin action #1).`;
  };
  try {
    const ins = q('INSERT INTO admin_pending (code, ts, operator_id, answer_id, tool, args, summary, status, channel_id) VALUES (?,?,?,?,?,?,?,?,?)');
    ins.run('P1', Date.now() - 2000, '1', 'a0', 'manage_channel', JSON.stringify({ action: 'delete', channel: 'old-projects' }), 'delete #old-projects for good', 'pending', 'S');
    ins.run('P2', Date.now() - 1000, '1', 'a0', 'manage_channel', JSON.stringify({ action: 'delete', channel: 'past-events' }), 'delete #past-events for good', 'pending', 'S');
    const r = await confirm_admin_action({ all: true }, { channelId: 'S', answerId: 'a1', asker: { id: '1', name: 'Ada' }, question: 'yes to both' });
    const lines = r.split('\n');
    assert.equal(lines.length, 2, r);
    assert.match(lines[0], /^Deleted #past-events/, 'what happened comes first, so the answer counts it');
    assert.match(lines[1], /^Not done: delete #old-projects for good: Discord says I'm missing a permission/, 'the failure names its item');
    assert.equal(q("SELECT status FROM admin_pending WHERE code = 'P1'").get().status, 'failed');
    assert.equal(q("SELECT status FROM admin_pending WHERE code = 'P2'").get().status, 'confirmed');
  } finally { RUNNERS.manage_channel = real; }
});
