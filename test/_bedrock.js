// A fake Amazon Bedrock runtime for tests: answers POST /model/{modelId}/invoke with Claude Messages API JSON.
// handler(who, body, modelId) returns { say }, { calls: [[name, args], ...] }, { status, error }, or 'hang'.
// who is 'main' (Opus), 'bulk' (Sonnet) or 'fb' (Haiku), from the model id in the path. HTTP/2 in clear text, like
// the Bedrock runtime client speaks.
import http2 from 'node:http2';

export async function fakeBedrock(handler) {
  let n = 0;
  const sessions = new Set();
  const server = http2.createServer();
  server.on('session', (s) => { sessions.add(s); s.on('close', () => sessions.delete(s)); });
  server.on('request', (req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const modelId = decodeURIComponent((req.url.match(/\/model\/([^/]+)\/invoke/) || [])[1] || '');
      const who = /opus/.test(modelId) ? 'main' : /sonnet/.test(modelId) ? 'bulk' : /haiku/.test(modelId) ? 'fb' : 'other';
      let body = {};
      try { body = JSON.parse(data || '{}'); } catch {}
      const out = handler(who, body, modelId);
      if (out === 'hang') return;
      if (out?.status) {
        res.writeHead(out.status, { 'content-type': 'application/json', 'x-amzn-errortype': out.type || 'InternalServerException' });
        return res.end(JSON.stringify({ message: out.error || 'boom' }));
      }
      const content = out?.calls
        ? out.calls.map(([name, input]) => ({ type: 'tool_use', id: `toolu_${++n}`, name, input }))
        : [{ type: 'text', text: out?.say ?? '' }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `msg_${++n}`, type: 'message', role: 'assistant', model: modelId, content,
        stop_reason: out?.calls ? 'tool_use' : 'end_turn',
        usage: { input_tokens: out?.usage?.input ?? 600, output_tokens: out?.usage?.output ?? 100, cache_read_input_tokens: out?.usage?.read ?? 400, cache_creation_input_tokens: 0 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  delete process.env.AWS_PROFILE;
  Object.assign(process.env, {
    LLM_ENDPOINT: base, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_REGION: 'us-east-2',
    LLM_US_REGIONS: 'us-east-2', LLM_GLOBAL_REGIONS: 'us-east-2',
  });
  delete process.env.AWS_SESSION_TOKEN;
  return { base, close: () => { for (const s of sessions) s.destroy(); server.close(); } };
}
