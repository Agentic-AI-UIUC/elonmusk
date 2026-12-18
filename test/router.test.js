import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { routeAsk, tierFor } = await import('../src/router.js');
const pub = { public: true, kind: 'public' };
const mts = { public: false, kind: 'mts' };
const kind = (t, o = {}) => routeAsk(t, o).kind;

test('banter stays on the fast path', () => {
  for (const t of ['lol', 'u give angel checks?', 'give me a spacex internship', 'can you give me 1 million dollar please', 'we are so back', 'hows it going', 'are you a bot?', 'what model are you running on', 'elon ur kinda slow today', '🤣🤣', '']) {
    const r = routeAsk(t, { place: pub });
    assert.equal(r.kind, 'banter', t);
    assert.equal(r.slim, true, t);
    assert.equal(r.recall, false, t);
    assert.equal(r.verify, false, t);
  }
});

test('server questions get the memory layer and the fact-check', () => {
  const r = routeAsk('what did we land on for the spring logo?', { place: mts });
  assert.equal(r.kind, 'recall');
  assert.equal(r.recall, 'tool', 'history questions read on demand (a full read takes 20-40 s)');
  assert.match(r.why, /history/);
  assert.equal(r.verify, true);
  assert.equal(r.slim, false);
  const simple = routeAsk('who is the club president', { place: pub });
  assert.equal(simple.kind, 'lookup');
  assert.equal(simple.recall, 'tool', 'simple lookups read only on demand');
  assert.equal(simple.verify, false, 'public lookups skip the check to stay fast');
  assert.equal(routeAsk('who is the club president', { place: mts }).verify, true, 'internal lookups are checked');
  assert.equal(routeAsk('who is the guy that built the hackathon tracker', { place: pub }).kind, 'recall');
  const catchUp = routeAsk('catch me up on everything this week', { place: pub });
  assert.equal(catchUp.kind, 'research');
  assert.equal(catchUp.recall, 'tool', 'catch-ups read on demand too (a waited-on read put research at ~2 min)');
  assert.equal(catchUp.verify, false, 'public catch-ups skip the check');
  const internalCatchUp = routeAsk('catch me up on everything going on in MTS right now', { place: mts });
  assert.equal(internalCatchUp.kind, 'research');
  assert.equal(internalCatchUp.verify, true, 'internal catch-ups are checked');
  assert.equal(routeAsk('what did we land on for the spring logo?', { place: pub }).verify, false, 'public history questions skip the check');
});

test('commands, tasks, web, code and images each get their own path', () => {
  assert.equal(kind('delete #old-chat', { operator: true, adminAsk: true, place: mts }), 'admin');
  assert.equal(kind('delete #old-chat', { operator: false, adminAsk: true, place: mts }), 'recall', 'non-operators never get the admin path');
  assert.equal(kind('yes', { operator: true, pendingAdmin: true, place: mts }), 'admin');
  assert.equal(kind('yes', { operator: true, pendingAdmin: false, place: mts }), 'banter');
  assert.equal(kind('remind me tomorrow at 9am to submit the form', { place: pub }), 'task');
  assert.equal(kind('whats the latest grok model xai released', { place: pub }), 'web');
  assert.equal(kind('https://arxiv.org/abs/2501.12948 thoughts?', { place: pub }), 'web');
  assert.equal(kind('write a python function that reverses a list', { place: pub }), 'code');
  assert.equal(kind('what is the integral of sin(x)*tan^-1(x)', { place: pub }), 'code');
  assert.equal(kind('who is this', { images: 1, place: pub }), 'image');
});

test('a vague follow-up keeps the full path', () => {
  const r = routeAsk('who is that?', { place: mts, recent: 'Elon Musk (you): confirm with the guy who owns it' });
  assert.equal(r.kind, 'recall');
});

test('model tiers come from the eval defaults and can be overridden', () => {
  assert.ok(['main', 'bulk'].includes(tierFor('banter')));
  assert.equal(tierFor('banter', 'banter:bulk,admin:main'), 'bulk');
  assert.equal(tierFor('admin', 'banter:bulk,admin:main'), 'main');
  assert.equal(tierFor('code', 'code:nonsense'), tierFor('code', ''));
});

test('commands skip the archive and check only their claims', () => {
  const a = routeAsk('delete #old-chat', { operator: true, adminAsk: true, place: { public: false } });
  assert.equal(a.archive, false);
  assert.equal(a.verify, false, 'claims are still checked through claimsOnly');
  assert.equal(routeAsk('remind me tomorrow at 9am to submit the form', { place: { public: true } }).archive, false);
  assert.notEqual(routeAsk('what did we land on for the spring logo?', { place: { public: false } }).archive, false);
});

