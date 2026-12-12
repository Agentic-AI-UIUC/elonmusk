import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { routeAsk, isNotionAsk } = await import('../src/router.js');
const { CLAIMS, NOTION_CLAIM, HANDS_BACK, claimCheck } = await import('../src/agent.js');
const { holdsUp } = await import('../src/verify.js');
const { scoreRows, pickRow, encode, optionFor, findProp, blocksFromText, wrapPropertyOp, NOTION_CHANGED } = await import('../src/notion.js');

const internal = { public: false };

// The Dec 11 TikTok thread, word for word.
test('the asks that got "Notion updated." and "drag it yourself" are Notion edits', () => {
  for (const t of ['@Elon Musk this integration is done. update the notoin', 'it still shows up under “in review” should be in “done”',
    'mark UIUC-2 as done', 'move the tiktok card to in progress', 'can you update the notion dashboard', 'add a task to the notion for the slack integration',
    'set the asana task to done', 'how do I set up notion? can you update the dashboard for me']) {
    assert.ok(isNotionAsk(t), t);
    assert.equal(routeAsk(t, { place: internal }).kind, 'task', t);
  }
  for (const t of ['who is on the board', 'how do i set up notion', 'what is the status of the tiktok task', 'the board met yesterday and decided to move the event', 'post this in #general', 'is the notion dashboard updated?'])
    assert.ok(!isNotionAsk(t), t);
});

test('a Notion change with no tool behind it is a claim', () => {
  for (const t of ['Notion updated.', 'Done. Moved UIUC-2 to Done.', 'Updated the dashboard.', 'Status set to Done.', 'TikTok card is now in Done.', 'Marked it as done.', 'Left a comment on the card.', 'Added the notes to the Notion page.'])
    assert.ok(NOTION_CLAIM.test(t), t);
  for (const t of ['The TikTok task belongs to Rishabh.', 'Webflow is still In Review [m12].', 'Status of UIUC-2: In Review.', 'Ada finished the PR yesterday.'])
    assert.ok(!NOTION_CLAIM.test(t), t);
  assert.equal(CLAIMS.find(([, re]) => re.test('Notion updated.'))?.[0], 'notion');
  assert.match(claimCheck('notion', 'Notion updated.', []), /call notion_edit now/);
  const refused = [{ name: 'notion_edit', result: 'Not done: "tiktok" matches several rows. Which one?' }];
  assert.match(claimCheck('notion', 'Notion updated.', refused), /matches several rows/);
});

test('handing the job back is spotted', () => {
  assert.ok(HANDS_BACK.test('Can\'t update the Notion task status myself. Please drag the TikTok card (UIUC-2) over to the "Done" column in the UIUC Team Task Dashboard.'));
  assert.ok(HANDS_BACK.test('You\'ll need to move it to Done.'));
  assert.ok(!HANDS_BACK.test('Moved UIUC-2 to Done.'));
});

test('the fact-check keeps flags on the bot\'s own unbacked changes', () => {
  assert.ok(holdsUp('Notion updated. -> nothing supports this (no tool result shows any update to the Notion dashboard or task)'));
  assert.ok(holdsUp('Status set to Done -> appears nowhere in the evidence'));
  assert.ok(!holdsUp('Ada posted the deck Dec 3 -> nothing supports this'), 'a fact about a person still needs a contradiction');
});

// Rows the way rowsOf returns them.
const coll = { id: 'c', name: 'UIUC Tasks', schema: {
  title: { name: 'Task', type: 'title' }, id1: { name: 'ID', type: 'text' }, st: { name: 'Status', type: 'status', options: ['Backlog', 'Todo', 'Drafting / Research', 'In Progress', 'In Review', 'Done', 'Canceled'].map((value, i) => ({ id: `o${i}`, value })),
    groups: [{ name: 'To-do', optionIds: ['o0', 'o1'] }, { name: 'In progress', optionIds: ['o2', 'o3', 'o4'] }, { name: 'Complete', optionIds: ['o5', 'o6'] }] },
  pr: { name: 'Priority', type: 'select', options: [{ value: 'High' }, { value: 'Medium' }, { value: 'Low' }] },
  lb: { name: 'Labels', type: 'multi_select', options: [{ value: 'Feature' }, { value: 'Prompt' }] },
  due: { name: 'Due Date', type: 'date' }, ok: { name: 'Shipped', type: 'checkbox' }, who: { name: 'Owner', type: 'person' }, n: { name: 'Points', type: 'number' } } };
