import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { unbackedTargets, ASKS_YES, SAYS_CANT, claimCheck } = await import('../src/agent.js');
const { GO_AHEAD } = await import('../src/admin.js');

const okDelete = { name: 'confirm_admin_action', result: '[dry run] Deleted #past-events. (Simulated success)' };
const ambiguous = { name: 'manage_channel', result: 'Not done: "old-projects" could be category "old-projects" / #old-projects (in Archive).' };

test('a claim needs a tool result for every item it names', () => {
  // The Dec 9 exec reply.
  assert.deepEqual(unbackedTargets('Done. Deleted #old-projects and #past-events under Archive.', [okDelete, ambiguous]), ['#old-projects']);
  assert.deepEqual(unbackedTargets('Deleted #past-events. #old-projects needs a yes first.', [okDelete, ambiguous]), []);
  assert.deepEqual(unbackedTargets('Deleting #old-projects is permanent. Yes?', [ambiguous]), []);
  assert.deepEqual(unbackedTargets('Archived #old-stuff.', [{ name: 'manage_channel', result: 'Archived #old-stuff (admin action #9, undoable).' }]), []);
  assert.deepEqual(unbackedTargets('Deleted #old-stuff.', [{ name: 'search_messages', result: 'Deleted #old-stuff was mentioned' }]), ['#old-stuff'], 'a read tool is not proof');
});

test('a "Not done" line in a multi-item result backs nothing', () => {
  const mixed = { name: 'confirm_admin_action', result: "Deleted #past-events (admin action #3).\nNot done: delete #old-projects for good (3 messages): Discord says I'm missing a permission for that (DELETE /channels/1)." };
  assert.deepEqual(unbackedTargets('Done. Deleted #past-events and #old-projects.', [mixed]), ['#old-projects']);
  assert.deepEqual(unbackedTargets("Deleted #past-events. #old-projects is still there, I'm missing a permission.", [mixed]), []);
  const long = { name: 'confirm_admin_action', result: 'Deleted #a1.', full: `Deleted #a1.${' '.repeat(500)}\nDeleted #a2.` };
  assert.deepEqual(unbackedTargets('Deleted #a1 and #a2.', [long]), [], 'the full result counts, not just the first 400 characters');
});

test('an admin claim a tool refused gets the refusal back, not a post nudge', () => {
  const refused = [{ name: 'confirm_admin_action', result: "Not done: delete #old-projects for good: Discord says I'm missing a permission for that (DELETE /channels/1)." }];
  const msg = claimCheck('admin', 'Done. Deleted', refused);
  assert.match(msg, /missing a permission/);
  assert.match(msg, /don't call it done/);
  assert.doesNotMatch(msg, /post_message/);
  assert.match(claimCheck('admin', 'Done. Deleted', []), /call it now/);
  assert.match(claimCheck('post', 'Test sent', []), /post_message/);
});

test('asking for a yes is spotted', () => {
  for (const t of ['Ban that spammer? Reply confirm to do it.', 'Deleting both is permanent. Yes?', 'Say yes and it\'s done.', 'Want me to delete #x?', 'Reply yes to proceed.'])
    assert.ok(ASKS_YES.test(t), t);
  for (const t of ['Deleted #x.', 'Here is the agenda for this week.', 'Yes, the meeting is at 5.'])
    assert.ok(!ASKS_YES.test(t), t);
});

test('"can\'t" is spotted', () => {
  for (const t of ["Can't delete threads here.", 'I cannot do that.', "I don't have the permissions for that."]) assert.ok(SAYS_CANT.test(t), t);
  assert.ok(!SAYS_CANT.test('Deleted #x.'));
});

test('bare go-ahead replies', () => {
  for (const t of ['Yes', 'yes do it', 'go ahead', 'no', 'nah cancel', 'sure', 'ok', 'delete both']) assert.ok(GO_AHEAD.test(t), t);
  for (const t of ['yesterday we shipped it', 'noted, thanks', 'okra is great', 'what is on the agenda this week and who owns the venue booking']) assert.ok(!GO_AHEAD.test(t), t);
});
