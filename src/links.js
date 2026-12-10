import { q } from './db.js';

// Link check: the last word on every URL in a reply. Models copy long ids badly: on the Dec 10 eval a Drive link
// lost one letter and the top pick of a "top 3 with links" answer went nowhere. Every URL in a reply should come
// from this answer's evidence (the prompt, the chat, search results, pages it opened). So:
//   - a URL found in the evidence stays as it is;
//   - a near miss of an evidence URL (a dropped or swapped character or two) becomes the real one;
//   - a Discord jump link to a message that doesn't exist is dropped (its label stays), and one whose message
//     exists under another channel gets the right channel;
//   - any other unknown URL stays (a homepage the model knows, a redirect) and is reported, so the logs show it.
// Code blocks and inline code are never touched.

const URL_RE = /https?:\/\/[^\s<>"'`|[\]]+/g;
const JUMP = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+|@me)\/(\d+)(?:\/(\d+))?$/;

// Trailing punctuation and markdown that a URL in prose picks up ("see https://x.com/a." or "**https://x**"), and a
// closing parenthesis that isn't part of it ("(https://x.com/a)"); Wikipedia's "/wiki/SpaceX_(company)" keeps its own.
export function trimUrl(u) {
  let s = String(u);
  for (;;) {
    const t = s.replace(/[.,;:!?*_~]+$/, '');
    const open = (t.match(/\(/g) || []).length;
    const close = (t.match(/\)/g) || []).length;
    const next = t.endsWith(')') && close > open ? t.slice(0, -1) : t;
    if (next === s) return s;
    s = next;
  }
}
const norm = (u) => trimUrl(u).replace(/\/+$/, '');

// Levenshtein distance, giving up (returning max + 1) once it can't stay within max.
export function editDistance(a, b, max = 8) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// All URLs in a block of evidence, normalized, grouped by host.
export function evidenceUrls(evidence) {
  const all = new Set();
  const byHost = new Map();
  for (const m of String(evidence || '').matchAll(URL_RE)) {
    const u = norm(m[0]);
    if (all.has(u)) continue;
    all.add(u);
    let host = '';
    try { host = new URL(u).host.replace(/^www\./, ''); } catch { continue; }
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(u);
  }
  return { all, byHost };
}

// How far off a copy may be and still count as the same link: 2 edits, or 1 per 25 characters for long ids.
const allowance = (u) => Math.max(2, Math.floor(u.length / 25));

function nearest(u, candidates) {
  let best = null;
  let bestD = Infinity;
  const max = allowance(u);
  for (const c of candidates) {
    const d = editDistance(u, c, max);
    if (d < bestD) { best = c; bestD = d; }
  }
  return bestD <= max ? best : null;
}

function messageChannel(id) {
  try { return q('SELECT channel_id FROM messages WHERE id = ?').get(id)?.channel_id || null; } catch { return null; }
}

// Returns { text, fixed: [[from, to]], dropped: [url], unknown: [url] }.
// opts.messageChannel(id) -> channel id or null (defaults to the messages table).
export function checkLinks(text, evidence, opts = {}) {
  const fixed = [];
  const dropped = [];
  const unknown = [];
  if (!text || !/https?:\/\//.test(text)) return { text, fixed, dropped, unknown };
  const ev = evidenceUrls(evidence);
  const lookup = opts.messageChannel || messageChannel;
  const verdicts = new Map(); // url -> replacement ('' = drop, same url = keep)

  const judge = (raw) => {
    const u = trimUrl(raw);
    if (verdicts.has(u)) return verdicts.get(u);
    let out = u;
    const n = norm(u);
    const jump = n.match(JUMP);
    if (ev.all.has(n)) out = u;
    else if (jump) {
      const [, guildId, channelId, msgId] = jump;
      if (!msgId) out = u; // a channel link: the tier guard checks who may see it
      else {
        const real = lookup(msgId);
        if (real && real === channelId) out = u;
        else if (real) { out = `https://discord.com/channels/${guildId}/${real}/${msgId}`; fixed.push([u, out]); }
        else {
          const near = nearest(n, ev.byHost.get('discord.com') || []);
          if (near) { out = near; fixed.push([u, near]); } else { out = ''; dropped.push(u); }
        }
      }
    } else {
      let host = '';
      try { host = new URL(n).host.replace(/^www\./, ''); } catch {}
      const near = host ? nearest(n, ev.byHost.get(host) || []) : null;
      if (near) { out = near; fixed.push([u, near]); } else unknown.push(u);
    }
    verdicts.set(u, out);
    return out;
  };

  const parts = String(text).split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  const out = parts.map((seg) => {
    if (seg.startsWith('`')) return seg;
    // Masked links first, so a dropped one keeps its label: [label](<url>) or [label](url).
    let s = seg.replace(/\[([^\]\n]{0,200})\]\(\s*(?:<(https?:\/\/[^>\s]+)>|(https?:\/\/(?:[^()\s]|\([^()\s]*\))+))\s*\)/g, (all, label, a, b) => {
      const url = a || b;
      const to = judge(url);
      if (to === '') return /^(?:link|source|here|this|msg|message|m\d+|\d+)$/i.test(label.trim()) ? '' : label;
      return to === trimUrl(url) ? all : `[${label}](<${to}>)`;
    });
    // Bare URLs, with or without <>. Skip the ones inside masked links handled above.
    s = s.replace(/(\]\(\s*<?)?<?(https?:\/\/[^\s<>"'`|[\]]+)>?/g, (all, masked, url) => {
      if (masked) return all;
      const t = trimUrl(url);
      const tail = url.slice(t.length);
      const to = judge(t);
      if (to === t) return all;
      if (to === '') return all.startsWith('<') ? '' : tail;
      return all.startsWith('<') ? `<${to}>${all.endsWith('>') ? '' : tail}` : `${to}${tail}`;
    });
    return s;
  }).join('');
  const tidy = dropped.length ? out.replace(/(^|\s)\(\s*\)/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/(\S)[ \t]+([.,;:!?])(?=\s|$)/g, '$1$2').replace(/[ \t]+\n/g, '\n') : out;
  return { text: tidy, fixed, dropped, unknown };
}
