import { cfg } from './config.js';
import { toResponses, fromResponses } from './llm-responses.js';

// Claude on Amazon Bedrock (Anthropic's Messages API through InvokeModel), in layers:
//   main     Claude Opus 4.6: every answer and command, images, and the browser driver.
//   bulk     Claude Sonnet 4.6: the memory layer that reads the whole server history, the fact-check,
//            briefings, profiles, learning and summaries. Backs main up.
//   fallback Claude Haiku 4.5: last resort.
// Opus 4.6 and Sonnet 4.6 have a 1M-token window at the standard price.
//
// The rest of the bot speaks the OpenAI chat shape (system/user/assistant/tool messages, tool_calls, image_url
// parts). This file translates both ways, so callers didn't change. An assistant message keeps Claude's raw content
// blocks in _blocks (thinking blocks have to go back unchanged when a tool loop continues).
//
// Rate limits: this account gets only 5 requests a minute per model, per source region and per profile type (us.
// or global.). Quotas are counted per region, so each model has a pool of lanes (region x profile, 13 that work as
// of Dec 17, 2026), and every call takes the first lane with room. A throttled lane cools off and the call moves on
// at once; when every lane is full the call waits a little, then the chain moves to the next model.
//
// Caching: the system prompt can carry CACHE_MARK between its stable part and the per-question tail; each part
// becomes its own cached block. Tools and the newest message are cached too, so tool rounds re-read cheaply.

export const CACHE_MARK = '\n\u0001cache\u0001\n';

const clients = new Map();
let sdk = null;
async function runtime(region) {
  if (!sdk) sdk = await import('@aws-sdk/client-bedrock-runtime');
  const key = `${region}|${cfg.llmEndpoint || ''}`;
  if (!clients.has(key)) {
    clients.set(key, new sdk.BedrockRuntimeClient({
      region, maxAttempts: 1,
      ...(cfg.llmEndpoint ? { endpoint: cfg.llmEndpoint } : {}),
    }));
  }
  return clients.get(key);
}

export const MODELS = { primary: cfg.llm, main: cfg.llm, bulk: cfg.bulk, fallback: cfg.fallback };

// ---------- lanes (region x profile) ----------

const LANES = new Map(); // model id -> lanes, shared by every copy of a model's config
function lanesOf(m) {
  if (LANES.has(m.model)) return LANES.get(m.model);
  const lanes = [];
  const us = m.usRegions || [];
  const gl = m.globalRegions || [];
  // US lanes first, alternating profile types per region; overseas global lanes last (slower round trip).
  const usSet = new Set(us);
  for (const r of [...new Set([...us, ...gl.filter((x) => x.startsWith('us-'))])]) {
    if (usSet.has(r)) lanes.push({ region: r, id: `us.${m.model}`, calls: [], coolUntil: 0 });
    if (gl.includes(r)) lanes.push({ region: r, id: `global.${m.model}`, calls: [], coolUntil: 0 });
  }
  for (const r of gl.filter((x) => !x.startsWith('us-'))) lanes.push({ region: r, id: `global.${m.model}`, calls: [], coolUntil: 0 });
  if (!lanes.length) lanes.push({ region: m.region || 'us-east-2', id: m.model, calls: [], coolUntil: 0 });
  LANES.set(m.model, lanes);
  return lanes;
}

const WINDOW = 60_000;
function room(lane, rpm, now) {
  lane.calls = lane.calls.filter((t) => now - t < WINDOW);
  return now >= lane.coolUntil && lane.calls.length < rpm;
}
// The first lane with room, or how long until one frees up.
function pickLane(m, now = Date.now(), skip = new Set()) {
  const rpm = m.rpm || 5;
  const lanes = lanesOf(m).filter((l) => !skip.has(l));
  const free = lanes.find((l) => room(l, rpm, now));
  if (free) return { lane: free, wait: 0 };
  let wait = Infinity;
  for (const l of lanes) {
    const byCalls = l.calls.length >= rpm ? l.calls[0] + WINDOW - now : 0;
    wait = Math.min(wait, Math.max(byCalls, l.coolUntil - now, 0));
  }
  return { lane: null, wait };
}
export function laneStatus() {
  const now = Date.now();
  return Object.fromEntries(Object.entries({ main: MODELS.main, bulk: MODELS.bulk, fallback: MODELS.fallback }).filter(([, m]) => m?.model).map(([k, m]) => {
    const lanes = lanesOf(m);
    const used = lanes.reduce((s, l) => s + l.calls.filter((t) => now - t < WINDOW).length, 0);
    return [k, { model: m.model, lanes: lanes.length, perMinute: lanes.length * (m.rpm || 5), usedLastMinute: used, cooling: lanes.filter((l) => l.coolUntil > now).length }];
  }));
}

