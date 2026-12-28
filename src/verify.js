import { cfg } from './config.js';
import { chatOnce, MODELS } from './llm-client.js';
import { truncate } from './util.js';

// Fact-check layer. Before a substantive reply goes out, the bulk model reads the draft next to everything this
// answer actually has: tool results, live server state (roles, colors, holders, the channel map for this
// audience), the memory layer's evidence, and the recent chat. It flags claims the evidence contradicts or that
// look invented; the agent gets one pass to fix them. Built from Dec 9's misses: a role color repeated from the
// bot's own earlier promise, a permission change claimed with no tool call, a channel that no longer existed, a
// head count nobody said.

const CHECK = `You fact-check a Discord bot's draft reply before it is posted. The bot plays Elon Musk for the Agentic AI @ UIUC club; the voice, jokes and opinions are fine and never your concern.

Check every factual claim in the draft about this server and club: people and who did what, roles (names, colors, holders, permissions), channels and who can see them, club decisions, dates, times, numbers, links, events, and any action the bot says it took or is taking. Compare each with the EVIDENCE.

Flag a claim only if:
- the evidence directly contradicts it (name the evidence and what it says instead), or
- it says an action happened (created, granted, set, added, assigned, posted, scheduled) and no tool result in this answer shows it, or
- it gives a specific number, date, link or quote that appears nowhere in the evidence and looks made up, or
- the evidence holds something that clearly changes the answer and the draft ignores it (for example a newer decision), or
- it names or quotes a channel, thread or conversation that the audience of this place can't read (the EVIDENCE only holds what they can read), or
- it calls itself "just a bot", "the club bot" or an assistant, or says what it runs on, who built it or how it works in a way the HOW YOU WORK block contradicts. That block is the truth about the bot itself (the models, the host and the browser it names); it beats the archive and the bot's own earlier replies, which name older models and hosts. Saying it runs on the models in that block, or that it is Elon running on one, is fine.
The BROWSER RUNS block and any browser_task result are what the bot's own browser did, run by run. A draft that says it played, did, submitted or scored something those reports say didn't happen, counts more runs than they show, or passes off an earlier run's result as new is contradicted by them. The browser is one computer that stays on with one saved profile (cookies, site storage), so a draft saying a fresh session, VM or run resets what a site remembers or gets around a once-a-day limit is contradicted too.
The BOT SETTINGS block is the bot's live config (its question limits). It beats anything said about them in chat or the archive, including the bot's own earlier replies, which may quote old values.
Discord rule to apply: kick, ban, timeout, manage roles, manage server and administrator are server-wide powers that only a role's own permissions grant. A channel or category override can't give them, so "role X can kick or ban" is contradicted when the live state lists no such role-level power for X (and no Administrator).
The evidence is incomplete: long lists get cut, the writer may have read messages you can't see, and the live state shows only part of each role's permissions and of the channel list. "Not listed" or "nothing mentions it" is not a contradiction, so never flag a name, role, permission, channel or decision only for missing support. When unsure, don't flag. Don't flag general knowledge, web facts from tool results, opinions or wording.

Reply with JSON only, no prose: {"verdict":"ok"} or {"verdict":"fix","issues":["<the claim> -> <what the evidence says, or 'nothing supports this'>", ...]} with at most 5 issues, most serious first.`;

