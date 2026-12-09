import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';

const { settleFromAsk, confirm_admin_action } = await import('../src/admin.js');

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
