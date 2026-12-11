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
