import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { pickImageSources, describePicks, loadImages, gatherImages, IMAGE_REF } = await import('../src/images.js');
const { routeAsk } = await import('../src/router.js');
const { holdsUp, shouldVerify, imagesPart, IMAGE_SHOWS } = await import('../src/verify.js');
const { imagesNote } = await import('../src/answer.js');

const NOW = Date.parse('2026-12-14T05:00:00Z');
const BOT = 'bot';
const png = (name, extra = {}) => ({ url: `https://cdn.example/${name}`, contentType: 'image/png', size: 1000, name, ...extra });
const msg = (id, authorId, authorName, agoMs, attachments = []) => ({ id, authorId, authorName, createdTimestamp: NOW - agoMs, attachments });
const froms = (r) => r.picks.map((p) => p.from);

test('pictures on the question itself come first and alone when that is all there is', () => {
  const r = pickImageSources({ trigger: { attachments: [png('a.png'), { url: 'https://cdn.example/notes.txt', contentType: 'text/plain' }] }, question: 'what is this', askerId: 'ada', now: NOW });
  assert.deepEqual(froms(r), ['question']);
  assert.equal(r.about, true);
});

test('a question sent as a reply to a screenshot reads that screenshot', () => {
  const chain = [msg('m1', 'ada', 'Ada', 60_000, [png('shot.jpg')])];
  for (const q of ['tell me what are the three options I have', 'can you give me context please', 'translate', 'rate it']) {
    const r = pickImageSources({ chain, question: q, askerId: 'grace', botId: BOT, now: NOW });
    assert.deepEqual(froms(r), ['reply'], q);
    assert.equal(r.picks[0].by, 'Ada');
    assert.equal(r.about, true);
  }
});

test('further up the reply chain: when the asker and the bot went back and forth about it, or the question points at it', () => {
  // Ada posts a screenshot, the bot answers, Ada follows up, the bot answers, Ada asks again.
  const chain = [msg('b2', BOT, 'Elon Musk', 20_000), msg('a2', 'ada', 'Ada', 30_000), msg('b1', BOT, 'Elon Musk', 40_000), msg('a1', 'ada', 'Ada', 50_000, [png('screen.jpg')])];
  assert.deepEqual(froms(pickImageSources({ chain, question: 'well ok but what is going on in the game', askerId: 'ada', botId: BOT, now: NOW })), ['chain']);
  // Grace jumps in on the same chain: only a question that points at the picture loads it.
  assert.deepEqual(froms(pickImageSources({ chain, question: 'who are the characters on the screen', askerId: 'grace', botId: BOT, now: NOW })), ['chain']);
  assert.deepEqual(froms(pickImageSources({ chain, question: 'what time is the build night tomorrow and where do we meet', askerId: 'grace', botId: BOT, now: NOW })), []);
});

test('an empty ping right after the asker posted a screenshot reads it; an old one does not count', () => {
  const recent = [msg('r1', 'ada', 'Ada', 5_000, [png('new.png')]), msg('r0', 'ada', 'Ada', 8_000)];
  const r = pickImageSources({ recent, question: '(They pinged you with no message. Reply naturally and briefly, in character, to whatever is going on in the chat.)', askerId: 'ada', botId: BOT, now: NOW });
  assert.deepEqual(froms(r), ['asker']);
  assert.equal(r.about, true);
  const old = [msg('r1', 'ada', 'Ada', 10 * 60_000, [png('old.png')])];
  assert.deepEqual(froms(pickImageSources({ recent: old, question: '', askerId: 'ada', now: NOW })), []);
  // A longer question about something else leaves the asker's picture alone.
  assert.deepEqual(froms(pickImageSources({ recent, question: 'when does the club application for next semester close and who reviews it', askerId: 'ada', now: NOW })), []);
});

test("someone else's latest picture counts only when the question talks about a picture", () => {
  const recent = [msg('r2', 'linus', 'Linus', 30_000), msg('r1', 'grace', 'Grace', 120_000, [png('meme.png')])];
  assert.deepEqual(froms(pickImageSources({ recent, question: 'explain why this image is funny', askerId: 'ada', now: NOW })), ['recent']);
  assert.deepEqual(froms(pickImageSources({ recent, question: 'what is the capital of france', askerId: 'ada', now: NOW })), []);
  assert.ok(IMAGE_REF.test('tell me all the text in this screenshot'));
  assert.ok(!IMAGE_REF.test('what did we decide about the hackathon'));
});

test('browser, notion and admin asks keep their path even when they reply to a picture', () => {
  const chain = [msg('m1', 'ada', 'Ada', 60_000, [png('shot.jpg')])];
  for (const [q, actionAsk] of [['play krillion in the browser', false], ['delete this message', true]]) {
    const r = pickImageSources({ chain, question: q, askerId: 'grace', actionAsk, now: NOW });
    assert.deepEqual(froms(r), [], q);
    assert.equal(r.about, false, q);
  }
});

