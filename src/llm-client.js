import OpenAI from 'openai';
import { cfg } from './config.js';

// Thin wrapper over OpenAI-compatible Bedrock mantle endpoints, in layers:
//   main     Grok 4.6 (us-west-2, 500K context): images, and the first backup for bulk.
//   bulk     Grok 4.3 (us-east-2, 1M context): writes the answers and runs the commands (router.js has the eval
//            numbers behind that), the memory layer that reads the whole server history, the fact-check,
//            briefings, profiles, learning, summaries. Each is the other's backup.
//   fallback Kimi K2 Thinking (text only, no reasoning_effort): last resort.
// Grok works only under /openai/v1 and reasons before every answer, so max_tokens must stay large (>= 4000).
// Caching: Bedrock only reuses a cached prompt prefix when requests carry xAI's x-grok-conv-id header (measured
// Dec 10: a 148K-token prompt went from 7.7 s and 0 cached tokens to 3.4 s with 147,968 cached). Callers pass a
// stable convId per prompt prefix (a place, a corpus) so repeat questions and later tool rounds hit the cache.

const clients = new Map();
function clientFor(m) {
  const key = `${m.baseURL}|${m.apiKey}`;
  if (!clients.has(key)) clients.set(key, new OpenAI({ baseURL: m.baseURL, apiKey: m.apiKey, maxRetries: 0 }));
  return clients.get(key);
}

export const MODELS = { primary: cfg.llm, main: cfg.llm, bulk: cfg.bulk, fallback: cfg.fallback };

// Rough token count of a request (Grok's tokenizer gives ~3.1 chars per token on this server's chat).
export function estimateTokens(body) {
  let n = 0;
  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') n += msg.content.length;
    else if (Array.isArray(msg.content)) for (const p of msg.content) n += p.type === 'text' ? p.text.length : 4000;
    if (msg.tool_calls) n += JSON.stringify(msg.tool_calls).length;
  }
  if (body.tools) n += JSON.stringify(body.tools).length;
  return Math.ceil(n / 3.1);
}

const stats = { calls: 0, cached: 0, input: 0 };
export const cacheStats = () => ({ ...stats });

// Dollar cost of one call from its usage block (cached input is billed at the cache-read price).
export function costOf(model, usage = {}) {
  const p = cfg.prices?.[model];
  if (!p) return 0;
  const inTok = usage.prompt_tokens || 0;
  const cached = Math.min(inTok, usage.prompt_tokens_details?.cached_tokens || 0);
  const out = usage.completion_tokens || 0;
  return ((inTok - cached) * p[0] + cached * p[1] + out * p[2]) / 1e6;
}
// One line of per-layer accounting: { layer, model, in, cached, out, ms, cost }.
export function layerUse(layer, r, ms) {
  const u = r?.usage || {};
  return { layer, model: r?.model || null, in: u.prompt_tokens || 0, cached: u.prompt_tokens_details?.cached_tokens || 0, out: u.completion_tokens || 0, ms: ms ?? null, cost: Number(costOf(r?.model, u).toFixed(5)) };
}

// One chat-completions call on one model. Throws on error or timeout.
export async function chatOnce(m, body, { convId, timeoutMs } = {}) {
  const res = await clientFor(m).chat.completions.create(
    { model: m.model, max_tokens: m.maxTokens, ...body },
    { timeout: timeoutMs || m.timeoutMs, ...(convId ? { headers: { 'x-grok-conv-id': String(convId).slice(0, 120) } } : {}) },
  );
  const choice = res.choices?.[0];
  if (!choice) throw new Error('empty response');
  const usage = res.usage || {};
  stats.calls++; stats.input += usage.prompt_tokens || 0; stats.cached += usage.prompt_tokens_details?.cached_tokens || 0;
  return { message: choice.message, finish: choice.finish_reason, usage, model: m.model };
}

// Remove image parts for text-only models.
export function stripImages(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const text = msg.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    const n = msg.content.filter((p) => p.type === 'image_url').length;
    return { ...msg, content: n ? `${text}\n[${n} image(s) attached that this model cannot view]` : text };
  });
}

const transient = (e) => !e?.status || e.status >= 500 || e.status === 429;
// A model that timed out once is slow right now: go straight to the next one instead of waiting on it again.
export const isTimeout = (e) => /time(?:d)?[ -]?out|ETIMEDOUT|aborted/i.test(`${e?.name || ''} ${e?.message || ''} ${e?.code || ''}`);
const fits = (m, body) => !m.contextTokens || estimateTokens(body) <= m.contextTokens * 0.92;
function bodyFor(m, body) {
  let b = body;
  if (m === MODELS.fallback) { const { reasoning_effort: _drop, ...rest } = b; b = rest; } // Kimi has no reasoning_effort
  if (!m.vision) b = { ...b, messages: stripImages(b.messages) };
  return b;
}

// Try the tier's chain in order: main -> bulk -> fallback, or bulk -> main -> fallback. One quick retry on the
// first model for transient errors, but not after a timeout (a slow model goes straight to the next one). A
// prompt too big for a model's window skips it (main's 500K, bulk's 1M, the fallback's 256K).
// Returns { message, usage, model, usedFallback, tier, ms }.
export async function chat(body, { tier = 'main', convId, timeoutMs } = {}) {
  const chain = (tier === 'bulk' ? [MODELS.bulk, MODELS.main, MODELS.fallback] : [MODELS.main, MODELS.bulk, MODELS.fallback])
    .filter((m, i, a) => m?.baseURL && m.model && a.findIndex((x) => x.baseURL === m.baseURL && x.model === m.model) === i);
  let lastErr = null;
  for (const [i, m] of chain.entries()) {
    if (!fits(m, body)) { lastErr = new Error(`prompt too big for ${m.model}`); continue; }
    const b = bodyFor(m, body);
    const t0 = Date.now();
    // The first model gets the caller's deadline (short for banter); backups get their own normal timeout.
    const tmo = i === 0 ? timeoutMs : undefined;
    try {
      try {
        return { ...(await chatOnce(m, b, { convId, timeoutMs: tmo })), usedFallback: i > 0, tier, ms: Date.now() - t0 };
      } catch (e1) {
        if (i > 0 || !transient(e1) || isTimeout(e1)) throw e1;
        console.warn(`[llm] ${m.model} error (${e1.message}); retrying once`);
        await new Promise((res) => setTimeout(res, 1500));
        return { ...(await chatOnce(m, b, { convId, timeoutMs: tmo })), usedFallback: false, tier, ms: Date.now() - t0 };
      }
    } catch (e) {
      lastErr = e;
      if (e?.status && e.status < 500 && e.status !== 429 && e.status !== 404 && e.status !== 403 && !/context|too (?:long|large)|maximum/i.test(e.message || '')) throw e;
      if (chain[i + 1]) console.warn(`[llm] ${m.model} failed (${e.message}); trying ${chain[i + 1].model}`);
    }
  }
  throw lastErr || new Error('no model configured');
}

// Plain completion with no tools (summaries, digests, presence). Runs on the bulk tier.
export async function complete({ system, user, maxTokens, tier = 'bulk', convId }) {
  const r = await chat({
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
  }, { tier, convId });
  return { text: (r.message.content || '').trim(), usage: r.usage, model: r.model };
}
