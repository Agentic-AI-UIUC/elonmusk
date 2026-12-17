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
    'fill out this form https://forms.gle/x', 'can you register us for the AWS summit', 'use your browser to find the cheapest flight to SF',
    'play the spangram game on nytimes', 'play strands', 'strands again', 'try today\'s connections', 'solve the nyt mini crossword']) {
    assert.ok(isBrowserAsk(t), t);
    assert.equal(routeAsk(t, { place: { public: false } }).kind, 'task', t);
  }
  for (const t of ['who runs the club', 'what is the latest gpt model', 'lol', 'how does a browser work', 'what did ada say about the website yesterday', 'remind me at 5', 'what is strands', 'how does wordle work', 'i played a game of pool yesterday lol'])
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

test('the driver\'s tools are well-formed: Claude computer use plus ref tools, and every page action narrates itself', () => {
  const tools = _test.driverTools();
  const computer = tools.find((t) => t.name === 'computer');
  assert.equal(computer.type, 'computer_20251124');
  assert.ok(computer.display_width_px > 0 && computer.display_height_px > 0);
  const names = _test.PAGE_TOOLS.map((t) => t.name);
  for (const n of ['goto', 'click', 'type', 'fill', 'select', 'check', 'back', 'tab', 'find', 'note', 'remember', 'ask_human', 'done']) assert.ok(names.includes(n), n);
  for (const t of _test.PAGE_TOOLS) {
    const p = t.input_schema;
    for (const r of p.required) assert.ok(r in p.properties, `${t.name}.${r}`);
    if (!['done', 'note', 'remember'].includes(t.name)) assert.ok('say' in p.properties, `${t.name} must narrate`);
  }
});

test('older screens drop their images and page trees so a long run stays small', () => {
  const obs = (url, i) => ({ role: 'user', obs: url, content: [{ type: 'text', text: `big page ${i}`, obsText: true }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'x' } }] });
  const msgs = [];
  for (let i = 0; i < 9; i++) { msgs.push(obs(`https://a/${i}`, i)); msgs.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }); }
  const out = _test.forModel(msgs);
  assert.equal(out[0].content[0].text, '[earlier page: https://a/0]');
  assert.ok(!out[0].content.some((b) => b.type === 'image'), 'old screenshots are gone');
  const last = out[out.length - 2];
  assert.equal(last.content[0].text, 'big page 8');
  assert.ok(last.content.some((b) => b.type === 'image'), 'the newest screen keeps its screenshot');
  assert.ok(out.every((m) => m.content.every((b) => !('obsText' in b))), 'internal markers never reach the model');
});

