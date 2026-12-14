// Images an ask points at. Until Dec 14 the bot only saw pictures attached to the question itself, so in #general:
// a question sent as a reply to a screenshot got "no three options in the chat", a follow-up further down the same
// reply chain named the people in it "your custom Mii", an empty ping a few seconds after the asker posted a
// screenshot got a description of a picture it never saw, and "what is this hamster holding :emoji:" got a guess.
//
// Where they come from, in order (same channel only, so nothing crosses a privacy tier):
//   question  attached to the question itself
//   reply     the message the question replies to, then further up that reply chain
//   asker     the asker's own image post from just before the ping (post the screenshot, then @ the bot)
//   recent    the latest image in the chat, when the question talks about one ("this image", "the screenshot")
//   emoji     a custom server emoji in the question that the question asks about
import { isBrowserAsk, isNotionAsk } from './router.js';
import { fmtTime, truncate } from './util.js';

export const MAX_IMAGES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const ASKER_WINDOW_MS = 3 * 60_000;   // "post it, then ping": the asker's own image counts this long
const RECENT_WINDOW_MS = 15 * 60_000; // someone else's image, when the question talks about an image
const POINTER_WINDOW_MS = 5 * 60_000; // someone else's image, for a bare "what is this" or an empty ping

// The question talks about a picture.
export const IMAGE_REF = /\b(?:images?|imgs?|pics?|pictures?|photos?|screenshots?|screen ?shots?|ss|screens?|memes?|attachments?|gifs?|jpe?gs?|pngs?|stickers?)\b|\bwhat does (?:it|this|that) say\b|\bwhat(?:'s| is)? (?:in|on) (?:it|this|that|there)\b|\bwhat am i looking at\b|\blook at (?:this|that|it)\b/i;
// A short question that only points ("what is this", "who is that", "explain it").
const POINTER = /\b(?:this|that|these|those|it|he|she|they|him|her|them)\b/i;
// A question about an emoji it contains: "what is this hamster holding <:x:1>", "what does <:x:1> mean".
const EMOJI_ASK = /\b(?:what(?:'s|s)?|who|which|describe|see|look\w*|holding|holds|wearing|doing|mean\w*|explain|show\w*)\b/i;
const EMOJI = /<(a?):(\w{2,32}):(\d{15,25})>/g;
const EMPTY = /^\(They pinged you with no message/;

export const isImageAttachment = (a) => !!a && ((a.contentType || '').startsWith('image/') || (!a.contentType && /\.(?:png|jpe?g|gif|webp)(?:$|\?)/i.test(a.name || a.url || '')));

// Plain objects in, a list of picks out (testable without Discord).
//   trigger: { attachments: [{ url, contentType, size, name }] }
//   chain:   messages the question replies to, nearest first: { id, authorId, authorName, createdTimestamp, attachments }
//   recent:  messages before the question, newest first, same shape
// Returns { picks: [{ url, contentType, name, from, by, at }], about } where about says the ask is about these
// images (the router sends it down the image path). Images from anywhere but the question itself are only picked
// when the ask is about them, so a browser task or an admin ask that happens to reply to a screenshot stays what it is.
export function pickImageSources({ trigger = {}, chain = [], recent = [], askerId = null, botId = null, question = '', now = Date.now(), actionAsk = false, max = MAX_IMAGES } = {}) {
  const picks = [];
  const seen = new Set();
  const add = (a, from, m = null) => {
    if (picks.length >= max || !a?.url || seen.has(a.url) || (a.size && a.size > MAX_BYTES)) return;
    seen.add(a.url);
    picks.push({ url: a.url, contentType: a.contentType || '', name: a.name || '', from, by: m?.authorName || null, at: m?.createdTimestamp || null });
  };
  const imgs = (m) => (m?.attachments || []).filter(isImageAttachment);
  for (const a of imgs(trigger)) add(a, 'question');
  const own = picks.length;

  const q = String(question || '').trim();
  const empty = !q || EMPTY.test(q);
  const action = !empty && (actionAsk || isBrowserAsk(q) || isNotionAsk(q));
  const talksImage = !empty && IMAGE_REF.test(q);
  const pointer = !empty && q.length <= 60 && POINTER.test(q);

  if (action) return { picks, about: picks.length > 0 };
  // The message they replied to: a ping sent as a reply to a picture is about that picture. Further up the chain
  // too when the question points at it, or when everything in between is the asker and the bot going back and
  // forth about it ("well ok but what's going on in it").
  chain.forEach((m, i) => {
    const convo = chain.slice(0, i).every((x) => x.authorId && (x.authorId === askerId || x.authorId === botId));
    if (i === 0 || talksImage || pointer || empty || convo) for (const a of imgs(m)) add(a, i === 0 ? 'reply' : 'chain', m);
  });
  if (picks.length === own) {
    const near = (m, ms) => now - (m.createdTimestamp || 0) <= ms;
    // The asker's own post from just before the ping, a few messages back at most, for an ask that could be about
    // it (an empty ping, "explain", "thoughts?"); a longer question about something else leaves it alone.
    const mine = (empty || talksImage || pointer || q.length <= 40) && recent.slice(0, 6).find((m) => m.authorId && m.authorId === askerId && near(m, ASKER_WINDOW_MS) && imgs(m).length);
    if (mine) for (const a of imgs(mine)) add(a, 'asker', mine);
    else if (talksImage || pointer || empty) {
      const other = talksImage
        ? recent.slice(0, 12).find((m) => near(m, RECENT_WINDOW_MS) && imgs(m).length)
        : recent.slice(0, 4).find((m) => near(m, POINTER_WINDOW_MS) && imgs(m).length);
      if (other) for (const a of imgs(other)) add(a, 'recent', other);
    }
  }
  // Custom emoji the question asks about. Discord serves every custom emoji as a PNG (an animated one's first frame).
  const bare = q.replace(EMOJI, ' ');
  if (!empty && EMOJI_ASK.test(bare)) {
    let n = 0;
    for (const [, , name, id] of q.matchAll(EMOJI)) {
      if (n++ >= 2) break;
      add({ url: `https://cdn.discordapp.com/emojis/${id}.png?size=128`, contentType: 'image/png', name: `:${name}:` }, 'emoji');
    }
  }
  return { picks, about: picks.length > 0 };
}

const WHERE = { question: 'attached to the question', reply: 'from the message they replied to', chain: 'from further up the reply chain', asker: 'their own post just before the question', recent: 'the latest image in the chat', emoji: 'the custom emoji in the question' };

// One line per image for the context (the writer) and the fact-check, which can't see them.
export function describePicks(picks = []) {
  return picks.map((p, i) => `${i + 1}. ${p.from === 'emoji' ? `${WHERE.emoji} ${p.name}` : `${WHERE[p.from] || p.from}${p.by ? ` (${p.by}${p.at ? `, ${fmtTime(p.at)}` : ''})` : ''}${p.name ? `, ${truncate(p.name, 60)}` : ''}`}`).join('\n');
}

// Plain-object view of a discord.js message for pickImageSources.
export function msgView(m) {
  return {
    id: m?.id, authorId: m?.author?.id, authorName: m?.member?.displayName || m?.author?.globalName || m?.author?.username, createdTimestamp: m?.createdTimestamp,
    attachments: [...(m?.attachments?.values?.() ?? [])].map((a) => ({ url: a.url, contentType: a.contentType, size: a.size, name: a.name })),
  };
}

// The reply chain above a message, nearest first (discord.js serves these from its cache after buildContext).
export async function replyChain(message, max = 6) {
  const out = [];
  let cur = message;
  for (let i = 0; i < max && cur?.reference?.messageId; i++) {
    try { cur = await (cur.channel || message.channel).messages.fetch(cur.reference.messageId); } catch { break; }
    out.push(cur);
  }
  return out;
}

// Messages just before the question, newest first: the channel cache (buildContext just read the latest ones),
// or one small fetch when it's empty (dry runs).
export async function recentBefore(message, n = 12) {
  const ch = message?.channel;
  if (!ch?.messages) return [];
  const before = message.createdTimestamp || Date.now();
  const fromCache = () => [...(ch.messages.cache?.values?.() ?? [])].filter((m) => m.id !== message.id && m.createdTimestamp < before).sort((a, b) => b.createdTimestamp - a.createdTimestamp).slice(0, n);
  let list = fromCache();
  if (!list.length) {
    try { await ch.messages.fetch({ limit: n, ...(message.id && message.id !== '0' ? { before: message.id } : {}) }); } catch {}
    list = fromCache();
  }
  return list;
}

// Downloads the picks as data URLs (the models can't open Discord's CDN links). Bad or oversized ones are skipped.
export async function loadImages(picks, { fetchImpl = fetch } = {}) {
  const out = [];
  const kept = [];
  for (const p of picks) {
    try {
      const res = await fetchImpl(p.url);
      if (!res.ok) continue;
      const type = (p.contentType || res.headers?.get?.('content-type') || '').split(';')[0];
      if (!type.startsWith('image/')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > MAX_BYTES) continue;
      out.push(`data:${type};base64,${buf.toString('base64')}`);
      kept.push(p);
    } catch {}
  }
  return { urls: out, picks: kept };
}

// Everything above for one discord.js message: { urls, picks, about, note }.
export async function gatherImages(message, { question = '', askerId = null, botId = null, actionAsk = false, fetchImpl } = {}) {
  if (!message) return { urls: [], picks: [], about: false, note: '' };
  const [chain, recent] = await Promise.all([replyChain(message).catch(() => []), recentBefore(message).catch(() => [])]);
  const { picks, about } = pickImageSources({ trigger: msgView(message), chain: chain.map(msgView), recent: recent.map(msgView), askerId: askerId || message.author?.id, botId: botId || message.client?.user?.id || null, question, now: message.createdTimestamp || Date.now(), actionAsk });
  if (!picks.length) return { urls: [], picks: [], about: false, note: '' };
  const loaded = await loadImages(picks, { fetchImpl });
  const note = loaded.picks.length ? describePicks(loaded.picks) : '';
  return { urls: loaded.urls, picks: loaded.picks, about: about && loaded.picks.length > 0, note };
}