const row = (id, title, tid) => ({ id, coll, block: { properties: { title: [[title]], id1: [[tid]] } } });
const rows = [
  row('11111111-1111-1111-1111-111111111111', 'Integrate TikTok MCP via Composio (OAuth2)', 'UIUC-2'),
  row('22222222-2222-2222-2222-222222222222', 'Integrate Notion MCP via Composio (OAuth2)', 'UIUC-21'),
  row('33333333-3333-3333-3333-333333333333', 'Integrate Slack MCP via Composio (OAuth2)', 'UIUC-12'),
];

test('rows are found by ID, title words or link, and near ties ask which one', () => {
  assert.equal(pickRow(rows, 'UIUC-2').row?.block.properties.id1[0][0], 'UIUC-2', 'UIUC-2 is not UIUC-21');
  assert.equal(pickRow(rows, 'tiktok').row?.block.properties.id1[0][0], 'UIUC-2');
  assert.equal(pickRow(rows, 'the TikTok integration').row?.block.properties.id1[0][0], 'UIUC-2');
  assert.equal(pickRow(rows, 'https://app.notion.com/p/33333333333333333333333333333333').row?.block.properties.id1[0][0], 'UIUC-12');
  assert.equal(pickRow(rows, 'Integrate Slack MCP via Composio (OAuth2)').row?.block.properties.id1[0][0], 'UIUC-12');
  assert.equal(pickRow(rows, 'Composio OAuth2').ambiguous?.length, 3);
  assert.ok(pickRow(rows, 'figma').none);
  assert.ok(scoreRows(rows, 'tiktok')[0].score > scoreRows(rows, 'tiktok')[1].score);
});

test('values are written in the shape Notion stores', () => {
  const s = (n) => findProp(coll, n)[1];
  assert.deepEqual(encode(s('status'), 'done'), [['Done']]);
  assert.deepEqual(encode(s('Status'), 'complete'), [['Done']], 'a word for the group picks its first option');
  assert.deepEqual(encode(s('Status'), 'in review'), [['In Review']]);
  assert.deepEqual(encode(s('Status'), 'merged'), [['Done']]);
  assert.equal(optionFor(s('Status'), 'wip').value, 'In Progress');
  assert.throws(() => encode(s('Status'), 'shipped to prod'), /isn't an option for Status/);
  assert.deepEqual(encode(s('priority'), 'HIGH'), [['High']]);
  assert.deepEqual(encode(s('Labels'), ['feature', 'Prompt']), [['Feature,Prompt']]);
  assert.deepEqual(encode(s('Due Date'), '2026-12-18'), [['‣', [['d', { type: 'date', start_date: '2026-12-18' }]]]]);
  assert.deepEqual(encode(s('Shipped'), 'yes'), [['Yes']]);
  assert.deepEqual(encode(s('Points'), '3'), [['3']]);
  assert.throws(() => encode(s('Points'), 'three'), /number/);
  assert.throws(() => encode(s('Owner'), 'Ada'), /person column/);
  assert.deepEqual(encode(s('Task'), 'New title'), [['New title']]);
  assert.equal(findProp(coll, 'name')[1].name, 'Task', 'title column answers to name/title/task');
});

test('property writes use the high-level op Notion now requires', () => {
  const p = { table: 'block', id: 'b', spaceId: 's' };
  assert.deepEqual(wrapPropertyOp({ pointer: p, path: ['properties', 'st'], command: 'set', args: [['Done']] }),
    { command: 'updateBlockPropertyValue', pointer: p, path: ['properties', 'st'], args: { primitiveOp: { command: 'set', args: [['Done']] } }, blockPropertyValueExpectedVersions: {}, additionalUpdatedPointers: [p] });
  const create = { pointer: p, path: [], command: 'set', args: { type: 'page' } };
  assert.equal(wrapPropertyOp(create), create, 'creating a block stays a plain set');
});

test('page text becomes blocks', () => {
  assert.deepEqual(blocksFromText('Notes\n- one\n[x] shipped\n# Head\n2. two').map((b) => b.type), ['text', 'bulleted_list', 'to_do', 'header', 'numbered_list']);
});

test('only real changes count as done', () => {
  for (const r of ['Updated "X" (UIUC-2) in UIUC Tasks: Status In Review -> Done.', '[dry run] Updated "X"', 'Nothing to change: "X": Status was already Done.', 'Created "Y" in UIUC Tasks.', 'Undid Notion edit #3'])
    assert.ok(NOTION_CHANGED.test(r), r);
  for (const r of ['Not done: "x" matches several rows.', 'Notion edits from here (newest first):', 'Could not read Notion'])
    assert.ok(!NOTION_CHANGED.test(r), r);
});