// The checker sees less than the writer (lists get cut; the writer's search results and memory windows aren't all
// in its evidence), and on the Dec 10 eval every "nothing supports X" flag on a fact was wrong: a real voice channel,
// a real builder, a real request in the thread got rewritten out. So a flag stands only if it reports a contradiction, an
// action no tool shows, a channel the audience can't read, or a bot/AI self-claim.
// "Appears nowhere in the evidence" is the CHECK prompt's own wording, so the checker uses it for missing support too.
const MISSING = /\bnowhere\b|\b(?:does ?n[o']t|do ?n[o']t|never) appear\b|\babsent from\b|\bnothing\b[^.;]{0,60}?\b(?:supports?|shows?|mentions?|backs?|confirms?|lists?|indicates?|says?)\b|\bno\b[^.;]{0,40}?\b(?:evidence|mention\w*|support\w*|record|source|sign|trace|listed|shown|present)\b|\bnot (?:supported|mentioned|listed|shown|present|in the evidence|found|backed)\b|\bunsupported\b|\bisn'?t (?:listed|mentioned|supported|shown)\b|\b(?:does ?n[o']t|do ?n[o']t) (?:mention|show|list|support|include)\b|\b(?:lists?|shows?|has|have|contains?) only\b|\bonly (?:lists?|shows?)\b/i;
// Claims about the bot itself: an action it says it took, what it is, or a channel the audience can't open.
const SELF = /\b(?:i|i'?ve|i'?ll|i'?m|me|my|done|reminders?|scheduled|created|granted|assigned|cancell?ed|saved|deleted|removed|bot|an ai|assistant|model|claude|gpt)\b/i;
// The bot's own change, said without an "I": "Notion updated.", "Card moved to Done", "Status set to Done".
const SELF_ACTION = /^\W*(?:(?:the\s+)?(?:notion|dashboard|card|task|ticket|status|row|it)\b[^.;]{0,40}?\b(?:updated|moved|marked|changed|edited|synced|set|flipped)\b|(?:updated|moved|marked|changed|edited|set|flipped)\s+(?:the\s+|it\s+)?(?:notion|dashboard|card|task|status|row|uiuc-\d+)\b)/i;
export function holdsUp(issue) {
  const [claim, ...rest] = String(issue).split('->');
  const why = rest.join('->');
  if (!why.trim() || /\bcontradict/i.test(why) || !MISSING.test(why)) return true;
  // A picture described when the writer saw none is invented, not the checker seeing too little.
  if (NO_IMAGE.test(why)) return true;
  // "Notion updated. -> nothing supports this (no tool result shows any update)" was dropped as missing support on
  // Dec 11 and went out as a false claim. An action with no tool behind it is never the checker seeing too little.
  if (/\bno (?:tool|action)\b/i.test(why) || SELF_ACTION.test(claim.trim())) return true;
  // Made-up links and quotes still count: those are never "the writer saw something the checker didn't".
  return SELF.test(claim) || /https?:\/\/|["“”]/.test(claim) || /\b(?:can'?t read|cannot read|audience|private)\b/i.test(why);
}

// A draft that says what a picture shows ("the screenshot shows...", "the new screenshot is another capture of...").
export const IMAGE_SHOWS = /\b(?:screenshots?|screen ?shots?|images?|pics?|pictures?|photos?|memes?|emojis?|stickers?)\b[^.!?\n]{0,80}?\b(?:shows?|showing|says?|reads?|holding|holds|display\w*|depict\w*|captur\w*|features?|contains?)\b/i;
const NO_IMAGE = /\bno (?:image|picture|screenshot|photo|emoji)s?\b[^.;]{0,40}?\b(?:attached|seen|shared|sent|given|loaded|visible)\b|\bsaw no (?:image|picture|screenshot)/i;

// Worth checking: anything with server facts in it. Short banter and pure code answers pass straight through.
const FACTY = /\d|#[\w-]+|@\w|\b(?:roles?|colou?rs?|perms?|permissions?|channels?|threads?|president|vps?|fdes?|mts|board|exec|deadlines?|applications?|events?|announce\w*|decid\w*|built|won|winners?)\b/i;
export const BROWSER_TALK = /\b(?:browser|vms?|sessions?|replays?|runs?|dives?|play|played|playing|games?|scored?|screenshots?|tried|attempts?|rounds?)\b/i;
const ACTED = /\b(?:done|created|granted|added|set|assigned|removed|deleted|updated|applied|scheduled|posted|moved|marked|changed|edited|commented)\b/i;
// Who holds which title: "Ada is FDE I" went out in #general on the Dec 10 eval, unchecked (public answers skip
// the check to stay fast) and wrong (he holds FDE II). Live roles settle it, so a public answer from the history
// that puts a title on a person gets the check too.
export const ROLE_CLAIM = /(?:<@!?\d+>|@[\w.-]{2,}|\b[A-Z][\w'’-]+)\s+(?:is|was|are|were|holds?|has|got|became|stays?|remains?)\s+(?:(?:the|an?|now|still|our|club|currently|also)\s+){0,2}(?:fde\s*(?:iii|ii|i|[123])\b|president|vice president|vps?\b|co-?founder|founder|mts\b|exec\b|on (?:the )?(?:board|exec|mts)|treasurer|secretary)/i;
// claimsOnly: the router sent this ask down a path without the fact-check (banter, code, web), so only replies that
// say something was done get checked. peopleClaims: a history answer, where a title put on a person is checked too.
// imageBlind: the writer saw no picture for this answer, so a description of one is checked (Dec 14: an empty ping
// got "the new screenshot shows ..." for a screenshot the bot never loaded).
export function shouldVerify(out, { trace = [], operator = false, history = false, question = '', claimsOnly = false, peopleClaims = false, browserRecent = false, imageBlind = false } = {}) {
  if (!cfg.verify.enabled) return false;
  const t = String(out || '').trim();
  if (!t) return false;
  // A browser run is a real-world result: the report gets checked against what the run returned, on every route.
  if (trace.some((x) => x.kind === 'admin' || x.kind === 'browser') || (ACTED.test(t) && (!claimsOnly || trace.some((x) => x.kind !== 'read')))) return true;
  // Talk about runs when this place had one in the last day: checked against the BROWSER RUNS record (Dec 12's banter
  // turned one replayed result into "two dives today" across six unchecked replies).
  if (browserRecent && BROWSER_TALK.test(t)) return true;
  if (imageBlind && IMAGE_SHOWS.test(t)) return true;
  if (claimsOnly) return peopleClaims && ROLE_CLAIM.test(t);
  if (/^```/.test(t) && !operator) return false;
  if (t.length >= 50 && (trace.length || operator || history)) return true;
  return FACTY.test(t);
}

function parse(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (j.verdict === 'ok') return { ok: true, issues: [] };
    const all = (Array.isArray(j.issues) ? j.issues : []).map((x) => String(x).trim()).filter(Boolean);
    const issues = all.filter(holdsUp).slice(0, 5);
    if (all.length > issues.length) console.log(`[verify] dropped ${all.length - issues.length} missing-support flag(s): ${all.filter((i) => !holdsUp(i)).map((i) => truncate(i, 120)).join(' | ')}`);
    return issues.length ? { ok: false, issues } : { ok: true, issues: [], dropped: all.length };
  } catch { return null; }
}

// Dry runs (scripts/ask.js, the eval) simulate admin tools, so live state never shows the change. Without this the
// check flagged "Deleted #x" after "[dry run] Deleted #x" and the reply became "dry run only, still listed".
export const dryRunNote = (trace = []) => trace.some((t) => /^\[dry run\]/.test(String(t.full || t.result || '')))
  ? 'This answer is a dry run: tool results that start with [dry run] are simulated successes. Live state will not show them, and a draft that reports them as done is correct.'
  : '';

// The check's evidence, cut from the writer's own system prompt. Sending the whole prompt (up to ~150K tokens in the
// team channels, most of it the archive) made each check take 6-11 s even from cache, and a cold one ran past the
// 15 s limit and was skipped after holding the reply (3 of 14 internal answers on the Dec 10 eval). The pack keeps
// the small, authoritative blocks whole (club structure, roles, the place, the channel map, events, reminders, admin
// facts) and, from the big ones (archive, briefings, docs, people, regulars), only the lines that share a name, a
// number, a channel, a ref or a quote with the draft or the question. Everything in it comes from the prompt the
// writer was given for this audience, so the pack can't hold anything the audience may not read.
const WHOLE = /^(?:HOW YOU WORK|CLUB STRUCTURE|CLIENT BRIEF|SERVER ROLES|PLACE|CHANNEL MAP|SCHEDULED REMINDERS|CLUB EVENTS|BROWSER RUNS)/;
const MATCHED = { ARCHIVE: [80, 24000], 'MTS BRIEFING': [25, 6000], 'SERVER BRIEFING': [20, 5000], DOCS: [20, 6000], PEOPLE: [20, 6000], 'SERVER REGULARS': [16, 5000], 'CLUB (': [15, 4000], 'MAINTAINER NOTES': [12, 3000] };
export function splitBlocks(system) {
  const out = [];
  for (const m of String(system || '').matchAll(/=== (.+?) ===\n([\s\S]*?)\n=== END [^=\n]* ===/g)) out.push({ title: m[1], body: m[2] });
  return out;
}
const STOP = new Set('the and for but not you your yes now new this that with from they them their there here what when where which who why how will would could should can did does done also just only very more most some any all each every one two out off our its it’s it\'s his her him she has have had was were are been being into onto over under about after before then than once still yet soon today tonight tomorrow yesterday week weeks month months year years day days time times thing things people team club server channel channels thread threads role roles message messages post posts link source sources announcement elon musk grok mon tue wed thu fri sat sun monday tuesday wednesday thursday friday saturday sunday'.split(' '));
// Words in the draft and the question worth matching against the knowledge: @handles, #channels, archive refs,
// capitalized names, numbers and dates, and quoted phrases.
export function draftTerms(...texts) {
  const t = texts.map((x) => String(x || '')).join('\n');
  const terms = new Set();
  for (const m of t.matchAll(/@[\w.-]{2,}|#[\w-]{2,}|\bm\d{1,5}\b/g)) terms.add(m[0].toLowerCase());
  for (const m of t.matchAll(/(?<![\w@#])[A-Z][\w'’.-]{2,}/g)) { const w = m[0].toLowerCase().replace(/[.'’-]+$/, ''); if (w.length > 2 && !STOP.has(w)) terms.add(w); }
  for (const m of t.matchAll(/\b\d+(?:[:.,/]\d+)*(?:\s?(?:am|pm|%|k))?\b/gi)) if (m[0].length >= 2) terms.add(m[0].toLowerCase());
  for (const m of t.matchAll(/["“]([^"”\n]{6,80})["”]/g)) terms.add(m[1].toLowerCase());
  for (const m of t.matchAll(/\b[a-z][a-z0-9-]{5,}\b/g)) if (!STOP.has(m[0])) terms.add(m[0]);
  return [...terms];
}
// The lines of a block that share the most (rarest-first) terms with the draft, in their original order. Archive
// lines keep the conversation they came from ("## #team-chat (12 msgs)").
export function matchLines(body, terms, maxLines, maxChars) {
  const lines = String(body || '').split('\n');
  const low = lines.map((l) => l.toLowerCase());
  const df = new Map(terms.map((tm) => [tm, low.reduce((n, l) => n + (l.includes(tm) ? 1 : 0), 0)]));
  const useful = terms.filter((tm) => df.get(tm) > 0 && df.get(tm) <= Math.max(3, lines.length * 0.2));
  let header = '';
  const scored = [];
  lines.forEach((l, i) => {
    if (/^## /.test(l)) { header = l.replace(/^## /, '').replace(/\s*\(\d+ msgs\)$/, ''); return; }
    if (l.trim().length < 12) return;
    let sc = 0;
    for (const tm of useful) if (low[i].includes(tm)) sc += /^m\d+$/.test(tm) && low[i].startsWith(`${tm} `) ? 10 : 1 / Math.log2(1 + df.get(tm));
    if (sc > 0) scored.push({ i, sc, text: header ? `[${header}] ${l}` : l });
  });
  const top = scored.sort((a, b) => b.sc - a.sc).slice(0, maxLines).sort((a, b) => a.i - b.i);
  const out = [];
  let size = 0;
  for (const x of top) { const line = truncate(x.text, 700); if (size + line.length > maxChars) break; out.push(line); size += line.length + 1; }
  return out.join('\n');
}
export function evidencePack(system, draft, question) {
  const blocks = splitBlocks(system);
  const terms = draftTerms(draft, question);
  const whole = [];
  const matched = [];
  for (const b of blocks) {
    if (WHOLE.test(b.title)) { whole.push(`=== ${b.title} ===\n${truncate(b.body, 12000)}`); continue; }
    const key = Object.keys(MATCHED).find((k) => b.title.startsWith(k));
    if (!key) continue;
    const [n, max] = MATCHED[key];
    const lines = matchLines(b.body, terms, n, max);
    if (lines) matched.push(`=== ${b.title.replace(/\s*\(.*$/, '')}: the lines that mention what the draft mentions ===\n${lines}`);
  }
  const adminFacts = String(system || '').match(/Facts set by the admins[^\n]*\n(?:- [^\n]*\n?)+/)?.[0];
  if (adminFacts) whole.push(truncate(adminFacts.trim(), 4000));
  // The bot's own question limits, from its config, so an old value quoted in chat can't win over the live one.
  const settings = String(system || '').match(/^- Your question limits[^\n]*/m)?.[0];
  if (settings) whole.push(`=== BOT SETTINGS (live config) ===\n${settings}`);
  return { stable: whole.join('\n\n'), matched: matched.join('\n\n') };
}

// The IMAGES part of the evidence. images: { seen, note }, the pictures the writer looked at (the check can't see them).
export function imagesPart(images, draft = '') {
  if (!images) return '';
  if (images.seen > 0) return `Images: the writer saw ${images.seen} picture(s) that you can't see:\n${images.note || '(sources not recorded)'}\nThe question is about them. What the draft says they show (text, names, people, objects, UI) is the writer's own reading: never flag it for missing support or as off-topic.`;
  if (IMAGE_SHOWS.test(String(draft))) return 'Images: the writer saw no picture for this answer. A draft that says what a picture, screenshot or emoji shows (its text, names, people, objects) is invented: flag it as "<the claim> -> no image was attached to this answer".';
  return '';
}

// Returns { ok, issues, ms } or null when the check couldn't run (it never blocks a reply).
// system: the writer's own system prompt; the check reads the pack cut from it (see evidencePack), under its own
// conversation id so the place's stable blocks stay cached between checks. images: as in imagesPart.
export async function verifyDraft({ question, draft, askerName, placeLabel, trace = [], live = '', evidence = '', recent = '', lessons = '', audience = '', system = '', convId, images = null }) {
  const tools = trace.map((t) => `- ${t.name}(${truncate(JSON.stringify(t.args || {}), 300)}) returned: ${truncate(t.full || t.result || '', 2500)}`).join('\n');
  const parts = [
    `QUESTION from ${askerName || 'someone'} in ${placeLabel || 'a channel'}${audience ? ` (readable by ${audience})` : ''}: ${question}`,
    `DRAFT REPLY:\n${draft}`,
    'EVIDENCE',
    `Tool calls made while writing this answer:\n${tools || '(none)'}`,
    dryRunNote(trace),
    imagesPart(images, draft),
    live ? `Live server state, read from Discord just now (partial):\n${truncate(live, 30000)}` : '',
    evidence ? `Memory layer (it read the full message history this audience can see):\n${truncate(evidence, 9000)}` : '',
    recent ? `Recent chat in this channel (oldest first; messages from "Elon Musk" are the bot's own earlier replies and are NOT evidence):\n${truncate(recent, 9000)}` : '',
    lessons ? `Mistakes this bot made before and was corrected on (flag a repeat):\n${truncate(lessons, 3000)}` : '',
  ].filter(Boolean);
  const t0 = Date.now();
  try {
    // Stable blocks first (cached per place), then the lines picked for this draft, then the draft and its evidence.
    const pack = system ? evidencePack(system, draft, question) : { stable: '', matched: '' };
    const known = [pack.stable && `What the bot knew (its knowledge blocks; they count as EVIDENCE):\n${pack.stable}`, pack.matched].filter(Boolean).join('\n\n');
    const messages = [{ role: 'system', content: CHECK }, { role: 'user', content: [known, ...parts].filter(Boolean).join('\n\n') }];
    // One call on the 1M-context model, no backup chain: a check that can't run in time is skipped, never waited on.
    const r = await chatOnce(MODELS.bulk, { messages, reasoning_effort: cfg.verify.effort, max_tokens: 6000 },
      { convId: convId ? `verify-${convId}` : undefined, timeoutMs: cfg.verify.timeoutMs });
    const v = parse(r.message.content);
    const ms = Date.now() - t0;
    if (!v) { console.warn(`[verify] unparsable verdict after ${ms} ms`); return { ok: true, issues: [], ms, usage: r.usage, model: r.model, unparsed: true }; }
    console.log(`[verify] ${v.ok ? 'ok' : `fix (${v.issues.length})`} in ${ms} ms${v.ok ? '' : `: ${v.issues.map((i) => truncate(i, 140)).join(' | ')}`}`);
    return { ...v, ms, usage: r.usage, model: r.model };
  } catch (e) {
    console.warn(`[verify] skipped after ${Date.now() - t0} ms: ${e.message}`);
    return null;
  }
}
