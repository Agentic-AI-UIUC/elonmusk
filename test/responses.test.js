import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { toResponses, fromResponses } from '../src/llm-responses.js';
import { chatOnce, CACHE_MARK, costOf } from '../src/llm-client.js';
import { prettyModel } from '../src/config.js';

const m = { model: 'gpt-6.2-sol', vision: true, maxTokens: 16000 };
const tools = [{ type: 'function', function: { name: 'web_search', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];

test('a chat request becomes a Responses request with tools and reasoning together, stored nowhere', () => {
  const r = toResponses(m, { reasoning_effort: 'medium', tools, max_tokens: 8000, messages: [
    { role: 'system', content: 'Rules.' },
    { role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AQ==' } }] },
  ] }, { convId: 'place-123' });
  assert.equal(r.store, false);
  assert.deepEqual(r.reasoning, { effort: 'medium' });
  assert.equal(r.tools[0].name, 'web_search');
  assert.equal(r.tools[0].strict, false);
  assert.equal(r.input[0].role, 'developer');
  assert.deepEqual(r.input[1].content.map((c) => c.type), ['input_text', 'input_image']);
  assert.equal(r.max_output_tokens, 8000);
  assert.ok(r.prompt_cache_key && !r.prompt_cache_key.includes('123'));
  assert.ok(!('max_tokens' in r) && !('messages' in r));
});

test('a tool loop hands the model its own reasoning back, and another model only the plain calls', () => {
  const j = { status: 'completed', output: [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'sealed', summary: [] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'web_search', arguments: '{"query":"x"}' },
  ], usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } } };
  const r = fromResponses(j, m);
  assert.equal(r.finish, 'tool_calls');
  assert.equal(r.message.tool_calls[0].id, 'call_1');
  assert.equal(r.usage.prompt_tokens_details.cached_tokens, 4);
  const messages = [{ role: 'user', content: 'hi' }, r.message, { role: 'tool', tool_call_id: 'call_1', content: 'found' }];
  const same = toResponses(m, { messages }).input;
  assert.deepEqual(same.map((x) => x.type || x.role), ['user', 'reasoning', 'function_call', 'function_call_output']);
  const other = toResponses({ ...m, model: 'gpt-6-luna' }, { messages }).input;
  assert.deepEqual(other.map((x) => x.type || x.role), ['user', 'function_call', 'function_call_output']);
  assert.ok(!JSON.stringify(other).includes('sealed'));
});

test('people get the final answer, not the working commentary; a cut-off or failed reply says so', () => {
  const msg = (phase, text) => ({ type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] });
  assert.equal(fromResponses({ status: 'completed', output: [msg('commentary', 'Checking.'), msg('final_answer', 'Yes.')] }, m).message.content, 'Yes.');
  const cut = fromResponses({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'reasoning', id: 'r' }] }, m);
  assert.equal(cut.finish, 'length');
  assert.ok(!cut.message._items);
  assert.throws(() => fromResponses({ status: 'failed', error: { message: 'boom' } }, m), /boom/);
  assert.throws(() => fromResponses({ status: 'completed', output: [] }, m), /empty/);
});

test('the client picks the endpoint by api and never sends private fields to a chat endpoint', async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; }).on('end', () => {
      seen.push({ url: req.url, body: JSON.parse(b) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url.endsWith('/responses')
        ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } }
        : { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }));
    });
  });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  try {
    const baseURL = `http://127.0.0.1:${srv.address().port}/v1`;
    const body = { messages: [{ role: 'system', content: `a${CACHE_MARK}b` }, { role: 'assistant', content: 'x', _items: [{ type: 'reasoning', encrypted_content: 'sealed' }], _model: 'gpt-6.2-sol' }, { role: 'user', content: 'hi' }] };
    assert.equal((await chatOnce({ ...m, baseURL, api: 'responses', apiKey: 'k' }, body)).message.content, 'ok');
    assert.equal((await chatOnce({ ...m, model: 'moonshotai/Kimi-K3', baseURL, api: 'chat', apiKey: 'k' }, body, { convId: 'c' })).message.content, 'ok');
  } finally { srv.close(); }
  assert.deepEqual(seen.map((s) => s.url), ['/v1/responses', '/v1/chat/completions']);
  assert.ok(!JSON.stringify(seen).includes('\u0001'));
  assert.ok(!JSON.stringify(seen[1].body).includes('sealed'));
});

test('GPT-6 names and long-prompt prices', () => {
  assert.equal(prettyModel('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(prettyModel('gpt-6-luna'), 'GPT-6 Luna');
  assert.equal(costOf('gpt-6.2-sol', { prompt_tokens: 100_000, completion_tokens: 0 }).toFixed(4), '0.2000');
  assert.equal(costOf('gpt-6.2-sol', { prompt_tokens: 500_000, completion_tokens: 0 }).toFixed(4), '2.0000');
});

test('what the bot says about itself follows the live settings, with nothing left over from an older setup', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const src = "import './test/_setup.js'; const p = await import('./src/prompt.js'); const f = p._test?.howYouWork || p.howYouWork; process.stdout.write(f()); process.exit(0);";
  const env = { PATH: process.env.PATH, FALLBACK_API_KEY: 'k', LLM_API_KEY: 'k', NOTTE_API_KEY: 'k' };
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--env-file=deploy/bot.env', '--env-file=deploy/smol/bot.env', '--input-type=module', '-e', src], { env, encoding: 'utf8' });
  assert.match(out, /Brain: GPT-6\.2 Sol by OpenAI, through OpenAI's API/);
  assert.match(out, /GPT-6 Luna/);
  assert.match(out, /Kimi K3, on Nebius, is the backup/);
  assert.match(out, /cloud, run by Notte/);
  assert.match(out, /smol machines/);
  // The one line that names the old setup is the one that says it is gone.
  const rest = out.split('\n').filter((l) => !l.startsWith('- Where it runs:')).join('\n');
  assert.doesNotMatch(rest, /Bedrock|AWS|Safari|on a Mac|Claude|Grok/);
  assert.doesNotMatch(readFileSync('src/prompt.js', 'utf8'), /Running on Claude/);
});
