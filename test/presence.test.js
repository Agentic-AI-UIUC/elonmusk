import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { cleanPost, charCount, longEnough, MIN_CHARS, latestPost, _test } = await import('../src/presence.js');
const { q } = await import('../src/db.js');

test('the status needs 9+ characters, spaces not counted', () => {
  assert.equal(MIN_CHARS, 9);
  assert.equal(charCount('Well said'), 8);
  assert.equal(longEnough('Well said'), false);
  assert.equal(longEnough('Beautiful'), true, 'one word, 9 characters');
  assert.equal(longEnough('So true!!!'), true, '9 without the space');
  assert.equal(longEnough('a b c d e f g h'), false, '8 letters, spaces in between');
  assert.equal(charCount('Merry Christmas 🎁🎄'), 16, 'an emoji is one character');
  assert.equal(charCount('👨‍👩‍👧‍👦 family'), 7, 'a joined emoji is one character');
});

test('length is counted on the text as shown', () => {
  assert.equal(cleanPost('@someone @other Well said https://t.co/abc123'), 'Well said');
  assert.equal(cleanPost('Rockets &amp; robots'), 'Rockets & robots');
});

test('polling keeps only his own posts, any topic, and skips reposts, replies and short posts', async () => {
  const now = Date.now();
  const feed = [
    { platformId: '2000000000000000001', createdAt: new Date(now - 60e3).toISOString(), content: 'Totally agree with this' }, // a reply
    { platformId: '2000000000000000002', createdAt: new Date(now - 120e3).toISOString(), content: 'Well said' }, // 8 chars
    { platformId: '2000000000000000003', createdAt: new Date(now - 180e3).toISOString(), content: 'The election was rigged, says someone' }, // a repost
    { platformId: '2000000000000000004', createdAt: new Date(now - 240e3).toISOString(), content: 'Starship flies again' },
    { platformId: '2000000000000000005', createdAt: new Date(now - 300e3).toISOString(), content: 'and a second part of my thread' }, // reply to himself
    { platformId: '2000000000000000006', createdAt: new Date(now - 360e3).toISOString(), content: 'RT @someone: an old style repost here' },
    { platformId: '2000000000000000007', createdAt: new Date(now - 420e3).toISOString(), content: 'Voting is a civic duty for everyone' }, // political, his own
  ];
  const embeds = {
    '2000000000000000001': { user: { screen_name: 'elonmusk' }, text: '@someone Totally agree with this', in_reply_to_screen_name: 'someone' },
    '2000000000000000003': { user: { screen_name: 'SomeAccount' }, text: 'The election was rigged, says someone' },
    '2000000000000000004': { user: { screen_name: 'elonmusk' }, text: 'Starship flies again https://t.co/x' },
    '2000000000000000005': { user: { screen_name: 'elonmusk' }, text: 'and a second part of my thread', in_reply_to_screen_name: 'elonmusk' },
    '2000000000000000007': { user: { screen_name: 'elonmusk' }, text: 'Voting is a civic duty for everyone' },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    url = String(url);
    if (url.includes('xtracker')) return new Response(JSON.stringify({ data: feed }));
    const id = new URL(url).searchParams.get('id');
    return embeds[id] ? new Response(JSON.stringify(embeds[id])) : new Response('', { status: 404 });
  };
  try { await _test.pollPosts(); } finally { globalThis.fetch = realFetch; }
  const v = Object.fromEntries(q('SELECT id, verdict, why FROM x_posts').all().map((r) => [r.id.slice(-1), `${r.verdict}: ${r.why}`]));
  assert.equal(v['1'], 'skip: reply to @someone');
  assert.equal(v['2'], 'skip: 8 chars without spaces');
  assert.equal(v['3'], 'skip: repost of @someaccount');
  assert.equal(v['4'], 'keep: own post');
  assert.equal(v['5'], 'skip: reply to @elonmusk', 'a reply in his own thread is still a reply');
  assert.equal(v['6'], 'skip: repost');
  assert.equal(v['7'], 'keep: own post', 'no topic filter');
  const p = latestPost();
  assert.equal(p.id, '2000000000000000004', 'the newest of his own posts');
  assert.equal(_test.statusFromPost(p), 'Starship flies again');
});

test('rule migrations run once: a restart never wipes stored posts', () => {
  const { getSetting } = { getSetting: (k) => q('SELECT value FROM settings WHERE key = ?').get(k)?.value };
  assert.equal(getSetting('x_rule_v'), '4');
  q("INSERT OR REPLACE INTO x_posts (id, created_at, text, words, author, verdict, why, checked_at) VALUES ('3000000000000000001', ?, 'Neuralink documentary by Ashlee Vance', 5, 'elonmusk', 'keep', 'own post', 0)").run(Date.now());
  const before = q('SELECT count(*) n FROM x_posts').get().n;
  _test.migrateXPosts(); _test.migrateXPosts();
  assert.equal(q('SELECT count(*) n FROM x_posts').get().n, before);
  assert.equal(q("SELECT verdict FROM x_posts WHERE id = '3000000000000000001'").get().verdict, 'keep');
});

test('club-structure questions get the restructure note', async () => {
  const { STRUCTURE_Q } = await import('../src/answer.js');
  for (const qq of ['what changes for me if im just a member', 'will the member role be dicuss next semester ?', 'will there be a public server or the server is reserve only those goes through the applicaton process', 'how many people estimate for each role', 'whats an fde', 'who is the vp of operations', 'can i still join'])
    assert.ok(STRUCTURE_Q.test(qq), qq);
  for (const qq of ['tell me a joke', 'what is 2+2', 'roast lx']) assert.ok(!STRUCTURE_Q.test(qq), qq);
});