test('a custom emoji the question asks about loads as a picture; a reaction with one does not', () => {
  const r = pickImageSources({ question: 'what is this hamster holding <:happy_hamster:123456789012345678>', askerId: 'ada', now: NOW });
  assert.deepEqual(froms(r), ['emoji']);
  assert.equal(r.picks[0].url, 'https://cdn.discordapp.com/emojis/123456789012345678.png?size=128');
  assert.equal(r.picks[0].name, ':happy_hamster:');
  assert.deepEqual(froms(pickImageSources({ question: 'lol <:happy_hamster:123456789012345678>', askerId: 'ada', now: NOW })), []);
});

test('at most three pictures, no repeats', () => {
  const chain = [msg('m1', 'ada', 'Ada', 60_000, [png('a.png'), png('b.png'), png('c.png'), png('d.png')])];
  const r = pickImageSources({ trigger: { attachments: [png('a.png')] }, chain, question: 'compare these', askerId: 'ada', now: NOW });
  assert.equal(r.picks.length, 3);
  assert.deepEqual(r.picks.map((p) => p.name), ['a.png', 'b.png', 'c.png']);
});

test('the writer and the fact-check are told where each picture came from', () => {
  const r = pickImageSources({ chain: [msg('m1', 'ada', 'Ada', 60_000, [png('shot.jpg')])], question: 'who is that', askerId: 'grace', now: NOW });
  const note = describePicks(r.picks);
  assert.match(note, /^1\. from the message they replied to \(Ada, .+\), shot\.jpg$/);
  assert.match(imagesNote({ note }), /Images with this ask \(you can see them/);
  assert.equal(imagesNote(null), '');
});

test('loadImages keeps real images only and takes the type from the response when the pick has none', async () => {
  const fake = async (url) => {
    if (url.includes('missing')) return { ok: false };
    if (url.includes('page')) return { ok: true, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => new ArrayBuffer(4) };
    return { ok: true, headers: new Map([['content-type', 'image/webp']]), arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  };
  const picks = [{ url: 'https://cdn.example/missing.png', contentType: 'image/png' }, { url: 'https://cdn.example/page', contentType: '' }, { url: 'https://cdn.example/e.png', contentType: '' }];
  const r = await loadImages(picks, { fetchImpl: fake });
  assert.equal(r.urls.length, 1);
  assert.match(r.urls[0], /^data:image\/webp;base64,/);
  assert.equal(r.picks[0].url, 'https://cdn.example/e.png');
});

test('gatherImages follows a discord.js reply to the picture it answers', async () => {
  const att = (name) => new Map([[name, { url: `https://cdn.example/${name}`, contentType: 'image/jpeg', size: 2000, name }]]);
  const target = { id: '1', author: { id: 'ada', username: 'ada' }, member: { displayName: 'Ada' }, createdTimestamp: NOW - 60_000, attachments: att('shot.jpg') };
  const channel = { messages: { cache: new Map([['1', target]]), fetch: async (id) => (typeof id === 'string' && id === '1' ? target : new Map()) } };
  target.channel = channel;
  const ask = { id: '2', channel, author: { id: 'grace' }, createdTimestamp: NOW, attachments: new Map(), reference: { messageId: '1' }, client: { user: { id: BOT } } };
  const fetchImpl = async () => ({ ok: true, headers: new Map(), arrayBuffer: async () => new Uint8Array([9, 9]).buffer });
  const r = await gatherImages(ask, { question: 'tell me what are the three options I have', fetchImpl });
  assert.equal(r.urls.length, 1);
  assert.equal(r.about, true);
  assert.match(r.note, /from the message they replied to \(Ada/);
  // No picture anywhere: nothing loads and nothing is claimed.
  const plain = { ...ask, reference: null };
  channel.messages.cache = new Map();
  const none = await gatherImages(plain, { question: 'what is the plan', fetchImpl });
  assert.deepEqual([none.urls.length, none.about, none.note], [0, false, '']);
});

test('the router sends an empty ping with a picture down the image path', () => {
  assert.equal(routeAsk('', { images: 1 }).kind, 'image');
  assert.equal(routeAsk('(They pinged you with no message. Reply naturally.)', { images: 2 }).kind, 'image');
  assert.equal(routeAsk('', { images: 0 }).kind, 'banter');
  assert.equal(routeAsk('tell me what are the three options I have', { images: 1 }).kind, 'image');
});

test('the fact-check knows what pictures the writer saw, and catches one described without any', () => {
  const blind = 'Backing you up. The new screenshot shows the two characters at max friendship again.';
  assert.ok(IMAGE_SHOWS.test(blind));
  assert.ok(shouldVerify(blind, { claimsOnly: true, imageBlind: true }));
  assert.ok(!shouldVerify(blind, { claimsOnly: true, imageBlind: false }));
  assert.ok(!shouldVerify('Grok reads images.', { claimsOnly: true, imageBlind: true }));
  assert.ok(holdsUp('The new screenshot shows the two characters -> no image was attached to this answer'));
  assert.ok(holdsUp('The screenshot shows a crush event -> nothing supports this; no screenshot was attached'));
  assert.match(imagesPart({ seen: 1, note: '1. from the message they replied to (Ada)' }, 'It says Ada and Grace are best friends.'), /never flag it/);
  assert.match(imagesPart({ seen: 0, note: '' }, blind), /invented/);
  assert.equal(imagesPart({ seen: 0, note: '' }, 'Ship it.'), '');
  assert.equal(imagesPart(null, blind), '');
});