// ---------- token estimates and cost ----------

// Rough token count of a request (Claude's tokenizer gives ~3.5 chars per token on this server's chat).
export function estimateTokens(body) {
  let n = 0;
  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') n += msg.content.length;
    else if (Array.isArray(msg.content)) for (const p of msg.content) n += p.type === 'text' ? String(p.text || '').length : 5000;
    if (msg.tool_calls) n += JSON.stringify(msg.tool_calls).length;
  }
  if (body.tools) n += JSON.stringify(body.tools).length;
  return Math.ceil(n / 3.5);
}

const stats = { calls: 0, cached: 0, input: 0, throttled: 0 };
export const cacheStats = () => ({ ...stats });

// Dollar cost of one call from its usage block: [input, cache read, output, cache write] per 1M tokens.
export function costOf(model, usage = {}) {
  const p = cfg.prices?.[model];
  if (!p) return 0;
  const inTok = usage.prompt_tokens || 0;
  const cached = Math.min(inTok, usage.prompt_tokens_details?.cached_tokens || 0);
  const written = Math.min(inTok - cached, usage.prompt_tokens_details?.cache_write_tokens || 0);
  const out = usage.completion_tokens || 0;
  // GPT-6 bills a request over 272K input tokens at twice the input and cache rates and 1.5 times the output rate.
  if (/^gpt-6/.test(model) && inTok > 272_000) return ((inTok - cached) * p[0] * 2 + cached * p[1] * 2 + out * p[2] * 1.5) / 1e6;
  return ((inTok - cached - written) * p[0] + cached * p[1] + out * p[2] + written * (p[3] ?? p[0] * 1.25)) / 1e6;
}
// One line of per-layer accounting: { layer, model, in, cached, out, ms, cost }.
export function layerUse(layer, r, ms) {
  const u = r?.usage || {};
  return { layer, model: r?.model || null, in: u.prompt_tokens || 0, cached: u.prompt_tokens_details?.cached_tokens || 0, out: u.completion_tokens || 0, ms: ms ?? null, cost: Number(costOf(r?.model, u).toFixed(5)) };
}

// ---------- OpenAI shape -> Anthropic Messages ----------

const IMG_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text || '').join('\n') : c == null ? '' : String(c));
const safeJson = (s) => { if (s && typeof s === 'object') return s; try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v }; } catch { return { raw: String(s || '') }; } };

async function imageBlock(url) {
  const u = String(url || '');
  let mime, data;
  const m = u.match(/^data:([^;,]+);base64,(.+)$/s);
  if (m) { mime = m[1].toLowerCase(); data = m[2]; } else if (/^https?:\/\//i.test(u)) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return null;
      mime = (r.headers.get('content-type') || '').split(';')[0].toLowerCase();
      data = Buffer.from(await r.arrayBuffer()).toString('base64');
    } catch { return null; }
  } else return null;
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!IMG_TYPES.has(mime) || data.length > 7_000_000) return null;
  return { type: 'image', source: { type: 'base64', media_type: mime, data } };
}

