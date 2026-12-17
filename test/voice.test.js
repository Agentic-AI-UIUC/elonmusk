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

const { repetitionNote, repeatedPhrases } = await import('../src/voice.js');

test('each answer hears which of his lines and phrases its recent replies in the chat already used', () => {
  const replies = [
    'First principles: strip the syllabus to its core truths, delete the rest, then accelerate through the big topics.',
    'Strip it to what the exam needs, delete the rest and the doubt, accelerate through the big topics tonight.',
    'Treat the exam like a tight launch window. Sleep, then execute.',
  ];
  const note = repetitionNote(replies, 'why shouldnt I just give up');
  assert.match(note, /last 3 replies/);
  for (const l of ['first principles \\(1x\\)', 'core or fundamental truths', '"delete the rest" \\(2x\\)', 'accelerate \\(2x\\)', 'launch windows']) assert.match(note, new RegExp(l));
  assert.match(note, /"through the big topics" \(2x\)/, 'a phrase two replies share is named too');
  assert.match(note, /real quote/);
  // What the asker brought up is theirs to hear about.
  const asked = repetitionNote(replies, 'what do you mean by first principles and core truths');
  assert.doesNotMatch(asked, /first principles|core or fundamental/);
  assert.match(asked, /delete the rest/);
  // Nothing reused, nothing said.
  assert.equal(repetitionNote(['True', 'Exactly', 'Cool. Ship it and see what breaks'], 'x'), '');
  assert.equal(repetitionNote([], 'x'), '');
  assert.deepEqual(repeatedPhrases(['Solid run on a tough daily. 360 points.', 'Solid run on a tough daily, 80th percentile']), [['solid run on a tough daily', 2]]);
  assert.deepEqual(repeatedPhrases(['it is what it is', 'and it is what it is']), [], 'filler-only runs never count');
});

test('the chat context carries the repetition note for the bot\'s own replies from the last hours only', async () => {
  const { buildContext } = await import('../src/answer.js');
  const { upsertMessage } = await import('../src/db.js');
  const now = Date.now();
  const msg = (id, author_id, author_name, content, ago) => upsertMessage({ id, channel_id: 'RG', channel_name: 'general', author_id, author_name, author_bot: author_id === 'BOT' ? 1 : 0, created_at: now - ago, content });
  msg('r1', 'BOT', 'Elon Musk', 'The idiot index says the old plan was too expensive.', 30 * 3600_000);
  msg('r2', 'U1', 'Ada', 'give me a quote for finals', 9 * 60_000);
  msg('r3', 'BOT', 'Elon Musk', 'First principles: cut it to the core truths and accelerate.', 8 * 60_000);
  msg('r4', 'U2', 'Grace', 'stronger one', 5 * 60_000);
  msg('r5', 'BOT', 'Elon Musk', 'Delete the rest, then accelerate through it tonight.', 4 * 60_000);
  const channel = { name: 'general', topic: null, isThread: () => false, messages: { fetch: async () => new Map() } };
  const text = await buildContext({ id: '0', channel, channelId: 'RG', createdTimestamp: now }, { user: { id: 'BOT' } }, places.general, { question: 'one more' });
  assert.match(text, /Note: your last 2 replies in this chat already used: first principles \(1x\), core or fundamental truths \(1x\), "delete the rest" \(1x\), accelerate \(2x\)/);
  assert.doesNotMatch(text, /already used:[^\n]*idiot index/, 'a reply from yesterday is a different conversation');
});
