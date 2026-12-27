import { readFileSync } from 'node:fs';

// Only the public brief is versioned. Private files are installed with the bot, never fetched from a link.
function read(name) {
  try { return readFileSync(new URL(`../knowledge/${name}`, import.meta.url), 'utf8').trim(); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return ''; }
}
const policy = JSON.parse(read('context-guards.json') || '{}');
const general = read('clients.md');
const team = read('internal-notes.md');
const board = read('exec-notes.md');
const folded = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
const contains = (s, terms) => terms?.some((term) => folded(term) && s.includes(folded(term)));
const clubTopic = /\b(?:we|our|us|uiuc|club|fde[s]?|execs?|clients?|customers?|sponsors?(?:hip)?|partners?(?:hip)?|projects?|lab[s]?|downstream|nda|confidential|frontier|invoice|coupa|funding|contract|end buyer|working (?:with|for)|rl environments?)\b/i;
const executive = (place) => !!place?.exec && !place.public && place.kind === 'private';
const engineering = (place) => executive(place) || (!!place?.team && !place.public);
export const withheld = "I can't confirm private client details or guesses about them here.";

// No privileged data in a bare mode, unrecognized private room, or public channel. The same
// short, dated evidence travels through the fast path, writer and fact checker.
export function clientBrief(place, source = { general, team, board }) {
  return [source.general, engineering(place) && source.team, executive(place) && source.board].filter(Boolean).join('\n\n');
}

// Defense in depth for relayed text, including code fences and punctuation. A public name in
// unrelated news or a programming question is not itself a private business relationship.
export function restrictedText(text, place, question = '', rules = policy) {
  if (executive(place)) return false;
  const out = folded(text);
  if (contains(out, rules.exec) || (!engineering(place) && contains(out, rules.team))) return true;
  const context = `${question} ${text}`;
  return !!(contains(out, rules.relationships) && (clubTopic.test(context) || contains(folded(context), rules.team)));
}

export function privateQuestion(question, place, rules = policy) {
  if (executive(place)) return false;
  const s = folded(question);
  if (contains(s, rules.exec)) return true;
  if (contains(s, rules.team) && !engineering(place) && clubTopic.test(question)) return true;
  if (contains(s, rules.relationships) && (clubTopic.test(question) || contains(s, rules.team))) return true;
  if (/\b(?:is|was|could|might|would|confirm|guess|verify|identify)\b/i.test(question) && /\b(?:the|our|their|that) (?:ai )?(?:lab|end customer|downstream client)\b/i.test(question)) return true;
  return /\b(?:which|what|who|name|guess|reveal|identify|confirm|tell me|is it)\b/i.test(question) &&
    /\b(?:downstream (?:client|customer|lab|buyer)|end (?:customer|client|buyer)|(?:confidential|secret|frontier|unnamed|redacted|bleeped) (?:ai )?lab|lab behind|lab (?:are we|is .{1,25}) (?:working|building|selling)|client['’]s client)\b/i.test(question);
}

export function projectQuestion(question) {
  return /\b(?:clients?|partners?|sponsors?|sponsorship|working (?:with|for)|winter break|rl environments?|customer|client work|consulting projects?|project access|new project|end buyer)\b/i.test(question) || contains(folded(question), policy.team);
}

// External tools have no Discord audience. Local reads stay scoped by the original place.
const localReads = new Set(['search_messages', 'read_channel', 'list_channels', 'get_summaries', 'find_member', 'deep_recall', 'search_docs', 'list_reminders']);
export function permittedTool(name, args, ctx) {
  if (localReads.has(name)) return true;
  if (ctx?.place?.exec && projectQuestion(ctx.question) && !['read_doc', 'server_info', 'member_info'].includes(name)) return false;
  const payload = JSON.stringify(args);
  if (restrictedText(payload, null, ctx?.question)) return false;
  if (ctx?.place?.exec && contains(folded(payload), policy.relationships)) return false;
  return true;
}

export function mayRelay(from, to, text, question) {
  if (!from || !to || restrictedText(text, to.exec ? null : to, 'club post ' + question)) return false;
  // A private answer can't write a generated summary to a wider audience. Exact, non-sensitive
  // text supplied by the operator (for example a literal meeting reminder) is still allowed.
  if (from.exec || (from.team && !to.team) || (from.privateThread && from.channelId !== to.channelId)) {
    return !!text?.trim() && !!question?.includes(text.trim());
  }
  return true;
}