test('known sites are pinned and look-alike domains are called out', () => {
  const p = _test.driverPrompt({ asker: 'Ada', place: '#general', goal: 'play today\'s krillion' });
  assert.match(p, /krillion: https:\/\/krillion\.io/);
  assert.match(p, /krillion\.org/);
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

test('a run that only found an earlier result is no success: the driver is told, and the report says what didn\'t happen', async () => {
  const { reportHeader, NOT_NOW } = await import('../src/browser.js');
  const p = _test.driverPrompt({ asker: 'Ada', place: '#general' });
  assert.match(p, /from before this run .*is not success/);
  assert.match(_test.PAGE_TOOLS.find((t) => t.name === 'done').description, /from before this run is not success/);
  const stale = 'The daily puzzle was already complete in this browser (one play per day), so I could not start a new run. Final screen is the completed results. Score: 410.';
  assert.match(reportHeader({ success: true, summary: stale }), /^Finished in the browser, but its report says part of the ask did not happen/);
  assert.equal(reportHeader({ success: true, summary: 'Submitted the form. Confirmation: "Thanks, Grace, you\'re registered."' }), 'Done in the browser');
  assert.equal(reportHeader({ success: false, summary: 'Stopped at the login page.' }), 'Not finished in the browser');
  for (const s of ['already played today', 'I wasn\'t able to submit it', 'blocked by a paywall', 'did not start']) assert.match(s, NOT_NOW, s);
  for (const s of ['Played all 7 rounds, final score 520', 'Signed Linus up; the page says "You\'re in"']) assert.doesNotMatch(s, NOT_NOW, s);
});

test('the run record: this place\'s runs only, newest first, from the last day, with what each reported', async () => {
  const { q } = await import('../src/db.js');
  const { browserRunsHere } = await import('../src/browser.js');
  const now = Date.UTC(2026, 11, 13, 6, 0, 0);
  const add = (at, channel, asker, goal, status, summary) => q('INSERT INTO browser_tasks (at, ended_at, day, asker_name, channel_id, goal, status, summary, steps, url) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(at, at + 60_000, '2026-12-13', asker, channel, goal, status, summary, 12, 'https://game.example/');
  add(now - 30 * 3600_000, 'RUNS-G', 'Ada', 'old run', 'done', 'yesterday');
  add(now - 3 * 3600_000, 'RUNS-G', 'Ada', 'Play today\'s puzzle', 'done', 'Played all 7 rounds. Score 410.');
  add(now - 2 * 3600_000, 'RUNS-G', 'Grace', 'Play it again with a new strategy', 'done', 'The puzzle was already complete in this browser, so I could not start a new run.');
  add(now - 1 * 3600_000, 'RUNS-STAFF', 'Linus', 'staff-only task', 'done', 'staff-only result');
  const r = browserRunsHere('RUNS-G', { now });
  const lines = r.text.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 2, 'a day back, this place only');
  assert.match(lines[0], /Grace.*finished, but its report says part of the ask did not happen/);
  assert.match(lines[1], /Ada.*-> done/);
  assert.match(r.text, /What it reported: The puzzle was already complete/);
  assert.ok(!/staff-only|old run/.test(r.text), 'another place\'s run or an old one leaked');
  assert.equal(r.latestAt, now - 2 * 3600_000 + 60_000);
  assert.deepEqual(browserRunsHere('NOWHERE', { now }), { text: '', latestAt: 0 });
  assert.deepEqual(browserRunsHere(null, { now }), { text: '', latestAt: 0 });
});

test('the prompt carries the run record and how the browser works; the fact-check reads the record whole', async () => {
  const { systemPrompt } = await import('../src/prompt.js');
  const { evidencePack } = await import('../src/verify.js');
  const runs = '- Sun 1:36 AM, asked by Grace: "Play it again" -> finished, but its report says part of the ask did not happen, 17 steps.\n  What it reported: already complete, could not start a new run.';
  const sys = systemPrompt({ mode: 'public', asker: { id: '1', name: 'Ada' }, browserRuns: runs });
  assert.match(sys, /=== BROWSER RUNS asked for in this place[^\n]*===\nWhat your browser actually did/);
  assert.ok(!systemPrompt({ mode: 'public', asker: { id: '1', name: 'Ada' } }).includes('=== BROWSER RUNS'), 'no block without runs');
  const pack = evidencePack(sys, 'Two dives today, a fresh VM gets around the cap.', 'didn\'t you only play once?');
  assert.match(pack.stable, /BROWSER RUNS[\s\S]*could not start a new run/);
});

test('a question about the runs gets the record right next to it; other asks don\'t', async () => {
  const { contextNotes } = await import('../src/answer.js');
  const runs = '- Sun 1:36 AM, asked by Grace: "Play it again" -> finished, but its report says part of the ask did not happen, 17 steps.\n  What it reported: already complete, could not start a new run.';
  const note = contextNotes({ qText: 'wait can\'t you only play it once a day?? did you actually do two dives', askerName: 'Ada', askerId: '1', channelId: 'G', browserRuns: runs });
  assert.match(note, /Your browser runs in this place \(live database records[\s\S]*could not start a new run[\s\S]*same saved profile/);
  assert.ok(!contextNotes({ qText: 'how did you build a trillion dollar company', askerName: 'Ada', askerId: '1', channelId: 'G', browserRuns: runs }).includes('browser runs'), 'unrelated banter gets no record');
  assert.ok(!contextNotes({ qText: 'did you play it twice', askerName: 'Ada', askerId: '1', channelId: 'G' }).includes('browser runs'), 'no runs here, no note');
});

// Dec 17: Strands. The screenshot clip started at (0, 0) in document coordinates, so a scrolled page came back blank.
function screenRun({ pageX = 0, pageY = 0, w = 1279, h = 712 } = {}) {
  const sent = [];
  const mouse = [];
  const cdp = {
    send: async (m, p) => {
      sent.push([m, p]);
      if (m === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX, pageY, clientWidth: w, clientHeight: h } };
      if (m === 'Page.captureScreenshot') return { data: 'SHOT' };
      return {};
    },
    detach: async () => {},
  };
  const page = {
    url: () => 'https://www.nytimes.com/games/strands', isClosed: () => false, waitForLoadState: async () => {}, waitForTimeout: async () => {},
    mouse: { click: async (x, y) => mouse.push(['click', x, y]), move: async (x, y) => mouse.push(['move', x, y]), down: async () => mouse.push(['down']), up: async () => mouse.push(['up']) },
    keyboard: { down: async () => {}, up: async () => {} },
  };
  const run = new _test.Run('S2', 'G');
  Object.assign(run, { browser: { isConnected: () => true }, page, context: { pages: () => [page], newCDPSession: async () => cdp } });
  return { run, sent, mouse };
}

test('screenshots show what is on screen after a scroll, and clicks land where the screenshot shows', async () => {
  const { run, sent, mouse } = screenRun({ pageY: 900 });
  const shot = await _test.computerAct(run, { action: 'screenshot' });
  assert.equal(shot.image, 'SHOT');
  const clip = sent.find(([m]) => m === 'Page.captureScreenshot')[1].clip;
  assert.deepEqual({ x: clip.x, y: clip.y, w: clip.width, h: clip.height, s: clip.scale }, { x: 0, y: 900, w: 1279, h: 712, s: 1 }, 'the clip starts at the scroll position');
  assert.deepEqual(_test.displaySize(run), { w: 1279, h: 712, s: 1 });
  await _test.computerAct(run, { action: 'zoom', region: [100, 50, 300, 150] });
  const zclip = sent.filter(([m]) => m === 'Page.captureScreenshot').at(-1)[1].clip;
  assert.deepEqual([zclip.x, zclip.y], [100, 950], 'a zoom reads the visible region too');

  // A window wider than asked for (AgentCore has handed out 1456x732): the screenshot is scaled to 1280 wide and a
  // click on it maps back by the same scale, not 1:1.
  const wide = screenRun({ w: 1456, h: 732 });
  await _test.computerAct(wide.run, { action: 'screenshot' });
  const d = _test.displaySize(wide.run);
  assert.equal(d.w, 1280);
  assert.ok(Math.abs(d.s - 1280 / 1456) < 1e-9);
  await _test.computerAct(wide.run, { action: 'left_click', coordinate: [640, 300] });
  const [, x, y] = wide.mouse.find((c) => c[0] === 'click');
  assert.ok(Math.abs(x - 728) < 0.01 && Math.abs(y - 300 * 1456 / 1280) < 0.01, `click at ${x},${y}`);
  assert.equal(mouse.length, 0);
});

test('the driver sizes its screen from the real window and knows browser keys and drags', () => {
  const { run } = screenRun();
  run.view = { w: 1456, h: 732, scale: 1280 / 1456, iw: 1280, ih: 644 };
  const computer = _test.driverTools(run).find((t) => t.name === 'computer');
  assert.deepEqual([computer.display_width_px, computer.display_height_px], [1280, 644]);
  const p = _test.driverPrompt({ asker: 'Ada', place: '#general', goal: 'play the spangram game on nytimes', run });
  assert.match(p, /screen 1280x644/);
  assert.match(p, /F12, DevTools, Ctrl\+Plus\/Minus zoom/);
  assert.match(p, /left_mouse_down at the start, mouse_move to each point/);
  assert.match(p, /the screenshot wins/);
});

test('Strands notes: the right ones are seeded and the wrong "portrait viewport" lesson is gone', async () => {
  const { q: q0 } = await import('../src/db.js');
  const notes = _test.siteNotes('nytimes.com');
  assert.ok(notes.some((n) => /not mobile-only/.test(n) && /Continue to Strands/.test(n)), 'how to get to the board');
  assert.ok(notes.some((n) => /click the last letter again to submit/.test(n)), 'how to enter a word');
  q0('INSERT INTO browser_site_notes (site, note, at, source) VALUES (?, ?, ?, ?)').run('nytimes.com', 'an old seed wording', Date.now(), 'seed');
  _test.seedNotes();
  assert.ok(!_test.siteNotes('nytimes.com').includes('an old seed wording'), 'a reworded seed replaces the old one');
  const { q } = await import('../src/db.js');
  q('INSERT INTO browser_site_notes (site, note, at, source) VALUES (?, ?, ?, ?)').run('nytimes.com', 'NYT Strands game at /games/strands requires a narrow/portrait viewport (less than ~700px wide) to render the game board.', Date.now(), 'driver');
  _test.seedNotes();
  assert.ok(!_test.siteNotes('nytimes.com').some((n) => /narrow\/portrait viewport/.test(n)), 'retracted');
  const before = q("SELECT COUNT(*) AS n FROM browser_site_notes WHERE source = 'seed'").get().n;
  _test.seedNotes();
  assert.equal(q("SELECT COUNT(*) AS n FROM browser_site_notes WHERE source = 'seed'").get().n, before, 'seeds go in once');
});

test('the driver thinks privately with room to act, and drops thinking cleanly when it is off', () => {
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'task' }] }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'tool_use', id: 't1', name: 'done', input: {} }] }];
  const on = _test.driverRequest({ system: [], tools: [], messages: msgs, think: true });
  assert.deepEqual(on.thinking, { type: 'adaptive' });
  assert.ok(on.max_tokens >= 16_000, 'thinking needs room under max_tokens');
  assert.ok(on.anthropic_beta.includes('computer-use-2025-11-24') && on.anthropic_beta.includes('effort-2025-11-24'));
  assert.equal(on.messages[1].content[0].type, 'thinking', 'thinking blocks go back unchanged');
  const off = _test.driverRequest({ system: [], tools: [], messages: msgs, think: false });
  assert.equal(off.thinking, undefined);
  assert.ok(!off.messages[1].content.some((b) => b.type === 'thinking'));
  assert.match(_test.driverPrompt({ asker: 'Ada', place: '#general', goal: 'strands' }), /never write a long analysis as your reply/);
});