async function partsToBlocks(content, { vision = true } = {}) {
  if (typeof content === 'string' || content == null) {
    const t = String(content ?? '');
    return t.trim() ? [{ type: 'text', text: t }] : [];
  }
  const out = [];
  let skipped = 0;
  for (const p of content) {
    if (p?.type === 'text') { if (String(p.text || '').trim()) out.push({ type: 'text', text: String(p.text) }); } else if (p?.type === 'image_url' || p?.type === 'image') {
      if (p.type === 'image' && p.source) { if (vision) out.push(p); else skipped++; continue; }
      const b = vision ? await imageBlock(p.image_url?.url || p.image_url) : null;
      if (b) out.push(b); else skipped++;
    } else if (p && typeof p === 'object' && p.type) out.push(p); // already an Anthropic block
  }
  if (skipped) out.push({ type: 'text', text: `[${skipped} image(s) attached that could not be shown to this model]` });
  return out;
}

function splitSystem(text) {
  const parts = String(text || '').split(CACHE_MARK).map((s) => s).filter((s) => s.trim());
  return parts.map((t) => ({ type: 'text', text: t }));
}

const toAnthropicTool = (t) => (t?.type === 'function' && t.function
  ? { name: t.function.name, description: String(t.function.description || '').slice(0, 10_000), input_schema: t.function.parameters?.type === 'object' ? t.function.parameters : { type: 'object', properties: {} } }
  : t);

