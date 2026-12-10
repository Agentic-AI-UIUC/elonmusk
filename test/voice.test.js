import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { voiceSamples } = await import('../src/prompt.js');
const { primeLayers } = await import('../src/answer.js');
const { routeAsk } = await import('../src/router.js');
const { places } = await import('./_setup.js');

test('style samples fit the message: a jab at his company gets comeback lines, not random ones', () => {
  for (let i = 0; i < 20; i++) {
    const s = voiceSamples(6, 'space x is a cringe company').split('\n');
    assert.equal(s.length, 6);
    assert.ok(s.slice(0, 3).some((l) => /cringe|roasted|company/i.test(l.split(':')[0])), s.join(' | '));
  }
  const joke = voiceSamples(6, 'tell me a joke').split('\n');
  assert.ok(joke.slice(0, 3).some((l) => /joke|meme/i.test(l.split(':')[0])), joke.join(' | '));
  assert.equal(new Set(voiceSamples(6, '').split('\n')).size, 6, 'no message: six different random picks');
});

test('questions about what was said or done get told what a full answer has', () => {
  const ctx = { route: routeAsk('what was the thing he asked you to undo', { place: places.exec }), channelId: 'E', mode: 'mts' };
  const note = primeLayers(ctx, { qText: 'what was the thing he asked you to undo', contextText: 'Ada: undo the role thing', place: places.exec, guild: null });
  assert.match(note, /exact words/);
  assert.match(note, /jump link/);
  const banter = { route: routeAsk('lol', { place: places.general }), channelId: 'G', mode: 'public' };
  assert.equal(primeLayers(banter, { qText: 'lol', contextText: '', place: places.general, guild: null }), '');
});
