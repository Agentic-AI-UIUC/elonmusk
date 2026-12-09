import OpenAI from 'openai';
import { cfg } from './config.js';

// Thin wrapper over the OpenAI-compatible Bedrock mantle endpoint.
// Primary: Grok 4.3 at https://bedrock-mantle.us-east-2.api.aws/openai/v1 (only works under /openai/v1).
// Fallback: Kimi K2 Thinking at https://bedrock-mantle.us-east-2.api.aws/v1 (text only).
// Grok reasons before every answer, so max_tokens must stay large (>= 4000) or content comes back null.

const clients = new Map();
function clientFor(m) {
  const key = `${m.baseURL}|${m.apiKey}`;
  if (!clients.has(key)) clients.set(key, new OpenAI({ baseURL: m.baseURL, apiKey: m.apiKey, maxRetries: 0 }));
  return clients.get(key);
}

export const MODELS = { primary: cfg.llm, fallback: cfg.fallback };

// One chat-completions call on one model. Throws on error or timeout.
export async function chatOnce(m, body) {
  const res = await clientFor(m).chat.completions.create(
    { model: m.model, max_tokens: m.maxTokens, ...body },
    { timeout: m.timeoutMs },
  );
  const choice = res.choices?.[0];
  if (!choice) throw new Error('empty response');
  return { message: choice.message, finish: choice.finish_reason, usage: res.usage || {}, model: m.model };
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

// Primary, then fallback on error/timeout. Returns { message, usage, model, usedFallback }.
export async function chat(body) {
  try {
    let r;
    try {
      r = await chatOnce(MODELS.primary, body);
    } catch (e1) {
      // One quick retry on Grok for transient 5xx/429/timeouts before switching models.
      const st = e1?.status;
      if (st && st < 500 && st !== 429) throw e1;
      console.warn(`[llm] primary error (${e1.message}); retrying once`);
      await new Promise((res) => setTimeout(res, 1500));
      r = await chatOnce(MODELS.primary, body);
    }
    return { ...r, usedFallback: false };
  } catch (e) {
    if (!MODELS.fallback.baseURL) throw e;
    console.warn(`[llm] primary failed (${e.message}); using fallback ${MODELS.fallback.model}`);
    const { reasoning_effort: _drop, ...rest } = body; // Kimi does not take reasoning_effort
    const fbBody = MODELS.fallback.vision ? rest : { ...rest, messages: stripImages(rest.messages) };
    const r = await chatOnce(MODELS.fallback, fbBody);
    return { ...r, usedFallback: true };
  }
}

// Plain completion with no tools (summaries, briefings, digests).
export async function complete({ system, user, maxTokens }) {
  const r = await chat({
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
  });
  return { text: (r.message.content || '').trim(), usage: r.usage, model: r.model };
}