// Tool calls and results as plain text, for a call that has no tool definitions (Claude rejects tool blocks then).
function flattenTools(msgs) {
  for (const mm of msgs) {
    mm.content = mm.content.map((b) => {
      if (b.type === 'tool_use') return { type: 'text', text: `[called ${b.name} ${JSON.stringify(b.input).slice(0, 2000)}]` };
      if (b.type === 'tool_result') {
        const t = typeof b.content === 'string' ? b.content : (b.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
        return { type: 'text', text: `[result: ${t}]` };
      }
      if (b.type === 'thinking' || b.type === 'redacted_thinking') return null;
      return b;
    }).filter(Boolean);
    if (!mm.content.length) mm.content = [{ type: 'text', text: '(empty)' }];
  }
}

export async function toAnthropic(body, m) {
  const system = [];
  const msgs = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = msgs.at(-1);
    if (last && last.role === role) last.content.push(...blocks); else msgs.push({ role, content: blocks });
  };
  for (const msg of body.messages || []) {
    if (msg.role === 'system') { system.push(...splitSystem(textOf(msg.content))); continue; }
    if (msg.role === 'user') { push('user', await partsToBlocks(msg.content, { vision: m.vision !== false })); continue; }
    if (msg.role === 'assistant') {
      let blocks;
      if (Array.isArray(msg._blocks) && msg._blocks.length) {
        // Thinking blocks are signed per model: drop them when a different model continues the conversation.
        blocks = msg._blocks.filter((b) => (b.type !== 'thinking' && b.type !== 'redacted_thinking') || msg._model === m.model).map((b) => ({ ...b }));
        blocks = blocks.filter((b) => b.type !== 'text' || String(b.text || '').trim());
      } else {
        blocks = [];
        const t = textOf(msg.content);
        if (t.trim()) blocks.push({ type: 'text', text: t });
        for (const tc of msg.tool_calls || []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input: safeJson(tc.function?.arguments) });
      }
      push('assistant', blocks.length ? blocks : [{ type: 'text', text: '(no reply)' }]);
      continue;
    }
    if (msg.role === 'tool') {
      let content = Array.isArray(msg.content) ? await partsToBlocks(msg.content, { vision: m.vision !== false }) : String(msg.content ?? '');
      if (typeof content === 'string' && !content.trim()) content = '(empty)';
      if (Array.isArray(content) && !content.length) content = '(empty)';
      push('user', [{ type: 'tool_result', tool_use_id: msg.tool_call_id, content, ...(msg.is_error ? { is_error: true } : {}) }]);
    }
  }
  // Tool results go first in their user message.
  for (const mm of msgs) if (mm.role === 'user') mm.content.sort((a, b) => (b.type === 'tool_result') - (a.type === 'tool_result'));
  if (!msgs.length || msgs[0].role !== 'user') msgs.unshift({ role: 'user', content: [{ type: 'text', text: '(start)' }] });
  if (msgs.at(-1).role === 'assistant') msgs.push({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });

  let tools = [...(body.tools || []).map(toAnthropicTool), ...(body.anthropic_tools || [])];
  const hasToolBlocks = msgs.some((mm) => mm.content.some((b) => b.type === 'tool_use' || b.type === 'tool_result'));
  if (!tools.length && hasToolBlocks) flattenTools(msgs);

  const req = { anthropic_version: 'bedrock-2023-05-31', max_tokens: body.max_tokens || m.maxTokens || 8000, messages: msgs };
  if (system.length) req.system = system;
  if (tools.length) {
    tools = tools.map((t) => ({ ...t }));
    tools[tools.length - 1].cache_control = { type: 'ephemeral' };
    req.tools = tools;
    if (body.tool_choice === 'none') req.tool_choice = { type: 'none' };
    else if (body.tool_choice === 'required' || body.tool_choice === 'any') req.tool_choice = { type: 'any' };
    else if (body.tool_choice?.function?.name) req.tool_choice = { type: 'tool', name: body.tool_choice.function.name };
  }
  // Cache breakpoints (Claude allows 4): the last tool, the system parts (the stable part, then the end), the newest message.
  let marks = tools.length ? 1 : 0;
  // System parts before the last one are stable (CACHE_MARK splits them off); the last part is the per-question tail.
  const sys = req.system || [];
  for (const s of (sys.length > 1 ? sys.slice(0, -1) : sys).slice(0, 2)) { s.cache_control = { type: 'ephemeral' }; marks++; }
  if (marks < 4) {
    const last = msgs.at(-1).content;
    const tgt = [...last].reverse().find((b) => b.type === 'text' || b.type === 'tool_result' || b.type === 'image');
    if (tgt) tgt.cache_control = { type: 'ephemeral' };
  }

  // Effort: low = no extended thinking; medium/high = adaptive thinking at that effort.
  const effort = body.reasoning_effort ? String(body.reasoning_effort).toLowerCase() : '';
  const betas = new Set(body.betas || []);
  if (effort && m.effort !== false) {
    const level = effort === 'minimal' ? 'low' : ['xhigh', 'max'].includes(effort) ? 'high' : effort;
    req.output_config = { effort: level };
    betas.add('effort-2025-11-24');
    // Thinking only when the last assistant turn with tools (if any) kept its thinking, or Claude rejects the call.
    const lastToolTurn = [...msgs].reverse().find((mm) => mm.role === 'assistant' && mm.content.some((b) => b.type === 'tool_use'));
    const continuesWithoutThinking = lastToolTurn && !lastToolTurn.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking');
    if (level !== 'low' && m.thinking !== false && !continuesWithoutThinking && req.tool_choice?.type !== 'any' && req.tool_choice?.type !== 'tool') {
      req.thinking = { type: 'adaptive' };
      req.max_tokens = Math.max(req.max_tokens, 16_000);
    }
  }
  if (!req.thinking) for (const mm of msgs) if (mm.role === 'assistant') mm.content = mm.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking').concat();
  for (const mm of msgs) if (!mm.content.length) mm.content = [{ type: 'text', text: '(empty)' }];
  if (betas.size) req.anthropic_beta = [...betas];
  return req;
}

// ---------- Anthropic Messages -> OpenAI shape ----------

export function fromAnthropic(j, m) {
  const content = Array.isArray(j?.content) ? j.content : [];
  const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  const tool_calls = content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } }));
  const u = j?.usage || {};
  const read = u.cache_read_input_tokens || 0;
  const write = u.cache_creation_input_tokens || 0;
  const usage = {
    prompt_tokens: (u.input_tokens || 0) + read + write,
    completion_tokens: u.output_tokens || 0,
    prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write },
    ...(u.output_tokens_details?.thinking_tokens ? { completion_tokens_details: { reasoning_tokens: u.output_tokens_details.thinking_tokens } } : {}),
  };
  const finish = j?.stop_reason === 'tool_use' ? 'tool_calls' : j?.stop_reason === 'max_tokens' ? 'length' : j?.stop_reason === 'refusal' ? 'content_filter' : 'stop';
  return { message: { role: 'assistant', content: text || null, ...(tool_calls.length ? { tool_calls } : {}), _blocks: content, _model: m.model }, finish, usage, model: m.model, raw: j };
}

