import { cfg } from './config.js';
import { chatOnce, MODELS } from './llm-client.js';

const actions = ['screenshot', 'zoom', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag', 'left_mouse_down', 'left_mouse_up', 'mouse_move', 'scroll', 'type', 'key', 'hold_key', 'wait', 'cursor_position'];
const xy = { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' }, description: '[x, y] in pixels on the latest screenshot.' };
function computerSchema(t) {
  return { name: 'computer', description: `Use the current ${t.display_width_px}x${t.display_height_px} screenshot. Pixel actions, typing, keys, zoom, drag and scroll.`, parameters: {
    type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: actions }, coordinate: xy, start_coordinate: xy,
      target: { type: 'string', description: 'For clicks, moves and drags: exactly what is at coordinate, in a few words (its text, color, position, row and column in a grid).' },
      start_target: { type: 'string', description: 'For left_click_drag: what is being dragged.' },
      region: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number' }, description: '[x1, y1, x2, y2] for zoom.' },
      scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, scroll_amount: { type: 'number' },
      text: { type: 'string', description: 'Text to type, or key names such as Enter, ctrl+a, ArrowDown.' },
      duration: { type: 'number', description: 'Seconds, for wait or hold_key.' },
    },
  } };
}

function imagePart(b) { return { type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } }; }

// The existing loop speaks Anthropic blocks internally. Translate only the transport so both backends reuse
// the same page actions, observation pruning, evidence check, limits, and recovery behavior.
export function localDriverBody(req) {
  const messages = [{ role: 'system', content: req.system.map((b) => b.text).join('\n') }];
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const content = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const calls = m.content.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
      }));
      if (content || calls.length) messages.push({ role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    const parts = [];
    for (const b of m.content) {
      if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      if (b.type === 'image') parts.push(imagePart(b));
      if (b.type === 'tool_result') {
        const items = Array.isArray(b.content) ? b.content : [{ type: 'text', text: b.content }];
        messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: items.filter((x) => x.type === 'text').map((x) => x.text).join('\n') || '(done)' });
        for (const x of items.filter((x) => x.type === 'image')) parts.push(imagePart(x));
      }
    }
    if (parts.length) messages.push({ role: 'user', content: parts });
  }
  return {
    messages, max_tokens: cfg.browser.maxTokens, reasoning_effort: process.env.BROWSER_DRIVER_EFFORT || 'low', tool_choice: 'auto',
    tools: req.tools.map((t) => ({ type: 'function', function: t.type?.startsWith('computer_') ? computerSchema(t) : { name: t.name, description: t.description, parameters: t.input_schema } })),
  };
}

const visionModel = () => ['safari-preview', 'notte'].includes(cfg.browser.backend) ? MODELS.main : MODELS.fallback;
export function localVisionReady() { const m=visionModel(); return Boolean(m?.baseURL && m?.apiKey && m?.vision); }
export async function localVision(body, opts) {
  if (!localVisionReady()) throw new Error('A vision-capable local browser model endpoint is not configured.');
  // A slow or failing model hands the turn to the next one instead of ending a long run.
  const chain = [visionModel(), cfg.browserBackupModel].filter((m) => m?.model && m.baseURL && m.vision);
  let last;
  for (const [i, m] of chain.entries()) {
    for (let tries = 0; tries < (i === 0 ? 2 : 1); tries++) {
      try { return { ...await chatOnce(m, body, i === 0 ? opts : { ...opts, timeoutMs: Math.max(opts?.timeoutMs || 0, m.timeoutMs) }), usedFallback: i > 0 }; }
      catch (e) {
        last = e;
        console.warn(`[browser] ${m.model} failed: ${String(e.message).slice(0, 160)}`);
        if (e.status === 400) break;
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
  }
  throw last;
}

// Where something is on the screenshot, on a 0-1000 grid. Measured Dec 24, 2026 on 13 known elements: this kind of
// model hit 12, about 6 px off; the driver's own coordinates hit 6, about 67 px off.
export const aimReady = () => Boolean(cfg.browserBackupModel?.baseURL && /qwen3-vl|gemma/i.test(cfg.browserBackupModel.model));
export function parsePoint(text) {
  const nums = (String(text || '').match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
  return nums.length >= 2 && nums.slice(0, 2).every((n) => n >= 0 && n <= 1000) ? nums.slice(0, 2) : null;
}
export async function aim(jpegBase64, what, hint) {
  const near = Array.isArray(hint) && hint.every(Number.isFinite) ? ` It is roughly near x=${hint[0]}, y=${hint[1]}, which may be off.` : '';
  const r = await chatOnce(cfg.browserBackupModel, { max_tokens: 100, temperature: 0, messages: [{ role: 'user', content: [
    { type: 'text', text: `Point to the center of this in the screenshot: "${what}".${near} Reply with only JSON: {"x": number, "y": number}, each on a 0-1000 scale of the image width and height.` },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } }] }] }, { timeoutMs: 9000 });
  return parsePoint(r.message?.content);
}

// Qwen's vision models point on a 0-1000 grid whatever the image size; the page needs screenshot pixels.
export function pointsToPixels(model, input, tool) {
  if (!/qwen3-vl/i.test(model || '') || !tool) return input;
  const at = (v, i) => Math.round(Number(v) * (i % 2 ? tool.display_height_px : tool.display_width_px) / 1000);
  const out = { ...input };
  for (const k of ['coordinate', 'start_coordinate', 'region']) if (Array.isArray(out[k])) out[k] = out[k].map(at);
  return out;
}

export async function localDriverCall(req, opts) {
  const r = await localVision(localDriverBody(req), opts);
  const content = [];
  if (r.message?.content) content.push({ type: 'text', text: r.message.content });
  for (const t of r.message?.tool_calls || []) {
    if (t.type !== 'function' || !t.id || !t.function?.name) continue;
    let input;
    try { input=JSON.parse(t.function.arguments || '{}'); } catch { input={}; }
    content.push({ type: 'tool_use', id: t.id, name: t.function.name, input: t.function.name === 'computer' ? pointsToPixels(r.model, input && typeof input === 'object' ? input : {}, req.tools.find((x) => x.type?.startsWith('computer_'))) : input && typeof input === 'object' ? input : {} });
  }
  return { ...r, raw: { content, stop_reason: r.finish === 'length' ? 'max_tokens' : r.finish } };
}
