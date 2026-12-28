import { createHash } from 'node:crypto';

// OpenAI's Responses API, for models that take function tools and reasoning together only there (GPT-6: chat
// completions answers 400 "function tools conflict with the requested reasoning_effort"). The rest of the bot speaks
// the chat-completions shape; this file translates one request and one response.
//
// Nothing is stored on OpenAI's side (store: false). The model's reasoning comes back encrypted and rides along on
// the assistant message as _items, because a tool loop has to return it unchanged.

const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text || '').join('\n') : c == null ? '' : String(c));

function parts(content, vision, clean) {
  if (!Array.isArray(content)) return [{ type: 'input_text', text: clean(text(content)) || '(empty)' }];
  const out = [];
  let skipped = 0;
  for (const p of content) {
    if (p?.type === 'text' && p.text) out.push({ type: 'input_text', text: clean(p.text) });
    const url = p?.type === 'image_url' ? p.image_url?.url || p.image_url : null;
    if (url && vision) out.push({ type: 'input_image', image_url: url, detail: 'high' }); else if (url) skipped++;
  }
  if (skipped) out.push({ type: 'input_text', text: `[${skipped} image(s) attached that this model cannot view]` });
  return out.length ? out : [{ type: 'input_text', text: '(empty)' }];
}

export function toResponses(m, body, { convId, clean = (s) => s } = {}) {
  const input = [];
  const vision = m.vision !== false;
  for (const msg of body.messages || []) {
    if (msg.role === 'system') input.push({ role: 'developer', content: [{ type: 'input_text', text: clean(text(msg.content)) }] });
    else if (msg.role === 'user') input.push({ role: 'user', content: parts(msg.content, vision, clean) });
    else if (msg.role === 'tool') {
      const output = Array.isArray(msg.content) ? parts(msg.content, vision, clean) : clean(text(msg.content)) || '(empty)';
      input.push({ type: 'function_call_output', call_id: msg.tool_call_id, output });
    } else if (msg.role === 'assistant') {
      // Encrypted reasoning only opens for the model that wrote it. Another model gets the plain text and calls.
      if (msg._items?.length && msg._model === m.model) { input.push(...msg._items); continue; }
      const t = clean(text(msg.content));
      if (t.trim()) input.push({ role: 'assistant', content: [{ type: 'output_text', text: t }] });
      for (const c of msg.tool_calls || []) input.push({ type: 'function_call', call_id: c.id, name: c.function?.name, arguments: c.function?.arguments || '{}' });
    }
  }
  const effort = body.reasoning_effort ? String(body.reasoning_effort).toLowerCase() : '';
  const out = {
    model: m.model, input, store: false,
    // Reasoning counts against this limit, so a small one leaves no room for the answer.
    max_output_tokens: Math.max(6000, body.max_tokens || m.maxTokens || 8000),
  };
  if (effort && m.effort !== false) out.reasoning = { effort: effort === 'minimal' ? 'low' : effort };
  if (body.tools?.length) {
    out.tools = body.tools.filter((t) => t?.type === 'function' && t.function).map(({ function: f }) => ({
      type: 'function', name: f.name, description: f.description || '', parameters: f.parameters?.type === 'object' ? f.parameters : { type: 'object', properties: {} }, strict: false,
    }));
    const c = body.tool_choice;
    out.tool_choice = c === 'any' ? 'required' : typeof c === 'string' ? c : c?.function?.name ? { type: 'function', name: c.function.name } : 'auto';
  }
  // Same place, same key: its long prompt is found in the cache again. Hashed, so no Discord ids leave the bot.
  if (convId) out.prompt_cache_key = createHash('sha256').update(String(convId)).digest('hex').slice(0, 40);
  return out;
}

export function fromResponses(j, m) {
  if (j?.status === 'failed' || j?.error) throw Object.assign(new Error(`${m.model}: ${String(j.error?.message || 'the response failed').slice(0, 300)}`), { status: 502 });
  const items = Array.isArray(j?.output) ? j.output : [];
  const said = items.filter((x) => x.type === 'message');
  const calls = items.filter((x) => x.type === 'function_call');
  // A reply can carry working commentary next to the answer: people get the answer.
  const final = said.filter((x) => x.phase === 'final_answer');
  const content = (final.length ? final : said).flatMap((x) => x.content || []);
  const words = content.map((c) => (c.type === 'output_text' ? c.text : c.type === 'refusal' ? c.refusal : '')).filter(Boolean).join('\n').trim();
  const refused = content.some((c) => c.type === 'refusal');
  const cut = j?.status === 'incomplete' && j.incomplete_details?.reason === 'max_output_tokens';
  if (!items.length && !cut) throw new Error(`${m.model}: empty response`);
  const u = j.usage || {};
  return {
    message: {
      role: 'assistant', content: words || null,
      ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.call_id, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' } })) } : {}),
      // A cut-off turn is not replayed: half a call or orphaned reasoning is refused.
      ...(cut ? {} : { _items: items }), _model: m.model,
    },
    finish: cut ? 'length' : refused ? 'content_filter' : calls.length ? 'tool_calls' : 'stop',
    usage: {
      prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0,
      prompt_tokens_details: { cached_tokens: u.input_tokens_details?.cached_tokens || 0, cache_write_tokens: 0 },
    },
    model: m.model, lane: 'responses',
  };
}
