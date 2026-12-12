import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';
import { Hash } from '@smithy/hash-node';

const { makeToken, readToken, liveUrl } = await import('../src/live-link.js');
const { presign } = await import('../deploy/live-view/sigv4.mjs');
const { routeAsk, isBrowserAsk } = await import('../src/router.js');
const { BROWSER_CLAIM, NO_WEB_HANDS, CLAIMS, claimCheck } = await import('../src/agent.js');
const { browser_task, browserReady, failLine, dedupeLines, _test } = await import('../src/browser.js');

const SECRET = 'test-secret-0123456789';

test('live links: a signed token reads back, and tampering, expiry or the wrong key fail', () => {
  const now = Date.UTC(2026, 11, 12, 5, 0, 0);
  const t = makeToken(SECRET, { sessionId: '01M9MA28WN59FPF6NPEE1TQZA6', kind: 'w', ttlSec: 3600, now });
  assert.match(t, /^01M9MA28WN59FPF6NPEE1TQZA6\.[0-9a-z]+\.w\.[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(readToken(SECRET, t, { now }), { sessionId: '01M9MA28WN59FPF6NPEE1TQZA6', kind: 'w', exp: Math.floor(now / 1000) + 3600 });
  assert.equal(readToken('other-secret', t, { now }), null);
  assert.equal(readToken(SECRET, t, { now: now + 3601_000 }), null, 'expired');
  const [sid, exp, , sig] = t.split('.');
  assert.equal(readToken(SECRET, `${sid}.${exp}.c.${sig}`, { now }), null, 'a watch link cannot be turned into a take-over link');
  assert.equal(readToken(SECRET, `${sid}.${(parseInt(exp, 36) + 99999).toString(36)}.w.${sig}`, { now }), null, 'expiry is signed');
  assert.equal(readToken(SECRET, `X${sid.slice(1)}.${exp}.w.${sig}`, { now }), null, 'session is signed');
  for (const bad of ['', 'a.b.c', 'a.b.c.d.e', `../../etc.${exp}.w.${sig}`, 'x'.repeat(300)]) assert.equal(readToken(SECRET, bad, { now }), null, bad);
  assert.throws(() => makeToken('', { sessionId: '01M9MA28WN59FPF6NPEE1TQZA6' }));
  assert.throws(() => makeToken(SECRET, { sessionId: '../x' }));
  assert.equal(liveUrl('https://x.lambda-url.us-east-2.on.aws/', t), `https://x.lambda-url.us-east-2.on.aws/w/${t}`);
});

test('the Lambda\'s presigned live-view URL matches the AWS SDK signer byte for byte', async () => {
  const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'FwoGZXIvYXdzE+/token==' };
  const now = new Date(Date.UTC(2026, 11, 12, 5, 6, 7));
  const host = 'bedrock-agentcore.us-east-2.amazonaws.com';
  const path = '/browser-streams/elon_musk_browser-aFZGy5pZNt/sessions/01M9MA28WN59FPF6NPEE1TQZA6/live-view';
  const ours = presign({ host, path, service: 'bedrock-agentcore', region: 'us-east-2', credentials, expiresIn: 300, now });
  const signer = new SignatureV4({ service: 'bedrock-agentcore', region: 'us-east-2', credentials, sha256: Hash.bind(null, 'sha256') });
  const p = await signer.presign(new HttpRequest({ protocol: 'https:', hostname: host, path, method: 'GET', headers: { host } }), { expiresIn: 300, signingDate: now });
  const want = new URL(`https://${host}${path}?${Object.entries(p.query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')}`);
  const got = new URL(ours);
  assert.equal(got.pathname, want.pathname);
  for (const k of ['X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'X-Amz-Security-Token', 'X-Amz-Signature'])
    assert.equal(got.searchParams.get(k), want.searchParams.get(k), k);
});

test('asks that need a browser route as commands', () => {
  for (const t of ['go to lu.ma/abc and rsvp me', 'sign me up for the hackathon on devpost', 'solve today\'s wordle', 'play the sudoku on websudoku.com',
    'use your computer to check our website', 'take a screenshot of agenticai.org', 'open https://example.com and click the first link',
    'fill out this form https://forms.gle/x', 'can you register us for the AWS summit', 'use your browser to find the cheapest flight to SF']) {
    assert.ok(isBrowserAsk(t), t);
    assert.equal(routeAsk(t, { place: { public: false } }).kind, 'task', t);
  }
  for (const t of ['who runs the club', 'what is the latest gpt model', 'lol', 'how does a browser work', 'what did ada say about the website yesterday', 'remind me at 5'])
    assert.ok(!isBrowserAsk(t), t);
});

test('a website action with no browser run behind it is a claim; "I can\'t browse" gets a nudge', () => {
  for (const t of ['Signed you up for the event.', 'RSVPd.', 'Submitted the form.', 'Here\'s the screenshot.', 'Solved the sudoku.', 'Placed the order.'])
    assert.ok(BROWSER_CLAIM.test(t), t);
  for (const t of ['Ada submitted her app yesterday?', 'The deadline passed.', 'Reminder is set.'])
    assert.ok(!BROWSER_CLAIM.test(t), t);
  assert.ok(CLAIMS.some(([k]) => k === 'browser'));
  assert.match(claimCheck('browser', 'Signed you up', []), /call browser_task now/);
  assert.match(claimCheck('browser', 'Signed you up', [{ name: 'browser_task', result: 'Not finished in the browser (1m 2s, 9 steps): Luma wants a login.' }]), /Luma wants a login/);
  for (const t of ['I can\'t browse websites.', 'I can\'t open that link for you', 'I don\'t have a browser', 'cannot fill out the form', 'I can\'t sign you up, do it yourself.'])
    assert.ok(NO_WEB_HANDS.test(t), t);
  for (const t of ['I can\'t access private channels.', 'I can\'t see that channel', 'Done, the reminder is set.'])
    assert.ok(!NO_WEB_HANDS.test(t), t);
});

test('the driver\'s tools are well-formed and every action narrates itself', () => {
  const names = _test.DRIVER_TOOLS.map((t) => t.function.name);
  for (const n of ['goto', 'click', 'type', 'fill', 'select', 'check', 'press', 'hover', 'scroll', 'wait', 'back', 'tab', 'find', 'note', 'ask_human', 'done']) assert.ok(names.includes(n), n);
  for (const t of _test.DRIVER_TOOLS) {
    const p = t.function.parameters;
    for (const r of p.required) assert.ok(r in p.properties, `${t.function.name}.${r}`);
    if (t.function.name !== 'done') assert.ok(p.required.includes('say'), `${t.function.name} must narrate`);
  }
  assert.ok(!_test.DRIVER_TOOLS.find((t) => t.function.name === 'type').function.parameters.required.includes('ref'), 'type works without a ref (keystrokes to the page)');
});

test('older page states shrink to one line so a long run stays small', () => {
  const msgs = [{ role: 'system', content: 's' }, { role: 'user', obs: 'https://a "A"', content: 'big page A' }, { role: 'assistant', content: null }, { role: 'user', obs: 'https://b "B"', content: 'big page B' }];
  _test.pruneObservations(msgs);
  assert.equal(msgs[1].content, '[earlier page: https://a "A"]');
  assert.equal(msgs[3].content, 'big page B');
});

test('browser_task refuses cleanly when unconfigured and simulates in a dry run', async () => {
  const { cfg } = await import('../src/config.js');
  const saved = cfg.browser.browserId;
  cfg.browser.browserId = '';
  assert.equal(browserReady(), false);
  assert.match(await browser_task({ goal: 'x' }, {}), /^Not done: my browser is not set up/);
  cfg.browser.browserId = 'b-1';
  assert.match(await browser_task({ goal: '' }, {}), /^Not done: no goal/);
  assert.match(await browser_task({ goal: 'rsvp on luma', start_url: 'lu.ma/x' }, { dryRun: true }), /^\[dry run\] Would run the browser on: "rsvp on luma" starting at https:\/\/lu\.ma\/x/);
  cfg.browser.browserId = saved;
});

test('daily caps: per person (operators exempt) and for the whole server', async () => {
  const { cfg } = await import('../src/config.js');
  const { q } = await import('../src/db.js');
  const { localParts } = await import('../src/util.js');
  const day = localParts().ymd;
  const keep = { per: cfg.browser.perUserDaily, all: cfg.browser.dailyMax };
  cfg.browser.perUserDaily = 2; cfg.browser.dailyMax = 5;
  for (let i = 0; i < 2; i++) q('INSERT INTO browser_tasks (at, day, asker_id) VALUES (?,?,?)').run(Date.now(), day, 'u1');
  assert.match(_test.capCheck({ asker: { id: 'u1' } }), /your 2 browser runs/);
  assert.equal(_test.capCheck({ asker: { id: 'u1' }, isOperator: true }), null);
  assert.equal(_test.capCheck({ asker: { id: 'u2' } }), null);
  for (let i = 0; i < 3; i++) q('INSERT INTO browser_tasks (at, day, asker_id) VALUES (?,?,?)').run(Date.now(), day, 'u3');
  assert.match(_test.capCheck({ asker: { id: 'u2' } }), /limit of 5 runs for the whole server/);
  cfg.browser.perUserDaily = keep.per; cfg.browser.dailyMax = keep.all;
});

// A stand-in page: a tree, a title, a URL, and locators whose click can be made to fail the way Playwright's does.
function fakeRun({ clickError = null } = {}) {
  const calls = [];
  const page = {
    url: () => 'https://game.example/play', title: async () => 'Daily game', isClosed: () => false,
    ariaSnapshot: async () => '- button "Start" [ref=e2]', screenshot: async () => { throw new Error('no screen here'); },
    waitForLoadState: async () => {}, waitForTimeout: async () => {}, evaluate: async () => { throw new Error('no window here'); },
    locator: (sel) => ({
      click: async (o) => { calls.push(['click', sel, o]); if (clickError) throw new Error(clickError); },
      dblclick: async () => { calls.push(['dblclick', sel]); if (clickError) throw new Error(clickError); },
      evaluate: async (_fn, arg) => { calls.push(['direct', sel, arg]); },
    }),
  };
  const run = new _test.Run('S1', 'G');
  Object.assign(run, { browser: { isConnected: () => true }, page, context: { pages: () => [page], newCDPSession: async () => { throw new Error('no cdp'); } } });
  return { run, calls };
}
const COVERED_LOG = 'locator.click: Timeout 6000ms exceeded.\nCall log:\n  - waiting for locator(\'aria-ref=e2\')\n  - attempting click action\n    - <div class="ad-slot">…</div> intercepts pointer events\n  - retrying click action';

test('a failed action says why: the cause from Playwright\'s call log, not just the timeout', () => {
  assert.equal(failLine(new Error(COVERED_LOG)), 'locator.click: Timeout 6000ms exceeded. (<div class="ad-slot">…</div> intercepts pointer events)');
  assert.equal(failLine(new Error('locator.fill: Timeout 6000ms exceeded.\nCall log:\n  - element is not visible')), 'locator.fill: Timeout 6000ms exceeded. (element is not visible)');
  assert.equal(failLine(new Error('net::ERR_NAME_NOT_RESOLVED at https://nope.example')), 'net::ERR_NAME_NOT_RESOLVED at https://nope.example');
});

test('a click something covers goes to the element itself; hidden ones and right-clicks never do', async () => {
  const covered = fakeRun({ clickError: COVERED_LOG });
  const out = await _test.act(covered.run, 'click', { ref: 'e2' });
  assert.match(out, /^Clicked it directly because something was covering it \(<div class="ad-slot">…<\/div>\)/);
  assert.deepEqual(covered.calls.map((c) => c[0]), ['click', 'direct']);
  const plain = fakeRun();
  assert.equal(await _test.act(plain.run, 'click', { ref: 'e2' }), 'Clicked.');
  assert.deepEqual(plain.calls.map((c) => c[0]), ['click']);
  const hidden = fakeRun({ clickError: 'locator.click: Timeout 6000ms exceeded.\nCall log:\n  - element is not visible' });
  await assert.rejects(_test.act(hidden.run, 'click', { ref: 'e2' }), /not visible/);
  assert.ok(!hidden.calls.some((c) => c[0] === 'direct'), 'a hidden element is never clicked behind the scenes');
  const right = fakeRun({ clickError: COVERED_LOG });
  await assert.rejects(_test.act(right.run, 'click', { ref: 'e2', button: 'right' }), /intercepts pointer events/);
});

test('a looping line in a report is kept once', () => {
  assert.equal(dedupeLines('Ran out of steps.  \nRan out of steps.\n\n\nran out of  steps.\nGot 3 of 7 in.'), 'Ran out of steps.\n\nGot 3 of 7 in.');
});

test('out of steps: the report keeps what it got done, and a looping one gives way to its own record', async () => {
  const setup = () => {
    const { run } = fakeRun();
    run.taskStartedAt = 1000; run.state.stepCount = 60;
    run.state.steps = [{ t: 500, say: 'an earlier task' }, { t: 1500, say: 'Starting the game' }, { t: 1600, say: 'Answering prompt 1 with Ada' }, { t: 1700, say: 'Saving the prompt 1 result', act: 'note' }];
    run.notes = ['Prompt 1: answered Ada, scored rare'];
    return run;
  };
  let seen = null;
  const good = await _test.wrapUp(setup(), { goal: 'play the daily game', asker: 'Grace', why: 'steps', ask: async (msgs, extra) => { seen = { msgs, extra }; return { message: { content: 'Got 1 of 7 prompts in: Ada (rare).\nStopped on prompt 2.' }, finish: 'stop' }; } });
  assert.equal(good, 'Got 1 of 7 prompts in: Ada (rare).\nStopped on prompt 2.');
  const asked = JSON.stringify(seen.msgs);
  assert.ok(asked.includes('Answering prompt 1 with Ada') && asked.includes('Prompt 1: answered Ada, scored rare'), 'it reads its narration and notes');
  assert.ok(!asked.includes('an earlier task'), 'only this task\'s steps');
  assert.ok(!seen.extra.tools && seen.extra.max_tokens <= 4000, 'no tools and a token cap');
  const loop = await _test.wrapUp(setup(), { goal: 'play', why: 'steps', ask: async () => ({ message: { content: 'Ran out of steps, reporting progress.\n'.repeat(400) }, finish: 'length' }) });
  assert.match(loop, /^Ran out of steps after 60 steps before finishing\.\nIts notes:\n- Prompt 1: answered Ada, scored rare\nIts last steps:\n- Starting the game/);
  assert.equal((loop.match(/reporting progress/g) || []).length, 0);
  const broken = await _test.wrapUp(setup(), { goal: 'play', why: 'time', ask: async () => { throw new Error('model down'); } });
  assert.match(broken, /^Ran out of time after 60 steps before finishing\.\nIts notes:/);
});
