import './_setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A fake Bedrock that plays back a script of model turns, one per request.
let script = [];
let turn = 0;
const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    const step = script[Math.min(turn++, script.length - 1)];
    const message = step.calls
      ? { role: 'assistant', content: null, tool_calls: step.calls.map(([name, args], i) => ({ id: `c${turn}-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }
      : { role: 'assistant', content: step.say };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'xai.grok-4.3', choices: [{ index: 0, finish_reason: 'stop', message }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
Object.assign(process.env, { LLM_BASE_URL: `${base}/v1`, LLM_API_KEY: 'test', BULK_BASE_URL: `${base}/v1`, VERIFY_ENABLED: 'false' });
after(() => server.close());

const { runAgent, BARE } = await import('../src/agent.js');
const { TOOLS } = await import('../src/tools.js');

const posts = [];
TOOLS.post_message = async (args) => { posts.push(args); return `Posted in thread "${args.channel}" in #staff: "${args.text}"`; };
const ctx = () => ({ asker: { id: '1', name: 'Ada' }, route: { kind: 'task', effort: 'medium', tier: 'bulk', rounds: 6 }, layers: [], corpus: [], noVerify: true });

test('one post per destination per answer, and a bare "True" after acting becomes a report', async () => {
  script = [
    { calls: [['post_message', { channel: 'test', text: 'Test post. @ada' }]] },
    { calls: [['post_message', { channel: 'test', text: 'Random thread test. @ada' }]] },
    { say: '**True**' },
    { say: 'Posted a test in thread "test" in #staff and pinged you.' },
  ];
  turn = 0;
  posts.length = 0;
  const r = await runAgent({ mode: 'mts', question: 'put a message in a random thread and ping me', contextText: '', ctx: ctx(), system: 'test' });
  assert.equal(posts.length, 1, 'the second post to the same thread never went out');
  assert.match(r.trace[1].result, /^Not posted again/);
  assert.equal(r.text, 'Posted a test in thread "test" in #staff and pinged you.');
});

test('bare reactions are recognized, real reports are not', () => {
  for (const t of ['True', '**True**', 'Yes.', 'Done!', 'Exactly', '!!']) assert.ok(BARE.test(t), t);
  for (const t of ['Done. Posted in "test".', 'Reminder #4 set for 9 AM', 'True. Give me the time and the text.']) assert.ok(!BARE.test(t), t);
});

test('assistant sign-offs come off the end of an answer, real questions stay', async () => {
  const { cleanText } = await import('../src/agent.js');
  assert.equal(cleanText('Category overrides are live. Let me know the next tweak.'), 'Category overrides are live.');
  assert.equal(cleanText('Done.\n\nLet me know if you need anything else!'), 'Done.');
  assert.equal(cleanText('Posted. Hope this helps.'), 'Posted.');
  assert.equal(cleanText('Two threads named test. Let me know which one.'), 'Two threads named test. Let me know which one.');
  assert.equal(cleanText('Let me know if that works'), 'Let me know if that works');
});

test('a bare "None." to a real question gets one retry with the specifics', async () => {
  script = [
    { say: 'None.' },
    { say: 'No pending reminders here. The last one, #2, posted Dec 9 8:30 AM CT.' },
  ];
  turn = 0;
  const c = ctx();
  c.route = { kind: 'task', effort: 'medium', tier: 'bulk', rounds: 6 };
  const r = await runAgent({ mode: 'mts', question: 'what reminders are set in this thread', contextText: '', ctx: c, system: 'test' });
  assert.equal(r.text, 'No pending reminders here. The last one, #2, posted Dec 9 8:30 AM CT.');
});

test('banter keeps its one-word replies', async () => {
  script = [{ say: 'True' }, { say: 'should not be asked for' }];
  turn = 0;
  const c = ctx();
  c.route = { kind: 'banter', effort: 'low', tier: 'bulk', rounds: 1 };
  const r = await runAgent({ mode: 'public', question: 'grok is the best model?', contextText: '', ctx: c, system: 'test' });
  assert.equal(r.text, 'True');
});
