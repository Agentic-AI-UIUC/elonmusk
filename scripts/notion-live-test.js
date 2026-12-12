// Live test of the Notion edits (src/notion.js) against a scratch page you own, through the same tool entry points
// the bot uses. Every change it makes is undone at the end.
//   NOTION_TOKEN=... NOTION_ACT_AS=you@example.com node scripts/notion-live-test.js <scratch page link>
// The page needs a database with a Status (status), Assignee (text), ID (text), Priority (select: High/Medium/Low),
// Labels (multi-select: Feature/Prompt), Due Date (date), Shipped (checkbox), Points (number), Link (url) and three
// rows: one titled "...TikTok..." with ID TEST-2 in "In Review", plus two others whose titles share words with it.
// The page text needs the line "Old meeting time: Saturday 3 PM".
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'notion-live-')), 'test.db');
process.env.MEMORY_DISABLED = '1';
process.env.LEARNING_DISABLED = '1';
const url = process.argv[2];
if (!url || !process.env.NOTION_TOKEN) { console.error('usage: NOTION_TOKEN=... NOTION_ACT_AS=... node scripts/notion-live-test.js <scratch page link>'); process.exit(1); }

const { q } = await import('../src/db.js');
const { docKey } = await import('../src/docs.js');
const { notion_edit, notion_find, whoAmI } = await import('../src/notion.js');

const k = docKey(url);
q('INSERT INTO docs (key, url, kind, title, scope, seen_in, first_seen, ok) VALUES (?,?,?,?,?,?,?,1)').run(k.key, url, 'Notion page', 'Scratch', 'mts', '["TESTCH"]', Date.now());
const place = { kind: 'mts', mode: 'mts', public: false, allowed: new Set(['TESTCH']), includesMts: true, baseId: 'TESTCH', channelId: 'TESTCH', label: '#test' };
const ctx = { place, mode: 'mts', channelId: 'TESTCH', asker: { id: '1', name: 'tester' }, isOperator: false, question: '' };
const step = async (label, fn, check) => {
  const t0 = Date.now();
  const out = await fn();
  console.log(`\n## ${label} (${Date.now() - t0} ms)\n${out}`);
  if (check) check(out);
  return out;
};

console.log('acting as', (await whoAmI()).email);
await step('find all', () => notion_find({}, ctx), (o) => assert.match(o, /TEST-2/));
await step('find by query', () => notion_find({ query: 'tiktok' }, ctx), (o) => { assert.match(o, /TikTok/); assert.doesNotMatch(o, /Slack/); });
await step('dry run', () => notion_edit({ action: 'update', row: 'TEST-2', set: { Status: 'done' } }, { ...ctx, dryRun: true }), (o) => assert.match(o, /^\[dry run\] Updated .*In Review -> Done/));
const up = await step('status by ID, "complete" maps to Done', () => notion_edit({ action: 'update', row: 'TEST-2', set: { status: 'complete' } }, ctx), (o) => { assert.match(o, /^Updated .*Status In Review -> Done/); assert.match(o, /Checked: Notion shows the new value/); });
await step('same again', () => notion_edit({ action: 'update', row: 'tiktok integration', set: { Status: 'Done' } }, ctx), (o) => assert.match(o, /^Nothing to change/));
await step('many fields', () => notion_edit({ action: 'update', row: 'TikTok', set: { Priority: 'high', 'Due Date': '2026-12-18', Shipped: 'yes', Points: '3', Labels: ['Feature', 'prompt'], Link: 'https://example.com/pr/1', Assignee: 'Rishabh, Ada' } }, ctx), (o) => { assert.match(o, /^Updated/); assert.match(o, /Checked/); });
await step('ambiguous row', () => notion_edit({ action: 'update', row: 'Composio OAuth2', set: { Status: 'Done' } }, ctx), (o) => assert.match(o, /^Not done: .*several rows/));
await step('bad option', () => notion_edit({ action: 'update', row: 'TEST-2', set: { Status: 'shipped to prod yesterday' } }, ctx), (o) => assert.match(o, /^Not done: .*isn't an option/));
await step('bad column', () => notion_edit({ action: 'update', row: 'TEST-2', set: { Owner: 'Ada' } }, ctx), (o) => assert.match(o, /^Not done: .*no column "Owner"/));
const cr = await step('create', () => notion_edit({ action: 'create', title: 'Bot test row (delete me)', set: { Priority: 'Low', Assignee: 'tester' } }, ctx), (o) => assert.match(o, /^Created/));
await step('duplicate create refused', () => notion_edit({ action: 'create', title: 'Bot test row (delete me)' }, ctx), (o) => assert.match(o, /^Not done: .*already has a row/));
await step('comment', () => notion_edit({ action: 'comment', row: 'TEST-2', text: 'Bot test comment, safe to delete.' }, ctx), (o) => assert.match(o, /^Commented/));
await step('append', () => notion_edit({ action: 'append', doc: url, text: 'Bot test line\n- bullet one\n[ ] a to-do' }, ctx), (o) => assert.match(o, /^Added 3 block/));
await step('replace text', () => notion_edit({ action: 'replace_text', doc: url, find: 'Saturday 3 PM', replace: 'Sunday 4 PM' }, ctx), (o) => assert.match(o, /^Replaced/));
await step('history', () => notion_edit({ action: 'history' }, ctx), (o) => assert.match(o, /#\d+/));
await step('public channel, not an operator', () => notion_edit({ action: 'update', row: 'TEST-2', set: { Status: 'Todo' } }, { ...ctx, place: { ...place, public: true } }), (o) => assert.match(o, /^Not done: I only edit Notion from the team channels/));
// Undo everything, newest first.
for (let i = 0; i < 6; i++) await step(`undo ${i + 1}`, () => notion_edit({ action: 'undo' }, ctx), (o) => assert.match(o, /^Undid/));
await step('nothing left', () => notion_edit({ action: 'undo' }, ctx), (o) => assert.match(o, /^Not done: no Notion edit/));
await step('back to the start', () => notion_find({ query: 'TEST-2' }, ctx), (o) => { assert.match(o, /Status: In Review/); assert.doesNotMatch(o, /Bot test row/); });
console.log('\nall Notion live checks passed', up ? '' : '', cr ? '' : '');
process.exit(0);
