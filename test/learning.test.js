import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { q } = await import('../src/db.js');
await import('../src/roster.js'); // creates members
const { isPortable, parseJson, pathNote } = await import('../src/learning.js');
q("INSERT INTO members (id, display_name, username, is_bot) VALUES ('1','Grace Hopper','gracehop',0), ('2','Linus Torvalds','linus_t',0)").run();
q("INSERT INTO channels (id, name) VALUES ('c1','past-events')").run();

test('only content-free lessons become portable', () => {
  assert.equal(isPortable('When a multi-target ask has an ambiguous name, ask which one instead of dropping it.'), true);
  assert.equal(isPortable('Ask Grace before deleting anything.'), false, 'member name');
  assert.equal(isPortable('Never touch past-events again.'), false, 'channel name');
  assert.equal(isPortable('Never delete #general.'), false, 'channel mention');
  assert.equal(isPortable('See https://example.com first.'), false, 'link');
  assert.equal(isPortable('Ping 100000000000000009 for approvals.'), false, 'id');
});

test('review output parsing survives fences and chatter', () => {
  assert.deepEqual(parseJson('```json\n{"add":[],"issues":[]}\n```'), { add: [], issues: [] });
  assert.deepEqual(parseJson('Here you go: {"retire":[{"id":3}]} hope that helps'), { retire: [{ id: 3 }] });
  assert.equal(parseJson('no json here'), null);
});

test("the reviewer sees fact-check flags as suspicions, not proof the answer was wrong", () => {
  const flagged = pathNote(JSON.stringify({ route: { kind: 'recall', why: 'about the server' }, verify: { ok: false, issues: ['Ada won -> appears nowhere in evidence'] } }));
  assert.match(flagged, /^Path: recall \(about the server\); fact-check flagged before posting \(a suspicion[^)]*not proof[^)]*\): Ada won/);
  assert.equal(pathNote(JSON.stringify({ route: { kind: 'banter', why: 'chat' }, verify: { ok: true, issues: [] } })), 'Path: banter (chat); fact-check passed');
  assert.equal(pathNote(JSON.stringify({ route: { kind: 'web', why: 'news' } })), 'Path: web (news)');
  assert.equal(pathNote('not json'), '');
  assert.equal(pathNote(null), '');
});

test('the review sees browser runs and Notion edits as tool records (feedback #10)', async () => {
  await import('../src/browser.js'); // creates browser_tasks
  await import('../src/notion.js'); // creates notion_edits
  const t0 = 1_800_000_000_000;
  q("INSERT INTO browser_tasks (at, day, asker_id, asker_name, channel_id, goal, status, summary, steps) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(t0 + 5_000, '2027-01-15', '1', 'Grace Hopper', 'T', 'Go to example.com and finish the daily puzzle', 'done', 'Solved it, all words found.', 33);
  q("INSERT INTO browser_tasks (at, day, asker_id, asker_name, channel_id, goal, status, summary, steps) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(t0 + 9_000, '2027-01-15', '1', 'Grace Hopper', 'T', 'Play the daily puzzle', 'stopped', null, 80);
  q("INSERT INTO notion_edits (at, asker_id, asker_name, channel_id, action, title, changes) VALUES (?,?,?,?,?,?,?)")
    .run(t0 + 6_000, '1', 'Grace Hopper', 'T', 'update', 'Write the launch post', 'Status: Done');
  const { whatChanged } = await import('../src/learning.js');
  const seen = whatChanged({ channelId: 'T', userId: '1', from: t0, to: t0 + 60_000 });
  assert.match(seen, /browser run #\d+ \[done, 33 steps\]: Go to example\.com and finish the daily puzzle -> report: Solved it, all words found\./);
  assert.match(seen, /browser run #\d+ \[stopped, 80 steps\]: Play the daily puzzle -> report: \(none yet\)/);
  assert.match(seen, /notion\.update "Write the launch post" Status: Done/);
  assert.doesNotMatch(seen, /nothing recorded/);
  assert.equal(whatChanged({ channelId: 'G', userId: '2', from: t0, to: t0 + 60_000 }), 'nothing recorded', 'another channel saw none of it');
  assert.equal(whatChanged({ channelId: 'T', userId: '1', from: t0 + 120_000, to: t0 + 180_000 }), 'nothing recorded', 'outside the answer window');
});
