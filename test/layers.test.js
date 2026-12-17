import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { linkRecall, wantsRecall, HISTORY_Q } = await import('../src/recall.js');
const { shouldVerify } = await import('../src/verify.js');
const { estimateTokens } = await import('../src/llm-client.js');

test('memory refs become jump links and invented refs vanish', () => {
  const refs = new Map([['r12', { channelId: '111', id: '222' }]]);
  const out = linkRecall('[r12] Dec 9, ada: "spring logo" and [r999] made up, also r12.', refs);
  assert.match(out, /\[link\]\(<https:\/\/discord\.com\/channels\/[^/]+\/111\/222>\)/);
  assert.ok(!/r999/.test(out));
  assert.ok(!/\br12\b/.test(out));
});

test('memory layer runs for server questions, not for acks or pure code', () => {
  assert.ok(wantsRecall('what did we land on for the spring logo?'));
  assert.ok(wantsRecall('who built the hackathon tracker'));
  assert.ok(!wantsRecall('lol'));
  assert.ok(!wantsRecall('thanks'));
  assert.ok(!wantsRecall('write a python function that reverses a list'));
  assert.ok(wantsRecall('write a summary of what our team shipped this week'));
  assert.ok(!wantsRecall('anything', { empty: true }));
  assert.ok(HISTORY_Q.test('where did the chat land on giving visitors a color role?'));
});

test('fact-check runs on server facts and claimed actions, not on banter', () => {
  assert.ok(shouldVerify('#E74C3C for fde i, ii and iii. Zero assignments.', {}));
  assert.ok(shouldVerify('Done.', { trace: [{ name: 'manage_role', kind: 'admin' }] }));
  assert.ok(shouldVerify('Permissions added.', {}));
  assert.ok(!shouldVerify('Exactly', {}));
  assert.ok(!shouldVerify('Cringe is temporary. Orbit is forever. Ship the thing and stop worrying about it.', {}));
});

test('token estimate is in the right range (Claude: about 3.5 characters a token)', () => {
  const n = estimateTokens({ messages: [{ role: 'system', content: 'x'.repeat(31000) }] });
  assert.ok(n > 8000 && n < 10000);
});
