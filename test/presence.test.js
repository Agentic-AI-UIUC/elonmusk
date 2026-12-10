import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { cleanPost, charCount, longEnough, MIN_CHARS, latestPost, _test } = await import('../src/presence.js');
const { q } = await import('../src/db.js');

test('the status needs 10+ characters, spaces included', () => {
  assert.equal(MIN_CHARS, 10);
  assert.equal(longEnough('Well said'), false, '9 characters');
  assert.equal(longEnough('Beautiful'), false);
  assert.equal(longEnough('Incredible'), true, 'one word, 10 characters');
  assert.equal(longEnough('So true!!!'), true);
  assert.equal(charCount('Merry Christmas 🎁🎄'), 18, 'an emoji is one character');
  assert.equal(charCount('👨‍👩‍👧‍👦 family'), 8, 'a joined emoji is one character');
});

test('length is counted on the text as shown', () => {
  assert.equal(cleanPost('@someone @other Well said https://t.co/abc123'), 'Well said');
  assert.equal(longEnough(cleanPost('@someone @other Well said https://t.co/abc123')), false);
  assert.equal(cleanPost('Rockets &amp; robots'), 'Rockets & robots');
});

test('the newest kept post that is long enough wins', () => {
  const add = (id, mins, text) => q("INSERT INTO x_posts (id, created_at, text, words, verdict, why, checked_at) VALUES (?,?,?,0,'keep','',0)").run(id, Date.now() - mins * 60e3, text);
  add('1000000000001', 30, 'Merry Christmas 🎁🎄');
  add('1000000000002', 10, 'Well said');
  assert.equal(latestPost().id, '1000000000001', 'a 9-character keep from the old rule is passed over');
  add('1000000000003', 5, 'Starship flies again');
  assert.equal(latestPost().text, 'Starship flies again');
});

test('Ashlee Vance is not a political name', () => {
  assert.equal(_test.HARD_SKIP.test('Neuralink documentary by Ashlee Vance'), false);
  assert.equal(_test.HARD_SKIP.test('JD Vance said something'), true);
});
