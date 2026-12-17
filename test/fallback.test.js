import './_setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeBedrock } from './_bedrock.js';

// A fake Bedrock: each model does whatever the test says (answer, fail, hang). One region, so each model has two
// lanes (the us. and global. profiles).
const behave = { main: 'ok', bulk: 'ok', fb: 'ok' };
const hits = { main: 0, bulk: 0, fb: 0 };
const bodies = { main: [], bulk: [], fb: [] };
const fake = await fakeBedrock((who, body) => {
  hits[who]++;
  bodies[who].push(body);
  const b = behave[who];
  if (b === 'hang') return 'hang';
  if (b === 'fail') return { status: 500, error: 'boom' };
  if (b === 'denied') return { status: 403, type: 'AccessDeniedException', error: 'not allowed' };
  return { say: `answer from ${who}` };
});
Object.assign(process.env, { LLM_CONTEXT_TOKENS: '5000' });
const { chat, costOf, toAnthropic, fromAnthropic, CACHE_MARK } = await import('../src/llm-client.js');
after(() => fake.close());
const reset = (m, b, f) => { Object.assign(behave, { main: m, bulk: b, fb: f }); for (const k of Object.keys(hits)) { hits[k] = 0; bodies[k] = []; } };
const msg = (n = 10, effort = 'high') => ({ messages: [{ role: 'user', content: 'x'.repeat(n) }], reasoning_effort: effort });

test('Opus answers when it is up', async () => {
  reset('ok', 'ok', 'ok');
  const r = await chat(msg());
  assert.equal(r.message.content, 'answer from main');
  assert.equal(r.usedFallback, false);
  assert.equal(bodies.main[0].anthropic_version, 'bedrock-2023-05-31');
});

test('effort maps to Claude: high thinks adaptively, low does not', async () => {
  reset('ok', 'ok', 'ok');
  await chat(msg(10, 'high'));
  assert.equal(bodies.main[0].output_config?.effort, 'high');
  assert.equal(bodies.main[0].thinking?.type, 'adaptive');
  reset('ok', 'ok', 'ok');
  await chat(msg(10, 'low'));
  assert.equal(bodies.main[0].output_config?.effort, 'low');
  assert.equal(bodies.main[0].thinking, undefined);
});

test('Opus down: its lanes are tried, then Sonnet answers', async () => {
  reset('fail', 'ok', 'ok');
  const r = await chat(msg());
  assert.equal(r.message.content, 'answer from bulk');
  assert.equal(r.usedFallback, true);
  assert.ok(hits.main >= 2, `main was tried on its lanes (${hits.main})`);
});

test('Opus slow: no second wait on it, the next model answers', async () => {
  reset('hang', 'ok', 'ok');
  const t0 = Date.now();
  const r = await chat(msg(), { timeoutMs: 300 });
  assert.equal(r.message.content, 'answer from bulk');
  assert.equal(hits.main, 1, 'a timed-out model is not retried');
  assert.ok(Date.now() - t0 < 5000);
});

test('a prompt too big for Opus goes straight to the next model', async () => {
  reset('ok', 'ok', 'ok');
  const r = await chat(msg(40000));
  assert.notEqual(r.message.content, 'answer from main');
  assert.equal(hits.main, 0);
});

test('memory-layer calls start on Sonnet', async () => {
  reset('ok', 'ok', 'ok');
  const r = await chat(msg(), { tier: 'bulk' });
  assert.equal(r.message.content, 'answer from bulk');
});

// Last of the chat tests: a denied model's lanes stay cooled for 10 minutes.
test('Opus and Sonnet down: Haiku answers without effort or thinking', async () => {
  reset('denied', 'denied', 'ok');
  const r = await chat(msg());
  assert.equal(r.message.content, 'answer from fb');
  assert.equal(bodies.fb[0].output_config, undefined);
  assert.equal(bodies.fb[0].thinking, undefined);
});

test('the OpenAI-shaped request becomes a Claude request, cache breakpoints included', async () => {
  const req = await toAnthropic({
    messages: [
      { role: 'system', content: `static part${CACHE_MARK}knowledge${CACHE_MARK}per-question tail` },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'found it' },
    ],
    tools: [{ type: 'function', function: { name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
  }, { model: 'anthropic.claude-opus-4-6-v1', maxTokens: 1000 });
  assert.equal(req.system.length, 3);
  assert.ok(req.system[0].cache_control && req.system[1].cache_control && !req.system[2].cache_control, 'the per-question tail is not cached');
  assert.equal(req.tools[0].name, 'lookup');
  assert.ok(req.tools.at(-1).cache_control);
  assert.equal(req.messages[1].content[0].type, 'tool_use');
  assert.equal(req.messages[2].content[0].type, 'tool_result');
});

test('a Claude response comes back in the shape the callers use', () => {
  const r = fromAnthropic({ content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }, { type: 'text', text: 'Hi' }, { type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'x' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 } }, { model: 'anthropic.claude-opus-4-6-v1' });
  assert.equal(r.message.content, 'Hi');
  assert.equal(r.message.tool_calls[0].function.name, 'lookup');
  assert.equal(r.usage.prompt_tokens, 100);
  assert.equal(r.usage.prompt_tokens_details.cached_tokens, 90);
});

test('cost counts cached input at the cache price', () => {
  const c = costOf('anthropic.claude-opus-4-6-v1', { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 1_000_000 } });
  assert.ok(Math.abs(c - 0.5) < 1e-9);
  const d = costOf('anthropic.claude-sonnet-4-6', { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 });
  assert.ok(Math.abs(d - 18) < 1e-9);
  assert.equal(costOf('unknown-model', { prompt_tokens: 5 }), 0);
});
