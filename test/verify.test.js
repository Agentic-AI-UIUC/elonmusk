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
    'Ada and Grace won best project -> their names appear nowhere in evidence',
    'Build night on Feb 3 or Feb 10 -> specific dates appear nowhere in the evidence',
    'Linus demos Friday -> the date does not appear in the evidence',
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
    'see https://example.com/notes -> this link appears nowhere in the evidence',
    'I scheduled it for 9 AM -> appears nowhere in the evidence',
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

const verifyMod = await import('../src/verify.js');
const { evidencePack, draftTerms, matchLines } = verifyMod;

const SYSTEM = [
  'You are Elon Musk. Voice rules that the check never needs.',
  '=== CLUB STRUCTURE (public; the restructure) ===\nApplications open Mon Jan 18, 2027. FDE I, II, III.\n=== END CLUB STRUCTURE ===',
  '=== SERVER ROLES (live) ===\n- fde ii: @adalove, @linus\n=== END SERVER ROLES ===',
  '=== ARCHIVE (3 messages from the internal channels everyone here can read; refs like m412 are citable) ===\n## #team-chat (2 msgs)\nm1 [Dec 9 22:14] Grace: spring logo is the blue one, decided\nm2 [Dec 9 22:20] Linus: ok shipping the voice integration Friday\n## thread "logos" in #team-chat (1 msgs)\nm3 [Dec 8 10:00] Ada: unrelated chatter about lunch plans today\n=== END ARCHIVE ===',
  'Facts set by the admins (canon; these beat anything inferred from chat history):\n- president: Grace',
  '- Your question limits (people mean these when they ask about "my limit"): everyone gets 100 questions a day; MTS members get 250. Resets at midnight Central. Use the asker\'s live count at the bottom of this prompt.',
  'Style samples for this reply: "True"',
].join('\n\n');

test('the fact-check reads the small blocks whole and only the archive lines the draft touches', () => {
  const p = evidencePack(SYSTEM, 'Grace decided the spring logo is blue [m1]. Applications open Jan 18.', 'what did we decide on the logo?');
  assert.match(p.stable, /CLUB STRUCTURE[\s\S]*Jan 18, 2027/);
  assert.match(p.stable, /SERVER ROLES[\s\S]*@adalove/);
  assert.match(p.stable, /Facts set by the admins[\s\S]*president: Grace/);
  assert.match(p.stable, /=== BOT SETTINGS \(live config\) ===\n- Your question limits[^\n]*MTS members get 250/, 'the bot\'s own limits are evidence, so an old value in chat can\'t win');
  assert.match(p.matched, /\[#team-chat\] m1 \[Dec 9 22:14\] Grace: spring logo/);
  assert.ok(!/lunch plans/.test(p.matched), 'lines that share nothing with the draft stay out');
  assert.ok(!/Voice rules|Style samples/.test(p.stable + p.matched), 'voice rules and samples are not evidence');
});

test('the evidence pack only holds lines from the prompt it was cut from', () => {
  const p = evidencePack(SYSTEM, 'Linus ships the voice integration Friday. Grace is president.', 'status?');
  const lines = `${p.stable}\n${p.matched}`.split('\n').filter((l) => l && !/^=== /.test(l)).map((l) => l.replace(/^\[[^\]]+\] /, ''));
  for (const l of lines) assert.ok(SYSTEM.includes(l), `not in the prompt: ${l}`);
});

test('draft terms: handles, channels, refs, names, numbers and quotes', () => {
  const t = draftTerms('@adalove said "ship it friday" in #team-chat at 9:30 pm [m12]. Grace has 3 wins.');
  for (const x of ['@adalove', '#team-chat', 'm12', 'grace', '9:30 pm', 'ship it friday']) assert.ok(t.includes(x), x);
  assert.equal(matchLines('a\nb', [], 5, 100), '');
});

test('a public history answer that puts a title on a person gets checked; banter and lookups stay fast', () => {
  const { ROLE_CLAIM } = verifyMod;
  for (const t of ['<@111111111111111111> is President. Linus is FDE I.', 'Linus is the co-founder', '@adalove holds fde ii', 'Grace is now on the board']) assert.ok(ROLE_CLAIM.test(t), t);
  for (const t of ['Factorio. Infinite automation, zero handholding', 'The president posted it Dec 9', 'True', 'Applications open January 18, 2027']) assert.ok(!ROLE_CLAIM.test(t), t);
  assert.equal(shouldVerify('Linus is FDE I.', { claimsOnly: true, peopleClaims: true }), true);
  assert.equal(shouldVerify('Linus is FDE I.', { claimsOnly: true, peopleClaims: false }), false, 'lookups and banter keep the fast path');
  assert.equal(shouldVerify('Factorio', { claimsOnly: true, peopleClaims: true }), false);
});

test('a browser run gets the fact-check on every route, and so does talk about a recent run', () => {
  const ran = [{ kind: 'browser', name: 'browser_task' }];
  assert.equal(shouldVerify('Used the strategy for the deep cuts. Still 410.', { claimsOnly: true, trace: ran }), true, 'the report of a run is checked');
  assert.equal(shouldVerify('Different dive, same strat. 410 still holds.', { claimsOnly: true }), false, 'no recent run: banter stays fast');
  assert.equal(shouldVerify('Different dive, same strat. 410 still holds.', { claimsOnly: true, browserRecent: true }), true);
  assert.equal(shouldVerify('Yup. A fresh VM per run resets everything.', { claimsOnly: true, browserRecent: true }), true);
  assert.equal(shouldVerify('First principles. Delete the dumb parts.', { claimsOnly: true, browserRecent: true }), false, 'banter about something else stays fast');
});
