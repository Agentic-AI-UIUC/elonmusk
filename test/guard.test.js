import { places, seedChannels } from './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { q } = await import('../src/db.js');
const { tierGuard, audienceMaySee } = await import('../src/guard.js');
const { corpusFor } = await import('../src/recall.js');
const { cfg } = await import('../src/config.js');
await seedChannels(q);

// One message per place, each with a marker that must never travel down a tier.
const add = (id, ch, parent, priv, text) => q(`INSERT OR IGNORE INTO messages (id, channel_id, parent_id, thread_private, channel_name, author_id, author_name, author_bot, content, created_at)
  VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, ch, parent, priv, ch, 'u1', 'ada', 0, text, Number(id));
add('101', 'G', null, 0, 'PUBLIC-MARKER hello');
add('102', 'M', null, 0, 'MTS-MARKER sprint plan');
add('103', 'E', null, 0, 'EXEC-MARKER board decision');
add('104', 'T', 'E', 0, 'EXEC-THREAD-MARKER');
add('105', 'PT', 'E', 1, 'PRIVATE-THREAD-MARKER');
add('106', 'S', null, 0, 'SMALL-MARKER');

const link = (ch, m) => `https://discord.com/channels/${cfg.guildId || '1'}/${ch}/${m}`;

test('the memory layer reads only what the audience can read', () => {
  const text = (p) => corpusFor(null, 'bot', p)?.text || '';
  const g = text(places.general);
  assert.match(g, /PUBLIC-MARKER/);
  for (const m of ['MTS-MARKER', 'EXEC-MARKER', 'EXEC-THREAD-MARKER', 'PRIVATE-THREAD-MARKER', 'SMALL-MARKER']) assert.ok(!g.includes(m), `public corpus leaked ${m}`);
  const mts = text(places.mts);
  assert.match(mts, /MTS-MARKER/);
  for (const m of ['EXEC-MARKER', 'EXEC-THREAD-MARKER', 'PRIVATE-THREAD-MARKER']) assert.ok(!mts.includes(m), `MTS corpus leaked ${m}`);
  const ex = text(places.exec);
  assert.match(ex, /EXEC-MARKER/);
  assert.match(ex, /EXEC-THREAD-MARKER/);
  assert.ok(!ex.includes('PRIVATE-THREAD-MARKER'), 'a private thread is a source only inside itself');
  const own = text({ ...places.privateThread, ownPrivateThreadId: 'PT' });
  assert.match(own, /PRIVATE-THREAD-MARKER/);
});

test('each audience gets its own corpus (and its own cache key)', () => {
  const a = corpusFor(null, 'bot', places.general);
  const b = corpusFor(null, 'bot', places.mts);
  const c = corpusFor(null, 'bot', places.exec);
  assert.notEqual(a.sig, b.sig);
  assert.notEqual(b.sig, c.sig);
});

test('the guard strips links and names a public audience cannot open', () => {
  const draft = `Board said no [link](<${link('E', '103')}>), team said yes ${link('M', '102')}, see <#E> and #staff, also #general [here](<${link('G', '101')}>)`;
  const { text, removed } = tierGuard(draft, places.general);
  assert.ok(!text.includes('/E/103') && !text.includes('/M/102'), text);
  assert.ok(!/#staff|<#E>/.test(text), text);
  assert.match(text, /#general/);
  assert.match(text, /\/G\/101/);
  assert.ok(removed.length >= 4);
});

test('the guard leaves an internal audience its own links and never touches code', () => {
  const draft = `MTS plan ${link('M', '102')} and exec ${link('E', '103')}\n\`\`\`\n#staff stays in code\n\`\`\``;
  const { text } = tierGuard(draft, places.mts);
  assert.match(text, /\/M\/102/);
  assert.ok(!text.includes('/E/103'));
  assert.match(text, /#staff stays in code/);
  assert.equal(tierGuard(draft, places.exec).text, draft, 'exec can read all of it');
});

test('private threads are visible only inside themselves', () => {
  assert.equal(audienceMaySee(places.exec, 'PT'), false);
  assert.equal(audienceMaySee(places.exec, 'T'), true);
  assert.equal(audienceMaySee({ ...places.privateThread, ownPrivateThreadId: 'PT' }, 'PT'), true);
  assert.equal(audienceMaySee(places.general, 'T'), false);
});

test('code keeps its parentheses through ref linking and the guard', async () => {
  const { resolveRefs } = await import('../src/archive.js');
  const code = "Strip the noise.\n```python\ndef f(s):\n    return ''.join(c.lower() for c in s if c.isalnum())\n```\nAlso `x.strip()` inline.";
  assert.equal(resolveRefs(code, new Map([['m1', { channelId: 'G', id: '101' }]])), code);
  assert.equal(tierGuard(`${code} ${link('E', '103')}`, places.general).text.includes('c.lower() for c in s if c.isalnum()'), true);
});

test('a link labeled with its own URL becomes a plain link', async () => {
  const { tierGuard } = await import('../src/guard.js');
  const place = { public: true, allowed: new Set(), label: '#general' };
  const out = tierGuard('Last flight Nov 13. [https://www.spacex.com/launches](https://www.spacex.com/launches) and [SpaceX](<https://www.spacex.com>)', place).text;
  assert.match(out, /<https:\/\/www\.spacex\.com\/launches>/);
  assert.doesNotMatch(out, /\[https:/);
  assert.match(out, /\[SpaceX\]\(<https:\/\/www\.spacex\.com>\)/, 'real masked links stay');
});