// ---------- one call ----------

const statusOf = (e) => e?.status || e?.$metadata?.httpStatusCode || (e?.name === 'ThrottlingException' ? 429 : e?.name === 'ModelTimeoutException' ? 408 : e?.name === 'ServiceUnavailableException' ? 503 : undefined);
const throttled = (e) => statusOf(e) === 429 || /Throttling|Too many requests|rate exceeded/i.test(`${e?.name} ${e?.message}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function wrapErr(e, lane) {
  const err = e instanceof Error ? e : new Error(String(e));
  if (!err.status) err.status = statusOf(e);
  if (lane) err.lane = `${lane.region}/${lane.id}`;
  return err;
}

// ---------- OpenAI-compatible endpoints (OpenAI, Nebius, Bedrock mantle) ----------
// A model with baseURL is called as chat completions with a bearer key. The bot already speaks this shape, so the
// body passes through with Claude-only fields removed. convId becomes xAI's x-grok-conv-id (prompt-cache reuse).
const unmark = (s) => String(s || '').split(CACHE_MARK).join('\n');
const OPENAI_KEYS = new Set(['messages', 'tools', 'tool_choice', 'max_tokens', 'temperature', 'top_p', 'reasoning_effort', 'response_format', 'stop']);
function openaiBody(m, body) {
  const out = { model: m.model };
  for (const [k, v] of Object.entries(body)) if (OPENAI_KEYS.has(k)) out[k] = v;
  out.messages = (body.messages || []).map(({ _blocks, _model, _items, ...msg }) => {
    if (typeof msg.content === 'string') msg.content = msg.content.split(CACHE_MARK).join('\n');
    else if (Array.isArray(msg.content)) msg.content = msg.content.map((p) => (p?.type === 'text' ? { ...p, text: String(p.text || '').split(CACHE_MARK).join('\n') } : p));
    return msg;
  });
  if (!m.vision) out.messages = stripImages(out.messages);
  // Grok reasons before every answer, so a small max_tokens leaves no room for the answer.
  out.max_tokens = Math.max(4000, body.max_tokens || m.maxTokens || 8000);
  return out;
}
async function openaiOnce(m, body, { timeoutMs, convId } = {}) {
  const left = timeoutMs || m.timeoutMs || 120_000;
  const headers = { Authorization: `Bearer ${m.apiKey}`, 'Content-Type': 'application/json' };
  const responses = m.api === 'responses';
  if (convId && /grok/i.test(m.model)) headers['x-grok-conv-id'] = String(convId).slice(0, 120);
  let res;
  try {
    res = await fetch(`${m.baseURL.replace(/\/$/, '')}/${responses ? 'responses' : 'chat/completions'}`, { method: 'POST', headers, body: JSON.stringify(responses ? toResponses(m, body, { convId, clean: unmark }) : openaiBody(m, body)), signal: AbortSignal.timeout(left) });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw Object.assign(new Error(`${m.model} timed out after ${Math.round(left / 1000)}s`), { name: 'TimeoutError' });
    throw e;
  }
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`${m.model} ${res.status}: ${text.slice(0, 300)}`), { status: res.status, ...(res.status === 429 ? { name: 'ThrottlingException' } : {}) });
  const j = JSON.parse(text);
  if (responses) {
    const r = fromResponses(j, m);
    stats.calls++; stats.input += r.usage.prompt_tokens; stats.cached += r.usage.prompt_tokens_details.cached_tokens;
    return r;
  }
  const choice = j.choices?.[0];
  if (!choice) throw new Error(`${m.model}: empty response`);
  const u = j.usage || {};
  const usage = { prompt_tokens: u.prompt_tokens || 0, completion_tokens: u.completion_tokens || 0, prompt_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens || 0, cache_write_tokens: 0 } };
  stats.calls++; stats.input += usage.prompt_tokens; stats.cached += usage.prompt_tokens_details.cached_tokens;
  const message = { role: 'assistant', content: choice.message?.content ?? null, ...(choice.message?.tool_calls?.length ? { tool_calls: choice.message.tool_calls } : {}), _model: m.model };
  return { message, finish: choice.finish_reason, usage, model: m.model, lane: 'chat' };
}
const isClaude = (m) => !!m?.model && !m.baseURL;

// One call on one model, rotating through its lanes. Throws on error or timeout.
// opts: { timeoutMs, maxWaitMs (how long to wait for a free lane), raw (body is already an Anthropic request) }
export async function chatOnce(m, body, { timeoutMs, maxWaitMs, convId } = {}) {
  if (m?.baseURL) {
    if (body.anthropic_version) throw Object.assign(new Error(`${m.model} cannot take a native Claude request`), { status: 400 });
    return openaiOnce(m, body, { timeoutMs, convId });
  }
  const req = body.anthropic_version ? body : await toAnthropic(body, m);
  const payload = JSON.stringify(req);
  const deadline = Date.now() + (timeoutMs || m.timeoutMs || 120_000);
  const waitCap = maxWaitMs ?? m.maxWaitMs ?? 12_000;
  const tried = new Set();
  let waited = 0;
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    let { lane, wait } = pickLane(m, Date.now(), tried);
    if (!lane && tried.size) ({ lane, wait } = pickLane(m, Date.now())); // every lane tried once: any lane with room
    if (!lane) {
      if (waited + wait > waitCap || Date.now() + wait > deadline) {
        const broken = lanesOf(m).filter((l) => l.lastError && l.coolUntil > Date.now() + 60_000);
        const e = lastErr || (broken.length === lanesOf(m).length
          ? Object.assign(new Error(`${m.model}: no lane can serve it (${broken[0].lastError})`), { status: 403 })
          : Object.assign(new Error(`${m.model}: all ${lanesOf(m).length} lanes are at their rate limit`), { status: 429, name: 'ThrottlingException' }));
        throw wrapErr(e);
      }
      await sleep(Math.max(250, wait + 50));
      waited += wait + 50;
      continue;
    }
    lane.calls.push(Date.now());
    tried.add(lane);
    const ac = new AbortController();
    const left = Math.max(1000, deadline - Date.now());
    const timer = setTimeout(() => ac.abort(), left);
    try {
      const client = await runtime(lane.region);
      const res = await client.send(new sdk.InvokeModelCommand({ modelId: lane.id, contentType: 'application/json', accept: 'application/json', body: payload }), { abortSignal: ac.signal });
      const j = JSON.parse(new TextDecoder().decode(res.body));
      const out = fromAnthropic(j, m);
      stats.calls++; stats.input += out.usage.prompt_tokens; stats.cached += out.usage.prompt_tokens_details.cached_tokens;
      out.lane = `${lane.region}/${lane.id.split('.')[0]}`;
      return out;
    } catch (e) {
      if (ac.signal.aborted || e?.name === 'AbortError') throw wrapErr(Object.assign(new Error(`${m.model} timed out after ${Math.round(left / 1000)}s`), { name: 'TimeoutError' }), lane);
      lastErr = e;
      if (throttled(e)) {
        stats.throttled++;
        lane.coolUntil = Date.now() + 30_000;
        continue; // next lane right away
      }
      const st = statusOf(e);
      // A lane that can't serve the model (region not enabled, account still being verified there): drop it for 10 min.
      if (st === 403 || st === 404 || /not available|being verified|model identifier is invalid|on-demand throughput/i.test(e?.message || '')) {
        lane.coolUntil = Date.now() + 600_000;
        lane.lastError = String(e?.message || e).slice(0, 160);
        continue;
      }
      if (!st || st >= 500) { lane.coolUntil = Date.now() + 5_000; if (attempt < 2) continue; }
      throw wrapErr(e, lane);
    } finally { clearTimeout(timer); }
  }
  throw wrapErr(lastErr || new Error(`${m.model}: no lane answered`));
}

// Remove image parts for text-only models.
export function stripImages(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const text = msg.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    const n = msg.content.filter((p) => p.type === 'image_url' || p.type === 'image').length;
    return { ...msg, content: n ? `${text}\n[${n} image(s) attached that this model cannot view]` : text };
  });
}

// A model that timed out once is slow right now: go straight to the next one instead of waiting on it again.
export const isTimeout = (e) => /time(?:d)?[ -]?out|ETIMEDOUT|aborted/i.test(`${e?.name || ''} ${e?.message || ''} ${e?.code || ''}`);
const fits = (m, body) => !m.contextTokens || estimateTokens(body) <= m.contextTokens * 0.92;
const tooBig = (e) => /prompt is too long|too many tokens|context (?:length|window)|maximum context|input is too long/i.test(e?.message || '');

// Try the tier's chain in order: main -> bulk -> fallback, or bulk -> main -> fallback. Lanes handle rate limits
// inside chatOnce; a model that errors or times out hands over to the next one. A prompt too big for a model's
// window skips it. Returns { message, usage, model, usedFallback, tier, ms }.
export async function chat(body, { tier = 'main', timeoutMs, maxWaitMs, convId } = {}) {
  const chain = (tier === 'bulk' ? [MODELS.bulk, MODELS.main, MODELS.fallback] : [MODELS.main, MODELS.bulk, MODELS.fallback])
    .filter((m, i, a) => m?.model && a.findIndex((x) => x?.model === m.model) === i);
  let lastErr = null;
  for (const [i, m] of chain.entries()) {
    if (!fits(m, body)) { lastErr = new Error(`prompt too big for ${m.model}`); continue; }
    const t0 = Date.now();
    // The first model gets the caller's deadline (short for banter); backups get their own normal timeout.
    try {
      const r = await chatOnce(m, body, { convId, timeoutMs: i === 0 ? timeoutMs : undefined, maxWaitMs: i === 0 ? maxWaitMs : Math.min(maxWaitMs ?? 8000, 8000) });
      return { ...r, usedFallback: i > 0, tier, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
      const st = e?.status;
      // A request Claude rejects as malformed fails the same way on every model: stop, except for size or rate.
      if (st === 400 && !tooBig(e) && !/thinking|signature|effort|output_config|beta/i.test(e.message || '')) throw e;
      if (chain[i + 1]) console.warn(`[llm] ${m.model} failed (${String(e.message).slice(0, 200)}); trying ${chain[i + 1].model}`);
    }
  }
  throw lastErr || new Error('no model configured');
}

// Plain completion with no tools (summaries, digests, presence). Runs on the bulk tier.
export async function complete({ system, user, maxTokens, tier = 'bulk' }) {
  const r = await chat({
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
  }, { tier });
  return { text: (r.message.content || '').trim(), usage: r.usage, model: r.model };
}

// What the bot runs on, for "what model are you" (prompt.js) and the logs.
export function modelSummary() {
  const label = (m) => m?.label || m?.model;
  return {
    main: label(MODELS.main), bulk: label(MODELS.bulk), fallback: label(MODELS.fallback),
    lanes: laneStatus(),
  };
}

// A native Anthropic request (the browser driver builds these itself: computer-use tool, image tool results),
// on main and then bulk if main can't take it. Returns chatOnce's result; r.raw is Claude's response.
export async function callRaw(req, { timeoutMs, maxWaitMs, tier = 'main' } = {}) {
  let chain = (tier === 'bulk' ? [MODELS.bulk, MODELS.main] : [MODELS.main, MODELS.bulk]).filter(isClaude);
  if (!chain.length && isClaude(cfg.browserLlm)) chain = [cfg.browserLlm];
  let lastErr = null;
  for (const [i, m] of chain.entries()) {
    const t0 = Date.now();
    try {
      const r = await chatOnce(m, req, { timeoutMs, maxWaitMs: i === 0 ? maxWaitMs : Math.min(maxWaitMs ?? 8000, 8000) });
      return { ...r, usedFallback: i > 0, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
      if (e?.status === 400 && !tooBig(e)) throw e;
      if (chain[i + 1]) console.warn(`[llm] ${m.model} failed (${String(e.message).slice(0, 200)}); trying ${chain[i + 1].model}`);
    }
  }
  throw lastErr;
}
