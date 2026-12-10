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

test('polling keeps posts and reposts of any topic, and skips replies and short posts', async () => {
  const now = Date.now();
  const feed = [
    { platformId: '2000000000000000001', createdAt: new Date(now - 60e3).toISOString(), content: 'Totally agree with this' }, // a reply
    { platformId: '2000000000000000002', createdAt: new Date(now - 120e3).toISOString(), content: 'Well said' }, // 8 chars
    { platformId: '2000000000000000003', createdAt: new Date(now - 180e3).toISOString(), content: 'The election was rigged, says someone' }, // a repost
    { platformId: '2000000000000000004', createdAt: new Date(now - 240e3).toISOString(), content: 'Starship flies again' },
    { platformId: '2000000000000000005', createdAt: new Date(now - 300e3).toISOString(), content: 'and a second part of my thread' }, // reply to himself
  ];
  const embeds = {
    '2000000000000000001': { user: { screen_name: 'elonmusk' }, text: '@someone Totally agree with this', in_reply_to_screen_name: 'someone' },
    '2000000000000000003': { user: { screen_name: 'SomeAccount' }, text: 'The election was rigged, says someone' },
    '2000000000000000004': { user: { screen_name: 'elonmusk' }, text: 'Starship flies again https://t.co/x' },
    '2000000000000000005': { user: { screen_name: 'elonmusk' }, text: 'and a second part of my thread', in_reply_to_screen_name: 'elonmusk' },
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
  assert.equal(v['3'], 'keep: repost of @someaccount');
  assert.equal(v['4'], 'keep: own post');
  assert.equal(v['5'], 'keep: own post', 'a thread continuation is a post');
  const p = latestPost();
  assert.equal(p.id, '2000000000000000003', 'the newest kept post, even a political repost');
  assert.equal(_test.statusFromPost(p), 'RT @someaccount: The election was rigged, says someone');
  assert.equal(_test.statusFromPost({ text: 'Starship flies again', author: 'elonmusk' }), 'Starship flies again');
});
