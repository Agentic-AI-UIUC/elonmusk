import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { closeNotteOrphans, fromPlaywright, notteApi, notteSearch, sessionRequest, toPlaywright } from '../src/browser-notte.js';

const config = { width: 1280, height: 800, maxMinutes: 20, keepOpenMin: 10, notte: { country: 'us', maxMinutes: 60 } };

test('a Notte session outlives the task, records nothing on their side and leaves from the chosen country', () => {
  const r = sessionRequest(config);
  assert.equal(r.max_duration_minutes, 60);
  assert.equal(r.idle_timeout_minutes, 15);
  assert.equal(r.record_session, false);
  assert.equal(r.log_session, false);
  assert.deepEqual(r.proxies, [{ type: 'notte', country: 'us' }]);
  assert.equal(sessionRequest({ ...config, keepOpenMin: 360 }).idle_timeout_minutes, 30);
  assert.equal(sessionRequest({ ...config, notte: { country: '', maxMinutes: 60 } }).proxies, false);
});

test('saved sign-ins survive the trip between the two cookie shapes', () => {
  const saved = { name: 'li_at', value: 'v', domain: '.www.linkedin.com', path: '/', secure: true, httpOnly: true, expiry: 1900000000, sameSite: 'None' };
  const there = toPlaywright(saved, 'www.linkedin.com');
  assert.equal(there.expires, 1900000000);
  assert.ok(!('expiry' in there));
  assert.deepEqual(fromPlaywright(there), saved);
  assert.ok(!('expires' in toPlaywright({ name: 'a', value: 'b' }, 'x.com')));
  assert.ok(!('expiry' in fromPlaywright({ name: 'a', value: 'b', expires: -1 })));
  // Chrome refuses SameSite=None on an insecure cookie, and one bad cookie fails the whole batch.
  assert.ok(!('sameSite' in toPlaywright({ name: 'a', value: 'b', sameSite: 'None' }, 'x.com')));
});

test('only this bot\'s leftover sessions are closed, search results are cleaned, and errors never carry the key', async () => {
  const calls = [];
  const srv = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/sessions?')) res.end(JSON.stringify({ items: [{ session_id: 'one', status: 'active' }] }));
    else if (req.url === '/search') res.end(JSON.stringify({ results: [{ url: 'https://a.com', name: ' A ', content: 'x\n y' }, { url: 'https://a.com', name: 'dup' }, { url: 'javascript:1', name: 'bad' }] }));
    else if (req.url === '/bad') { res.statusCode = 401; res.end(JSON.stringify({ message: 'bad key' })); } else res.end('{}');
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const notte = { apiUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'secret-key' };
  try {
    assert.equal(await closeNotteOrphans({ notte }), 1);
    assert.ok(calls[0].includes('tags[app]=elon-musk-bot'));
    assert.equal(calls[1], 'DELETE /sessions/one/stop');
    assert.deepEqual(await notteSearch(notte, 'q', 5), [{ title: 'A', url: 'https://a.com', snippet: 'x y' }]);
    await assert.rejects(() => notteApi(notte, 'GET', '/bad'), (e) => e.status === 401 && !e.message.includes('secret-key'));
  } finally { srv.close(); }
});

test('a Notte run follows the same rules for the bot\'s own accounts as Safari did', async () => {
  const { _test } = await import('../src/browser.js');
  const run = { notte: true, canPost: false, context: { signedIn: ['linkedin.com'] }, page: { url: () => 'https://www.linkedin.com/in/someone/' }, fullSnap: '- button "Connect" [ref=e5]\n- link "About" [ref=e6]' };
  assert.equal(_test.borrowed(run), true);
  assert.match(_test.refusedRef(run, ['e5']), /only a server operator/);
  assert.equal(_test.refusedRef(run, ['e6']), '');
  assert.equal(_test.borrowed({ ...run, canPost: true }), false);
  assert.equal(_test.borrowed({ ...run, notte: false }), false);
});
