import { cfg } from './config.js';
import { chatOnce, MODELS } from './llm-client.js';
import { truncate } from './util.js';

// Fact-check layer. Before a substantive reply goes out, Grok 4.3 reads the draft next to everything this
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
- it claims to be a bot, an AI or an assistant, or names a model other than Grok as what it runs on.
The evidence is incomplete: long lists get cut, the writer may have read messages you can't see, and the live state shows only part of each role's permissions and of the channel list. "Not listed" or "nothing mentions it" is not a contradiction, so never flag a name, role, permission, channel or decision only for missing support. When unsure, don't flag. Don't flag general knowledge, web facts from tool results, opinions or wording.

Reply with JSON only, no prose: {"verdict":"ok"} or {"verdict":"fix","issues":["<the claim> -> <what the evidence says, or 'nothing supports this'>", ...]} with at most 5 issues, most serious first.`;

// The checker sees less than the writer (lists get cut; the writer's search results and memory windows aren't all
// in its evidence), and on the Dec 10 eval every "nothing supports X" flag on a fact was wrong: a real voice channel,
// a real builder, a real request in the thread got rewritten out. So a flag stands only if it reports a contradiction, an
// action no tool shows, a channel the audience can't read, or a bot/AI self-claim.
const MISSING = /\bnothing\b[^.;]{0,60}?\b(?:supports?|shows?|mentions?|backs?|confirms?|lists?|indicates?|says?)\b|\bno\b[^.;]{0,40}?\b(?:evidence|mention\w*|support\w*|record|source|sign|trace|listed|shown|present)\b|\bnot (?:supported|mentioned|listed|shown|present|in the evidence|found|backed)\b|\bunsupported\b|\bisn'?t (?:listed|mentioned|supported|shown)\b|\b(?:does ?n[o']t|do ?n[o']t) (?:mention|show|list|support|include)\b|\b(?:lists?|shows?|has|have|contains?) only\b|\bonly (?:lists?|shows?)\b/i;
// Claims about the bot itself: an action it says it took, what it is, or a channel the audience can't open.
const SELF = /\b(?:i|i'?ve|i'?ll|i'?m|me|my|done|reminders?|scheduled|created|granted|assigned|cancell?ed|saved|deleted|removed|bot|an ai|assistant|model|claude|gpt)\b/i;
export function holdsUp(issue) {
  const [claim, ...rest] = String(issue).split('->');
  const why = rest.join('->');
  if (!why.trim() || /\bcontradict/i.test(why) || !MISSING.test(why)) return true;
  // Made-up links and quotes still count: those are never "the writer saw something the checker didn't".
  return SELF.test(claim) || /https?:\/\/|["“”]/.test(claim) || /\b(?:can'?t read|cannot read|audience|private)\b/i.test(why);
}

// Worth checking: anything with server facts in it. Short banter and pure code answers pass straight through.
const FACTY = /\d|#[\w-]+|@\w|\b(?:roles?|colou?rs?|perms?|permissions?|channels?|threads?|president|vps?|fdes?|mts|board|exec|deadlines?|applications?|events?|announce\w*|decid\w*|built|won|winners?)\b/i;
const ACTED = /\b(?:done|created|granted|added|set|assigned|removed|deleted|updated|applied|scheduled|posted)\b/i;
// claimsOnly: the router sent this ask down a path without the fact-check (banter, code, web), so only replies that
// say something was done get checked.
export function shouldVerify(out, { trace = [], operator = false, history = false, question = '', claimsOnly = false } = {}) {
  if (!cfg.verify.enabled) return false;
  const t = String(out || '').trim();
  if (!t) return false;
  if (trace.some((x) => x.kind === 'admin') || (ACTED.test(t) && (!claimsOnly || trace.some((x) => x.kind !== 'read')))) return true;
  if (claimsOnly) return false;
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

// Returns { ok, issues, ms } or null when the check couldn't run (it never blocks a reply).
// system: the writer's own system prompt (people, roles, club structure, events, docs, the archive). The check
// reads the same knowledge the draft was written from, and sending it as the same prefix under the same
// conversation id lets Bedrock serve it from cache.
export async function verifyDraft({ question, draft, askerName, placeLabel, trace = [], live = '', evidence = '', recent = '', lessons = '', audience = '', system = '', convId }) {
  const tools = trace.map((t) => `- ${t.name}(${truncate(JSON.stringify(t.args || {}), 300)}) returned: ${truncate(t.full || t.result || '', 2500)}`).join('\n');
  const parts = [
    `QUESTION from ${askerName || 'someone'} in ${placeLabel || 'a channel'}${audience ? ` (readable by ${audience})` : ''}: ${question}`,
    `DRAFT REPLY:\n${draft}`,
    'EVIDENCE',
    `Tool calls made while writing this answer:\n${tools || '(none)'}`,
    dryRunNote(trace),
    live ? `Live server state, read from Discord just now (partial):\n${truncate(live, 30000)}` : '',
    evidence ? `Memory layer (it read the full message history this audience can see):\n${truncate(evidence, 9000)}` : '',
    recent ? `Recent chat in this channel (oldest first; messages from "Elon Musk" are the bot's own earlier replies and are NOT evidence):\n${truncate(recent, 9000)}` : '',
    lessons ? `Mistakes this bot made before and was corrected on (flag a repeat):\n${truncate(lessons, 3000)}` : '',
  ].filter(Boolean);
  const t0 = Date.now();
  try {
    const messages = system
      ? [{ role: 'system', content: system }, { role: 'user', content: `${CHECK}\n\nThe system prompt above is what the bot knew when it wrote the draft (its knowledge blocks count as EVIDENCE; its voice rules are not your concern).\n\n${parts.join('\n\n')}` }]
      : [{ role: 'system', content: CHECK }, { role: 'user', content: parts.join('\n\n') }];
    // One call on the 1M-context model, no backup chain: a check that can't run in time is skipped, never waited
    // on. Same system prompt and conversation id as the writer, so a 4.3-written draft is checked from cache.
    const r = await chatOnce(MODELS.bulk, { messages, reasoning_effort: cfg.verify.effort, max_tokens: 6000 },
      { convId, timeoutMs: cfg.verify.timeoutMs });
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
