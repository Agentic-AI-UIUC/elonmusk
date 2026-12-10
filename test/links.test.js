import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { checkLinks, trimUrl, editDistance } = await import('../src/links.js');

const evidence = [
  'Ada: decks are in https://github.com/example-org/Spring-Slides',
  'Grace: the guide https://drive.google.com/file/d/1-5hoAbCdEfGhIjKlMnOpQrStUvWxJ43/view',
  'background [wiki](https://en.wikipedia.org/wiki/SpaceX_(company))',
  'search hit <https://discord.com/channels/1/22/333>',
].join('\n');
// Messages the index knows: 333 lives in channel 22, 444 in channel 55.
const messageChannel = (id) => ({ 333: '22', 444: '55' })[id] || null;
const check = (t) => checkLinks(t, evidence, { messageChannel });

test('a link copied with a dropped character gets the real URL back', () => {
  const r = check('**The guide** https://drive.google.com/file/d/1-5hoAbCdEfGhIjKlMnOpQrStUvWx43/view');
  assert.match(r.text, /UvWxJ43\/view/);
  assert.equal(r.fixed.length, 1);
  const m = check('[decks](<https://github.com/example-org/Spring-Slide>)');
  assert.equal(m.text, '[decks](<https://github.com/example-org/Spring-Slides>)');
});

test('links from the evidence stay exactly as written', () => {
  for (const t of ['[decks](<https://github.com/example-org/Spring-Slides>)', 'see [wiki](https://en.wikipedia.org/wiki/SpaceX_(company)).', 'source: <https://discord.com/channels/1/22/333>']) {
    const r = check(t);
    assert.equal(r.text, t, t);
    assert.equal(r.fixed.length + r.dropped.length, 0, t);
  }
});

test('a jump link to a message that does not exist is dropped, a misfiled one gets its channel', () => {
  const r = check('Posted [here](<https://discord.com/channels/1/22/999>) and [in the thread](<https://discord.com/channels/1/22/444>)');
  assert.equal(r.text, 'Posted and [in the thread](<https://discord.com/channels/1/55/444>)');
  assert.deepEqual(r.dropped, ['https://discord.com/channels/1/22/999']);
  const bare = check('Decided Dec 9 (https://discord.com/channels/1/22/998).');
  assert.equal(bare.text, 'Decided Dec 9.');
});

test('unknown links are kept and reported, and code is never touched', () => {
  const r = check('Last flight: https://www.spacex.com/launches');
  assert.equal(r.text, 'Last flight: https://www.spacex.com/launches');
  assert.deepEqual(r.unknown, ['https://www.spacex.com/launches']);
  const code = 'run `curl https://drive.google.com/file/d/1-5hoAbCdEfGhIjKlMnOpQrStUvWx43/view`';
  assert.equal(check(code).text, code);
});

test('URL edges: trailing punctuation, wrapping parentheses, distance cap', () => {
  assert.equal(trimUrl('https://x.com/a).'), 'https://x.com/a');
  assert.equal(trimUrl('https://en.wikipedia.org/wiki/SpaceX_(company)'), 'https://en.wikipedia.org/wiki/SpaceX_(company)');
  assert.equal(editDistance('kitten', 'sitting'), 3);
  assert.ok(editDistance('a'.repeat(40), 'b'.repeat(40), 3) > 3);
  // A different page on the same site is not a typo of the one in the evidence.
  assert.equal(check('https://github.com/example-org/Fall-Slides').text, 'https://github.com/example-org/Fall-Slides');
});