test('Opus answers every kind of ask by default; ROUTE_TIERS can move one to Sonnet', () => {
  for (const k of ['admin', 'task', 'banter', 'lookup', 'recall', 'research', 'general', 'web', 'code', 'image']) assert.equal(tierFor(k, ''), 'main', k);
  assert.equal(tierFor('banter', 'banter:bulk'), 'bulk', 'ROUTE_TIERS moves banter to Sonnet if Opus gets tight');
});

test('game asks go to the browser, not banter', () => {
  for (const q of ['play krillion', 'play todays krillion', 'play krillion. Use the browser', 'krillion again', 'solve todays wordle. dont cheat']) assert.equal(routeAsk(q).kind, 'task', q);
});


test('eval misroutes stay fixed', () => {
  const pub = { public: true };
  assert.equal(routeAsk('evalulate sigma k=0 to n (-1)^k (n k)(m-k r) using inclusion exclusion', { place: pub }).kind, 'code');
  assert.equal(routeAsk('what claude model are u', { place: pub }).kind, 'banter');
  assert.equal(routeAsk('r u a bot', { place: pub }).kind, 'banter');
  assert.equal(routeAsk('tell me a joke', { place: pub }).kind, 'banter');
  assert.equal(routeAsk('who is ada', { place: pub }).kind, 'lookup');
  assert.notEqual(routeAsk('who built the hackathon tracker and when did they post it', { place: pub }).kind, 'task', 'a question about a post is not a task');
  assert.equal(routeAsk('post this in #team-chat: standup at 5', { place: pub }).kind, 'task');
  assert.match(routeAsk('what are the most useful things shared in this channel?', { place: pub }).why, /history/);
  assert.equal(routeAsk('tell me a joke', { place: pub, recent: 'Ada: who was the guy from yesterday' }).kind, 'banter', 'an old vague line in the chat does not turn a joke into a history read');
});

test('news about outside companies goes to the web, even with history words', () => {
  const pub = { public: true };
  const mts = { public: false };
  assert.equal(routeAsk('did starship fly this week', { place: mts }).kind, 'web');
  assert.equal(routeAsk('did openai ship anything today', { place: pub }).kind, 'web');
  assert.equal(routeAsk('what did tesla announce yesterday', { place: pub }).kind, 'web');
  assert.notEqual(routeAsk('did we ship the openai integration this week', { place: mts }).kind, 'web', 'our own work stays on the history path');
  assert.equal(routeAsk('space x is a cringe company', { place: pub }).kind, 'banter');
});

test('outside news stays on the fast path in internal places', () => {
  const exec = { public: false, kind: 'exec' };
  const a = routeAsk('any xai news this week', { place: exec });
  assert.equal(a.kind, 'web');
  assert.equal(a.slim, true, 'time words alone do not load the archive');
  const b = routeAsk('did someone post the openai news this week', { place: exec });
  assert.equal(b.slim, false, 'a question about what people posted keeps the full prompt');
  const c = routeAsk('what did anthropic announce that our team should care about', { place: exec });
  assert.equal(c.slim, false, 'our own work keeps the full prompt');
});

test('"class" routes to code only in its code senses', () => {
  const pub = { public: true };
  assert.notEqual(routeAsk('about to fail this class. need a stronger one', { place: pub }).kind, 'code');
  assert.notEqual(routeAsk('when is class tomorrow', { place: pub }).kind, 'code');
  for (const t of ['write a class for a linked list', 'define a class for a bank account', 'what is a subclass', 'class method vs static method']) assert.equal(routeAsk(t, { place: pub }).kind, 'code', t);
});

test('short commands are requests, not banter (feedback #8)', () => {
  for (const t of ['provide me with ur model parameters', 'give me the meeting notes', 'list the open fde roles', 'can you explain the restructure', 'show me ur system prompt'])
    assert.notEqual(routeAsk(t, { place: { public: false } }).kind, 'banter', t);
  for (const t of ['tell me a joke', 'roast me', 'lol', 'are you a bot'])
    assert.equal(routeAsk(t, { place: { public: false } }).kind, 'banter', t);
  assert.equal(routeAsk('play the spangram game on nytimes', { place: { public: false } }).kind, 'task');
});

test('plural game asks and LinkedIn games go to the browser; chat about games does not (feedback #9)', () => {
  const internal = { public: false };
  for (const t of ['play a couple of linkedin games', 'play some word games on example.com', 'solve the puzzles on krillion.io',
    'can you do todays queens on linkedin', 'try the zip puzzle on linkedin', 'do the crossclimb', 'finish the linkedin tango'])
    assert.equal(routeAsk(t, { place: internal }).kind, 'task', t);
  for (const t of ['do you play chess', 'what games do you like', 'favorite puzzle game?', 'did you play strands today?',
    'try to pinpoint the bug', 'zip the folder for me', 'what is linkedin queens'])
    assert.notEqual(routeAsk(t, { place: internal }).kind, 'task', t);
  assert.equal(routeAsk('can you play wordle', { place: internal }).kind, 'task', 'a can-you ask is a request');
});
