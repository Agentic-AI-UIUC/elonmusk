import './_setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A fake Bedrock: each model's endpoint does whatever the test says (answer, fail, hang).
const behave = { main: 'ok', bulk: 'ok', fb: 'ok' };
const hits = { main: 0, bulk: 0, fb: 0 };
const bodies = { main: [], bulk: [], fb: [] };
const server = http.createServer((req, res) => {
  const who = req.url.split('/')[1];
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    hits[who]++;
    bodies[who].push(JSON.parse(data || '{}'));
    const b = behave[who];
    if (b === 'hang') return; // never answers
    if (b === 'fail') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"boom"}}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: who, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `answer from ${who}` } }], usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } } }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
Object.assign(process.env, {
  LLM_BASE_URL: `${base}/main/v1`, LLM_MODEL: 'xai.grok-4.6', LLM_API_KEY: 'test', LLM_CONTEXT_TOKENS: '5000',
  BULK_BASE_URL: `${base}/bulk/v1`, BULK_MODEL: 'xai.grok-4.3',
  FALLBACK_BASE_URL: `${base}/fb/v1`, FALLBACK_MODEL: 'moonshotai.kimi-k2-thinking',
});
const { chat, costOf } = await import('../src/llm-client.js');
after(() => server.close());
const reset = (m, b, f) => { Object.assign(behave, { main: m, bulk: b, fb: f }); for (const k of Object.keys(hits)) { hits[k] = 0; bodies[k] = []; } };
const msg = (n = 10) => ({ messages: [{ role: 'user', content: 'x'.repeat(n) }], reasoning_effort: 'high' });

test('main answers when it is up', async () => {
  reset('ok', 'ok', 'ok');
  const r = await chat(msg());
  assert.equal(r.message.content, 'answer from main');
  assert.equal(r.usedFallback, false);
});

test('main down: one retry, then the 1M-context model answers', async () => {
  reset('fail', 'ok', 'ok');
  const r = await chat(msg());
  assert.equal(r.message.content, 'answer from bulk');
  assert.equal(r.usedFallback, true);
  assert.equal(hits.main, 2);
});

test('main slow: no second wait on it, the next model answers', async () => {
  reset('hang', 'ok', 'ok');
  const t0 = Date.now();
  const r = await chat(msg(), { timeoutMs: 300 });
  assert.equal(r.message.content, 'answer from bulk');
  assert.equal(hits.main, 1, 'a timed-out model is not retried');
  assert.ok(Date.now() - t0 < 5000);
});

test('Grok down: Kimi answers without reasoning_effort', async () => {
  reset('fail', 'fail', 'ok');
  const r = await chat(msg());
  assert.equal(r.message.content, 'answer from fb');
  assert.equal(bodies.fb[0].reasoning_effort, undefined);
});

test('a prompt too big for main goes straight to the 1M-context model', async () => {
  reset('ok', 'ok', 'ok');
  const r = await chat(msg(40000));
  assert.equal(r.message.content, 'answer from bulk');
  assert.equal(hits.main, 0);
});

test('memory-layer calls start on the 1M-context model', async () => {
  reset('ok', 'ok', 'ok');
  const r = await chat(msg(), { tier: 'bulk' });
  assert.equal(r.message.content, 'answer from bulk');
});

test('cost counts cached input at the cache price', () => {
  const c = costOf('xai.grok-4.3', { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 1_000_000 } });
  assert.ok(Math.abs(c - 0.2) < 1e-9);
  const d = costOf('xai.grok-4.6', { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 });
  assert.ok(Math.abs(d - 8.8) < 1e-9);
  assert.equal(costOf('unknown-model', { prompt_tokens: 5 }), 0);
});
