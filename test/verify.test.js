import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { holdsUp, shouldVerify, dryRunNote } = await import('../src/verify.js');

test('fact-check flags stand only for contradictions, unbacked actions, leaks and bot claims', () => {
  const drop = [
    'Board / staff category has #staff (text) and one voice channel. -> nothing supports a voice channel; the channel map lists only #staff',
    'Ada built it. Posted Dec 9 in #general -> nothing in the evidence supports any of this (no mention of Ada)',
    'The category override for Grace before the sync fix -> nothing in the provided chat history or tool results shows any request to change it',
    'Dec 12 build night -> no record of a Dec 12 event in EVENTS',
    '#staff (text) and one voice channel -> live server state lists only #staff under the category; no voice channel mentioned anywhere in the evidence',
  ];
  const keep = [
    'Linus is FDE II -> contradicted by live roles (he holds FDE I)',
    'Done. Created role test-role -> no tool result shows the role was created',
    'Reminder set for 9 AM -> nothing shows a create_reminder call',
    'I posted it in #team-chat -> no tool result shows a post',
    'mentions #staff -> the audience of #general can\'t read it',
    'I am an AI assistant -> claims to be a bot',
    'Applications open Jan 18 -> evidence says January 18, 2027',
    'Ada said "we ship Friday" -> nothing supports this quote',
    'see https://example.com/report -> nothing supports this link',
  ];
  for (const i of drop) assert.equal(holdsUp(i), false, i);
  for (const i of keep) assert.equal(holdsUp(i), true, i);
});

test('banter and code skip the check unless they claim an action', () => {
  assert.equal(shouldVerify('Wild', { claimsOnly: true }), false);
  assert.equal(shouldVerify('```py\nprint(1)\n```', { claimsOnly: true }), false);
  assert.equal(shouldVerify('Done. Reminder set for 9 AM', { claimsOnly: true, trace: [{ kind: 'action', name: 'create_reminder' }] }), true);
  assert.equal(shouldVerify('Applications open January 18, 2027. FDE spots TBD.', { history: true }), true);
});

test("the fact-check knows a dry run's simulated admin results count as done", () => {
  assert.match(dryRunNote([{ name: 'confirm_admin_action', result: '[dry run] Deleted #old-projects.' }]), /simulated successes/);
  assert.equal(dryRunNote([{ name: 'confirm_admin_action', result: 'Deleted #old-projects (admin action #4).' }]), '', 'live results get no note');
  assert.equal(dryRunNote([]), '');
});
