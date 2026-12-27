import { MessageFlags, ChannelType } from 'discord.js';
import { startRecall, HISTORY_Q } from './recall.js';
import { routeAsk } from './router.js';
import { tierGuard } from './guard.js';
import { cfg } from './config.js';
import { q, getSetting } from './db.js';
import { splitMessage, localParts, truncate, fmtTime } from './util.js';
import { modeForChannel, canAsk, getMember, isAdmin, isMts, makeVisibility } from './access.js';
import { profiledIds } from './profiles.js';
import { runAgent } from './agent.js';
import { systemPrompt } from './prompt.js';

import { linkMentions } from './roster.js';
import { archiveFor, resolveRefs } from './archive.js';
import { placeFor, channelMap, requesterAllowed } from './place.js';
import { privateQuestion, projectQuestion, withheld } from './partnerships.js';
import { remindersHere } from './actions.js';
import { browserRunsHere } from './browser.js';
import { BROWSER_TALK } from './verify.js';
import { isOperator, operatorNames, pendingFor, pendingHere } from './admin.js';
import { renderMath } from './math.js';
import { visibleFacts, visibleNotes } from './scope.js';
import { semanticWindows, fmtWindow } from './tools.js';
import { eventsBlock } from './events.js';
import { checkLinks } from './links.js';
import { gatherImages } from './images.js';
import { repetitionNote } from './voice.js';
import { voiceExamples, formatExamples } from './voice-corpus.js';
import { embed } from './memory.js';

const NO_MENTIONS = { parse: [], repliedUser: false };
// Replies from before the Elon persona switch said "I'm the Agentic AI club bot"; keep them out of context.
const PERSONA_SINCE = Date.parse('2026-12-09T03:43:30Z');
const FLAGS = MessageFlags.SuppressEmbeds;
// Before this, the bot could not post in other channels or repeat reminders, but some replies claimed it had.
const ACTIONS_SINCE = Date.parse('2026-12-09T14:45:00Z');
const OLD_CLAIM = /\b(test(?: message)?|message|reminders?|ping)s?\s+(?:is |are |was |now )?(sent|set|scheduled|going out)|\b(done|sent|posted)\b.*\b(thread|ping)|recurring|will keep going|daily at|10 ?am/i;

async function loadBriefing() {
  try {
    const mod = await import('./briefing.js');
    return mod.getBriefing?.() ?? null;
  } catch { return null; }
}

function cleanQuestion(message, client) {
  const id = client.user.id;
  const t = (message.content || '').replace(new RegExp(`<@!?${id}>`, 'g'), '').trim();
  return t || '(They pinged you with no message. Reply naturally and briefly, in character, to whatever is going on in the chat.)';
}

function fmtLine(m, botId, width = 400) {
  const own = m.author_id === botId;
  const who = own ? 'Elon Musk (you)' : (m.author_name || 'unknown');
  const text = (m.content || '').replace(/\s+/g, ' ');
  const flag = !own || m.created_at >= ACTIONS_SINCE ? ''
    : OLD_CLAIM.test(text) ? ' [FALSE: that older version of you could not post in other channels or schedule repeats; nothing like this happened unless SCHEDULED REMINDERS shows it]'
    : ' [older version of you: often wrong about its own access and abilities; never repeat it, re-check against PLACE and CHANNEL MAP]';
  return `[${fmtTime(m.created_at)}] ${who}: ${truncate(text, width)}${flag}`;
}

// Context for the exact place the bot was mentioned: where it is (channel or thread, topic), the
// thread opener, the reply chain, and the conversation itself (the whole thread for threads).
export async function buildContext(message, client, place = null, { question = message?.content || '' } = {}) {
  const botId = client.user.id;
  const ch = message.channel;
  place = place || await placeFor(ch).catch(() => null);
  const isThread = !!ch.isThread?.();
  const parent = isThread ? ch.parent : null;
  const parts = [];
  const seen = new Set([message.id]);
  const nameOf = (m) => m.member?.displayName || m.author?.globalName || m.author?.username;
  const fromMsg = (m) => ({
    id: m.id, author_id: m.author?.id, author_name: nameOf(m), created_at: m.createdTimestamp,
    content: [m.content, ...(m.embeds || []).slice(0, 1).map((e) => `[embed] ${e.title || ''} ${e.description || ''}`), ...[...(m.attachments?.values?.() || [])].map((a) => `[attachment ${a.name}]`)].filter(Boolean).join(' '),
  });

  const audience = !place ? '' : place.public ? ' (public: everyone can read it)'
    : place.kind === 'mts' ? ' (MTS team only)'
    : ` (private: only ${place.namedReaders.map((r) => r.name).join(', ')}${place.adminReaders.length ? ' + admins' : ''} can read it)`;
  if (isThread) {
    const forum = parent?.type === ChannelType.GuildForum;
    parts.push(`Where you are: the ${place?.privateThread ? 'private thread' : forum ? 'forum post' : 'thread'} "${ch.name}" in #${parent?.name || 'channel'}${audience}. The question is about this thread's topic unless it clearly isn't; read the thread below first.`);
  } else {
    parts.push(`Where you are: #${ch.name}${audience}.`);
  }
  const topic = isThread ? parent?.topic : ch.topic;
  if (topic) parts.push(`Channel topic: ${truncate(topic.replace(/\s+/g, ' '), 400)}`);

  if (isThread) {
    let starter = null;
    try { starter = await ch.fetchStarterMessage(); } catch {}
    if (starter && starter.content) {
      seen.add(starter.id);
      parts.push(`Thread opener (${nameOf(starter)}, ${fmtTime(starter.createdTimestamp)}): ${truncate(fromMsg(starter).content.replace(/\s+/g, ' '), 1500)}`);
    }
  }

  // Reply chain
  const chain = [];
  let cur = message;
  for (let i = 0; i < 6 && cur?.reference?.messageId; i++) {
    try { cur = await cur.channel.messages.fetch(cur.reference.messageId); } catch { break; }
    seen.add(cur.id);
    if (cur.author?.id === botId && cur.createdTimestamp < PERSONA_SINCE) continue;
    chain.unshift(cur);
  }
  if (chain.length) {
    parts.push('\nThe message they replied to, and its chain (oldest first):');
    for (const m of chain) parts.push(fmtLine(fromMsg(m), botId, 1200));
  }

  // Threads: what was going on in the parent channel when the thread started, and just before the question.
  // Requests are often made in the channel and the thread is where they get carried out.
  if (isThread && parent && parent.type !== ChannelType.GuildForum && parent.type !== ChannelType.GuildMedia) {
    try {
      const startedAt = ch.createdTimestamp || 0;
      const around = q('SELECT * FROM messages WHERE channel_id = ? AND created_at <= ? ORDER BY created_at DESC LIMIT 15').all(parent.id, startedAt + 60_000).reverse();
      const latest = q('SELECT * FROM messages WHERE channel_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT 12').all(parent.id, message.createdTimestamp).reverse();
      const seenP = new Set();
      const prow = [...around, ...latest].filter((r) => !seenP.has(r.id) && seenP.add(r.id) && !(r.author_id === botId && r.created_at < PERSONA_SINCE));
      if (prow.length) {
        parts.push(`\nParent channel #${parent.name}: messages around when this thread started (${fmtTime(startedAt)}) and just before the question (background, oldest first):`);
        for (const r of prow) parts.push(fmtLine(r, botId, 400));
      }
    } catch {}
  }

  // The conversation: a whole thread (up to 120 messages), or the last 40 in a channel.
  const limit = isThread ? 120 : 40;
  const width = isThread ? 700 : 500;
  let rows = [];
  try {
    rows = q('SELECT * FROM messages WHERE channel_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?')
      .all(message.channelId, message.createdTimestamp, limit).reverse();
  } catch {}
  // Always read the latest messages live too and merge: the index lags whenever the bot was restarting or had just
  // been given access (it answered from stale history in #exec-channel on Dec 9 for exactly that reason).
  if (message.id !== '0') {
    try {
      const f = await ch.messages.fetch({ limit: Math.min(limit, 50), before: message.id });
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const m of f.values()) if (m.content || m.embeds?.length || m.attachments?.size) byId.set(m.id, { ...byId.get(m.id), ...fromMsg(m) });
      rows = [...byId.values()].sort((a, b) => a.created_at - b.created_at).slice(-limit);
    } catch {}
  } else if (rows.length < Math.min(limit, 10)) {
    try {
      const f = await ch.messages.fetch({ limit: Math.min(limit, 100) });
      const live = [...f.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp).map(fromMsg);
      if (live.length > rows.length) rows = live;
    } catch {}
  }
  rows = rows.filter((r) => !seen.has(r.id) && !(r.author_id === botId && r.created_at < PERSONA_SINCE));
  if (rows.length) {
    parts.push(`\n${isThread ? `This thread so far (${rows.length} messages, oldest first)` : `Last ${rows.length} messages in #${ch.name} before the question (oldest first)`}:`);
    for (const r of rows) parts.push(fmtLine(r, botId, width));
  }
  // What this chat already heard from you lately: his lines and phrases your own replies keep reusing.
  const since = (message.createdTimestamp || Date.now()) - Number(process.env.REPEAT_WINDOW_HOURS || 6) * 3600_000;
  const mine = [...chain.map(fromMsg), ...rows].filter((r) => r.author_id === botId && r.created_at >= since)
    .sort((a, b) => a.created_at - b.created_at).slice(-6).map((r) => r.content);
  const again = repetitionNote(mine, question);
  if (again) {
    parts.push(again.trimStart());
    console.log(`[repeat] ${place?.label || ch.name}: ${again.match(/already used: (.*?)\. Each/)?.[1] || ''}`);
  }
  return parts.join('\n');
}

// Which pictures came with the ask and from where, so the answer reads the right one (and says whose it is).
export function imagesNote(pics) {
  if (!pics?.note) return '';
  return `\n\nImages with this ask (you can see them, in this order):\n${pics.note}\nAnswer from what they actually show: read their text, names and UI. If they don't settle the question, say what they do show.`;
}

// Notes appended to the context for specific situations (kept here so scripts/ask.js matches live answers).
const ADMIN_ASK = /\b(archive|unarchive|delete|remove|lock|unlock|rename|create|make|move|clean ?up|purge|wipe|ban|unban|kick|warn|timeout|mute|slowmode|pin|lockdown|automod|giveaway|starboard|ticket|clone)\b[^\n]{0,40}(?:\b(?:channels?|threads?|categor(?:y|ies)|roles?|messages?|him|her|them|server|discord)\b|#[\w-]+|<#\d+>)|\b(ban|kick|timeout|mute)\s+\S+|\b(give|assign|add|remove|take)\b[^\n]{0,30}\brole\b|\bauto[- ]?(assign|role)/i;
export const isAdminAsk = (q) => ADMIN_ASK.test(q || '');
// A "grant me this permission" reply names the admins in plain text; it never pings them.
export function pingGuard(text, guild, noPing) {
  if (!/discord\.com\/oauth2\/authorize/.test(text || '')) return noPing;
  const ids = new Set([...(noPing || []), ...cfg.operatorUserIds, guild?.ownerId].filter(Boolean));
  for (const r of cfg.operatorRoleIds) for (const id of guild?.roles?.cache?.get(r)?.members?.keys() || []) ids.add(id);
  return ids;
}
// isOp: the asker is an operator at all.
export function contextNotes({ qText, probe = qText, operator, isOp = operator, askerName, askerId, channelId, dry = false, place, guild, reminders, browserRuns = '' }) {
  let out = '';
  const waiting = operator && askerId ? pendingHere(channelId, { dry }) : [];
  const who = (p) => (p.operator_id === askerId ? askerName : guild?.members?.cache?.get(p.operator_id)?.displayName || 'another operator');
  if (waiting.length) out += `\n\nWaiting for an operator's go-ahead in this channel (asked in an earlier message; nothing done yet; ${askerName} is an operator and may say yes to any of these):\n${waiting.map((p) => `- code ${p.code} (asked by ${who(p)} at ${fmtTime(p.ts, true)}): ${p.summary}`).join('\n')}\nIf their current message is a clear yes to it ("yes", "yep", "do it", "go ahead", "send it", "confirm"), call confirm_admin_action (that code, or all=true if the yes covers several) and report exactly what it returned for each. A no or "cancel" gets confirm_admin_action with cancel=true. A message about something else leaves them alone.`;
  const names = operatorNames(guild).slice(0, 4).join(', ');
  // Admin-sounding asks the bot can't act on here: a plain no, never a reinterpretation ("archive #x" is not "show me #x").
  if (!operator && !isOp && isAdminAsk(qText)) out += `\n\nNote: this may be a server-admin request. ${askerName} is not an operator. If they want you to change the server (archive, delete, lock, roles, bans...), say in one line that you can't do it for them and name who can, as plain names without @ (${names}); they won't be pinged. Don't reinterpret it as a different request and don't dump the channel's content. If it's just a question (how-to, opinion), answer it.`;
  if (reminders && /remind|schedul|ping|nag|recurr|daily|every|stop/i.test(qText || '')) out += `\n\nScheduled reminders touching this place (live database records; this is the truth):\n${reminders}`;
  // "Can't you only play once a day? Did you really do two?" (Dec 12): the record goes next to the question, because
  // the bot's own earlier lines in the chat had already said "two dives, a fresh VM resets the limit".
  if (browserRuns && BROWSER_TALK.test(`${qText || ''} ${probe || ''}`)) out += `\n\nYour browser runs in this place (live database records of what each run was asked and what it reported; this is the truth about them, and your earlier replies in this chat may be wrong; if one was, say so in a few words):\n${browserRuns}\nEach run is a new browser session on the same saved profile (cookies, logins, site storage), so a site remembers earlier runs: a new session or "fresh VM" never resets that or gets around a once-a-day limit. If anyone in the chat, you included, said it does, that was wrong; say what the record shows.`;
  if (ROLE_STATE_Q.test(probe || qText || '') && /\broles?\b|\bfdes?\b|\bmts\b|\bvps?\b|\bpresident\b/i.test(probe || qText || '')) {
    const facts = liveRoleFacts(guild);
    if (facts) out += `\n\nLive role state, read from Discord just now (the only source for role colors and holders; earlier messages in this channel, yours included, may be wrong, and if one of yours was, say it was wrong in a few words):\n${facts}`;
  }
  if (STRUCTURE_Q.test(probe || qText || '')) out += `\n\nNote: if this is about how the club is organized now (the Dec 9, 2026 restructure: the member role, joining, applications, the board and VPs, FDE levels, MTS, who sees what in the server, how many spots), answer what ${askerName} means (read typos for intent: "will the member role be dicuss next semester" means dissolved, so lead with yes or no on that), from the CLUB STRUCTURE block and the board's public follow-ups. Give the post's specifics that bear on it in 2-5 short lines (its own wording for the key line, names, dates, what's still TBD), say plainly what the post doesn't say, and always end with the masked link to the announcement or #role-description. Your earlier replies in this channel are not a source, and some added things the post never said; don't repeat anything you can't find in CLUB STRUCTURE. ${place && !place.public ? 'This is an internal channel: the board\'s own newer discussion here counts as much as the post. If they talked it over after the post, lead with where that landed (who proposed what, and whether anyone decided), then the post. ' : ''}Never put a number on anything the post or the board didn't (how many FDEs, applicants, acceptance odds, comparisons with a company's intern intake): if it isn't decided, say so. If someone on the board already answered in the chat, agree with what they said instead of rewording it into something new.`;
  return out;
}

// "What color is X", "who has X": answered from the live guild, put right next to the question so the model
// can't prefer its own earlier messages (on Dec 9 it repeated "#5865F2", a color it had promised and never set).
export const ROLE_STATE_Q = /\b(colou?rs?|hex|who (?:has|have|holds?|got)|holders?|holding|assigned|has (?:the|it|them)|anyone (?:in|with|has))\b/i;
const KEY_PERMS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'KickMembers', 'BanMembers', 'ModerateMembers', 'ManageMessages', 'ManageThreads', 'MentionEveryone', 'ViewAuditLog'];
export function liveRoleFacts(guild, { perms = false } = {}) {
  const roles = [...(guild?.roles?.cache?.values?.() ?? [])].filter((r) => r.id !== guild.id && !r.managed).sort((a, b) => b.position - a.position);
  if (!roles.length) return '';
  const hex = (c) => (c ? `#${c.toString(16).padStart(6, '0').toUpperCase()}` : 'no color (default)');
  return roles.slice(0, 40).map((r) => {
    const ms = [...(r.members?.values?.() ?? [])].filter((m) => !m.user?.bot);
    const who = !ms.length ? 'nobody' : ms.length <= 12 ? ms.map((m) => `@${m.user?.username || m.displayName}`).join(', ') : `${ms.length} members`;
    const p = perms && r.permissions?.has ? KEY_PERMS.filter((f) => { try { return r.permissions.has(f, false); } catch { return false; } }) : null;
    return `- ${r.name}: ${hex(r.color)}, held by ${who}${p ? `; role-level powers: ${p.length ? p.join(', ') : 'none (only channel overrides)'}` : ''}`;
  }).join('\n');
}

// Router input for an ask: images, operator, a parked admin action, the place and the recent chat.
// images: how many pictures the ask is about (gatherImages); without it, the ones attached to the message.
export function planRoute({ qText, message = null, place, member, channelId, recent = '', dry = false, images = null }) {
  if (images == null) images = [...(message?.attachments?.values?.() ?? [])].filter((a) => a.contentType?.startsWith('image/')).length;
  const operator = isOperator(member) && !!place;
  let pendingAdmin = false;
  try { pendingAdmin = operator && pendingHere(channelId, { dry }).length > 0; } catch {}
  return routeAsk(qText, { images, operator, adminAsk: isAdminAsk(qText), pendingAdmin, place, recent });
}

// The layered pipeline's per-question state, shared by live answers, the dry-run CLI and the eval:
//   router        ctx.route (planRoute) picks the path: effort, model tier, memory read, fact-check, slim prompt
//   memory layer  history questions start the full read now, in parallel (deep_recall reuses it)
//   cache         one Bedrock conversation id per place, so its long prompt stays cached
//   fact-check    live server state + the recent chat for verify.js
// Returns a note for the context.
export function primeLayers(ctx, { qText, probe, contextText, place, guild, channelMapText = '', empty = false }) {
  ctx.convId = `main-${place?.channelId || ctx.channelId}-${place?.exec ? 'exec' : place?.team ? 'fde' : place?.mode || ctx.mode}${ctx.route?.slim ? '-slim' : ''}`;
  ctx.recent = String(contextText || '').slice(-8000);
  ctx.historyQ = HISTORY_Q.test(qText || '') || STRUCTURE_Q.test(probe || qText || '');
  ctx.layers ||= [];
  if (!ctx.route) ctx.route = routeAsk(empty ? '' : qText, { place, recent: ctx.recent, operator: !!ctx.isOperator && !!place, adminAsk: ctx.adminAsk });
  const internal = !!place && !place.public;
  ctx.liveFacts = () => [`Roles (live):\n${liveRoleFacts(guild, { perms: internal })}`, channelMapText ? `Channels and threads this audience can see (live):\n${channelMapText}` : ''].filter(Boolean).join('\n\n');
  // Questions about the server's past lost their specifics to the terse voice on the Dec 10 eval ("The role
  // thing." for "what was the thing he asked you to undo", an announcement answer with no link): say what a full one has.
  const pastQ = ['recall', 'lookup', 'general'].includes(ctx.route.kind) && (HISTORY_Q.test(qText || '') || /\b(?:said|say|asked|ask|told|decid\w*|land(?:ed)?|plan\w*|happen\w*|undo|mean|meant)\b/i.test(qText || ''));
  const shapeNote = pastQ ? `\n\nNote: this asks about something said or done in the server. Line 1 answers it plainly (name the thing or the person; resolve "he", "the guy", "that thing" from the chat). Then the specifics that pin it down: who (@handle), when (the date), their exact words in quotes if they ask what someone said or asked, and the jump link or ref to the message. Short is fine, vague is not.` : '';
  if (place && projectQuestion(qText) && !/\b(?:said|posted|quote|history|last message|who mentioned|when did)\b/i.test(qText)) {
    return '\n\nClient question: use the dated CLIENT BRIEF first. Treat it as confirmed even if there is no announcement. Answer briefly, directly from it, without a search or an invented link. State plans as plans. Unknown status is not evidence of a delay, rejection, cancellation, or missing access.';
  }
  if (!place || !ctx.route.recall) return shapeNote;
  // Catch-ups ran to 3,900 characters (three Discord messages) on the Dec 10 eval and scored lower for it.
  const shape = ctx.route.kind === 'research' ? `\n\nNote: this is a catch-up. Lead with one line on where things stand, then at most 8 short bullets (who owns it, status, what's next, a link each), under 1,800 characters total. Newest facts first; skip anything that didn't change.` : '';
  if (ctx.route.recall === 'tool') return shape + shapeNote + `\n\nNote: deep_recall is your memory layer, a 1M-context model that reads the full history of every channel this audience can see. It takes 20-40 seconds, so answer from the knowledge blocks${place && !place.public ? ', the archive' : ''} and a search_messages call or two first. Call deep_recall only when those don't settle it, or when the answer spans weeks or several channels.`;
  ctx.recall = startRecall({ guild, botId: ctx.client?.user?.id, place, question: qText, recent: ctx.recent.split('\n').slice(-25).join('\n'), askerName: ctx.asker?.name, acct: ctx.layers });
  return shapeNote + `\n\nNote: your memory layer (a 1M-context model) is reading the full history of every channel this audience can see for this question right now. For anything about this server's past (people, projects, decisions, events, who said or built what, plans, status), call deep_recall first and build on its evidence and links. Live state (roles, channels, permissions) comes from Discord and tools, not memory.`;
}

// The link check over everything this answer saw (prompt, chat, recalled windows, tool results). Logged when it
// changes something, so a model that keeps mangling ids shows up.
export function linkCheck(text, ctx, extra = '') {
  const r = checkLinks(text, [...(ctx?.corpus || []), extra].join('\n'));
  if (r.fixed.length || r.dropped.length) console.warn(`[links] ${ctx?.place?.label || ''}: fixed ${r.fixed.length}, dropped ${r.dropped.length}: ${[...r.fixed.map(([a, b]) => `${a} -> ${b}`), ...r.dropped.map((u) => `dead ${u}`)].join(' | ').slice(0, 600)}`);
  if (ctx) ctx.links = { fixed: r.fixed.length, dropped: r.dropped.length, unknown: r.unknown.length };
  return r;
}

// After the answer: total cost and cached tokens over every layer, for usage_log and the console.
export function layerTotals(ctx) {
  const ls = ctx?.layers || [];
  return {
    cost: Number(ls.reduce((a, l) => a + (l.cost || 0), 0).toFixed(5)),
    cached: ls.filter((l) => l.layer.startsWith('main')).reduce((a, l) => a + (l.cached || 0), 0),
    summary: ls.map((l) => `${l.layer}:${l.model?.replace(/^.*\./, '') || '?'} ${l.in}/${l.cached}c/${l.out} $${(l.cost || 0).toFixed(3)}`).join(' '),
  };
}

// Questions about the club's structure, roles and joining (the restructure). Broad on purpose: the note it adds
// only says where the answer comes from and how much detail to give.
export const STRUCTURE_Q = /\b(restructur\w*|member ?roles?|membership|members?|fdes?|forward[- ]deployed|mts|vps?|vice president|board|exec|join(?:ing)?|apply|applica\w*|selection|recruit\w*|roles?|positions?|spots?|info night|deadlines?|president|structure|organi[sz]ation|public server|private server|client threads?|get into|get in|harder|selective|competitive|how many|acceptance|accept(?:ed|ing)?|interview\w*|power ?day)\b/i;

// MTS members get the bigger daily allowance wherever they ask; everyone else gets the public one.
// Real Elon posts for this message (close in meaning, plus a spread of short reactions). Uses the memory layer's
// local embedding model; falls back to keyword overlap if that isn't loaded. Never blocks an answer for long.
export async function realPostsFor(question, probe = '') {
  try {
    const posts = await Promise.race([
      voiceExamples(question || probe, { n: 14, embedFn: embed }),
      new Promise((res) => setTimeout(() => res(null), 2500)),
    ]);
    return posts?.length ? formatExamples(posts) : (await voiceExamples(question || probe, { n: 14 }).then(formatExamples).catch(() => ''));
  } catch { return ''; }
}

export function capFor(member) { return isMts(member) ? cfg.perUserDailyLimit : cfg.publicPerUserDailyLimit; }

// Members whose plain names may become pings: profiled regulars plus recent posters in this channel.
export function pingableIds(mode, channelId) {
  const ids = new Set();
  try { for (const id of profiledIds(mode)) ids.add(id); } catch {}
  try { for (const r of q('SELECT author_id FROM (SELECT author_id FROM messages WHERE channel_id = ? ORDER BY created_at DESC LIMIT 300) GROUP BY author_id').all(channelId)) ids.add(r.author_id); } catch {}
  return ids;
}

// Custom emoji from this server that the bot can actually use, most-used first.
export function serverEmojis(guild, max = 18) {
  try {
    const usable = [...(guild?.emojis?.cache?.values() || [])].filter((e) => e.available !== false && !e.managed);
    if (!usable.length) return [];
    const counts = new Map();
    for (const r of q("SELECT content FROM messages WHERE content LIKE '%<%:%:%>%' ORDER BY created_at DESC LIMIT 5000").all()) {
      for (const m of r.content.matchAll(/<a?:\w+:(\d+)>/g)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
    return usable.sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0)).slice(0, max).map((e) => e.toString());
  } catch { return []; }
}

function limitCheck({ mode, userId, admin, member }) {
  const day = localParts().ymd;
  // /bot reset-limits sets limits_reset_at: only usage after it counts toward today's caps.
  const since = Number(getSetting('limits_reset_at') || 0);
  const tot = q('SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS t FROM usage_log WHERE day = ? AND ts >= ?').get(day, since).t;
  if (cfg.dailyTokenBudget > 0 && tot >= cfg.dailyTokenBudget) return "I've used up today's budget. Try again tomorrow."; // 0 = no cap
  if (!admin) {
    const lim = capFor(member);
    const n = q('SELECT COUNT(*) AS n FROM usage_log WHERE day = ? AND user_id = ? AND ts >= ?').get(day, userId, since).n;
    if (n >= lim) return `You've hit your limit of ${lim} questions for today. It resets at midnight Central.`;
  }
  return null;
}

// Never fall back to a server message on a closed DM, including attachments or extra chunks.
export async function deliverPrivate(member, chunks, tail, filesFor) {
  for (const [k, content] of [...chunks, ...tail].entries()) {
    await member.send({ content, allowedMentions: NO_MENTIONS, flags: FLAGS, ...(k < chunks.length ? filesFor(k) : {}) });
  }
}

export async function handleQuestion({ client, source, message, interaction, question }) {
  const isInt = source === 'interaction';
  const channel = isInt ? interaction.channel : message.channel;
  const userId = isInt ? interaction.user.id : message.author.id;
  const reply = async (content) => {
    if (isInt) return interaction.reply({ content, flags: MessageFlags.Ephemeral });
    return message.reply({ content, allowedMentions: NO_MENTIONS, flags: FLAGS });
  };

  const mode = modeForChannel(channel);
  if (!mode) {
    if (isInt) await interaction.reply({ content: "I can't read this channel, so I can't answer here.", flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  const member = await getMember(client, userId);
  const place = await placeFor(channel, { fresh: true }).catch((e) => { console.error('[place]', e.message); return null; });
  // Anyone who can read an internal channel may ask there: what they get is scoped to that channel's audience.
  if (!requesterAllowed(place, member) || !canAsk(mode, member, channel)) {
    if (isInt) await interaction.reply({ content: "I couldn't verify access here.", flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  const admin = isAdmin(member);
  try {
    if (getSetting('paused') === '1' && !admin) { await reply("I'm paused right now."); return; }
    const refusal = limitCheck({ mode, userId, admin, member });
    if (refusal) { await reply(refusal); return; }
  } catch (e) { console.error(e.stack || e); return; }

  const started = Date.now();
  const guild = member.guild || client.guilds.cache.get(cfg.guildId);
  const askerName = member.displayName;
  const stripped = (question || '').replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();
  const qText = stripped || (isInt ? '' : cleanQuestion(message, client)) || '(They pinged you with no message. Reply naturally and briefly, in character, to whatever is going on in the chat.)';
  if (privateQuestion(qText, place)) return reply(withheld);
  const privateReply = !!place.exec;
  const replyFlags = privateReply && isInt ? FLAGS | MessageFlags.Ephemeral : FLAGS;
  // Re-check on delivery: the audience or requester's roles may have changed mid-answer.
  const recheck = async () => {
    const now = await placeFor(guild.channels.cache.get(channel.id) || channel, { fresh: true });
    const who = guild.members.cache.get(userId);
    if (!requesterAllowed(now, who) || now.exec !== place.exec || now.team !== place.team ||
        now.ownPrivateThreadId !== place.ownPrivateThreadId || [...place.allowed].some((id) => !now.allowed.has(id))) {
      throw new Error('Audience changed during reply');
    }
  };
  let statusMsg = null;
  let typing = null;
  let lastEdit = 0;
  let pendingTimer = null;
  let finished = false;

  const setStatus = async (line) => {
    if (finished) return;
    try {
      if (isInt) await interaction.editReply({ content: line, allowedMentions: NO_MENTIONS });
      else if (statusMsg) await statusMsg.edit({ content: line, allowedMentions: NO_MENTIONS, flags: FLAGS });
    } catch {}
  };
  const onStatus = (line) => {
    const wait = 1500 - (Date.now() - lastEdit);
    if (wait <= 0) { lastEdit = Date.now(); setStatus(line); return; }
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => { lastEdit = Date.now(); setStatus(line); }, wait);
  };

  let text = null, res = null, ok = 0, noPing = null, layerState = null, route = null;
  try {
    if (isInt) await interaction.deferReply(privateReply ? { flags: MessageFlags.Ephemeral } : {});
    else {
      // No "On it..." message: Discord's own "Elon Musk is typing..." shows while it works (each call lasts ~10 s).
      channel.sendTyping?.().catch(() => {});
      typing = setInterval(() => channel.sendTyping?.().catch(() => {}), 7000);
    }
    lastEdit = Date.now();

    // Facts and the asker's own notes follow the same tier rule as messages: exec-only ones stay in exec.
    const facts = visibleFacts(place, mode);
    const notes = mode === 'mts' ? visibleNotes(userId, place) : [];
    // The MTS summary only where this audience can read all of MTS; the archive itself is scoped by place below.
    const briefing = mode === 'mts' && place.includesMts ? await loadBriefing() : null;
    const channelName = channel.isThread?.() ? `${channel.parent?.name ?? 'channel'} > ${channel.name}` : channel.name;
    let archive = null;
    if (mode === 'mts') { try { archive = archiveFor(guild, client.user.id, place); } catch (e) { console.error('[archive]', e.message); } } // dropped below on the fast path
    let events = '';
    try { events = await eventsBlock(guild); } catch (e) { console.error('[events]', e.message); }
    let usedToday;
    try {
      const since = Number(getSetting('limits_reset_at') || 0);
      usedToday = q('SELECT COUNT(*) AS n FROM usage_log WHERE day = ? AND user_id = ? AND ts >= ?').get(localParts().ymd, userId, since).n;
    } catch {}
    const vis = makeVisibility(guild, member, place || mode);
    const reminders = await remindersHere({ channelId: channel.id, asker: { id: userId }, vis });
    const runs = browserRunsHere(channel.id);
    const channelMapText = place ? channelMap(place, guild, { q }) : '';
    const operator = isOperator(member) && !!place;

    let contextText = '';
    let images = [];
    let pics = null;
    if (!isInt) {
      contextText = await buildContext(message, client, place, { question: qText });
      // The pictures this ask is about: its own, the one it replies to, the asker's post from just before, an emoji.
      pics = await gatherImages(message, { question: qText, askerId: userId, botId: client.user.id, actionAsk: isAdminAsk(qText) }).catch((e) => { console.error('[images]', e.message); return null; });
      images = pics?.urls || [];
      if (pics?.picks.some((p) => p.from !== 'question')) console.log(`[images] ${place?.label || channel.id}: ${pics.picks.map((p) => p.from).join(', ')}`);
    } else {
      // Slash commands: same place-aware context, without a triggering message.
      contextText = await buildContext({ channel, channelId: channel.id, id: '0', createdTimestamp: Date.now() }, client, place).catch(() => '');
    }
    // Layer 1, the router: what kind of ask this is decides the path (effort, model, memory read, fact-check, prompt).
    route = planRoute({ qText: stripped || isInt ? qText : '', message: isInt ? null : message, place, member, channelId: channel.id, recent: contextText.slice(-1500), images: isInt ? 0 : images.length });
    if (route.slim || route.archive === false) archive = null;
    const realPosts = await realPostsFor(stripped ? qText : '', contextText.split('\n').slice(-4).join(' '));
    const system = systemPrompt({ mode, place, channelMapText, reminders, browserRuns: runs.text, operator, operatorNames: operator ? operatorNames(guild) : null, asker: { id: userId, name: askerName }, channelName, facts, notes, briefing: route.slim ? null : briefing, archive, events, usedToday, cap: capFor(member), emojis: mode === 'public' ? serverEmojis(guild) : [], slim: route.slim, question: qText, realPosts });

    // An empty ping is about whatever the chat was just discussing: let the last few lines pick the notes.
    const probe = stripped ? qText : contextText.split('\n').slice(-6).join(' ');
    contextText += contextNotes({ qText, probe, operator, isOp: isOperator(member), askerName, askerId: userId, channelId: channel.id, place, guild, reminders, browserRuns: runs.text });
    contextText += imagesNote(pics);
    // Caught up after a restart: say nothing about it unless it's been a while, and read what came after.
    const lateMin = isInt ? 0 : Math.round((Date.now() - message.createdTimestamp) / 60000);
    if (lateMin >= 2) contextText += `\n\nNote: this message came in ${lateMin} min ago while you were restarting. Answer it now. If the chat after it already settled it, keep it to one line.`;
    // "Who can do this" replies name the operators without pinging them.
    noPing = !operator && isAdminAsk(qText) ? new Set(cfg.operatorUserIds) : null;
    const ctx = {
      client, guild, member, asker: { id: userId, name: askerName }, channelId: channel.id, isDM: false,
      isAdmin: admin, isOperator: isOperator(member), answerId: isInt ? interaction.id : message.id, triggerMessageId: isInt ? null : message.id, mode, place, vis, question: qText, adminAsk: isAdminAsk(qText),
      corpus: [system, qText, contextText], // fetch_url may only open URLs that appear in here
      route, layers: [],
      // A browser run here in the last day: replies that talk about runs get the fact-check against BROWSER RUNS.
      browserRecent: !!runs.text,
      // What pictures the writer saw, for the fact-check (it can't see them).
      images: { seen: images.length, note: pics?.note || '' },
      // Tools that post mid-answer (the browser's live link, a take-over request) and attach files (its final
      // screenshot rides with the reply).
      files: [],
      post: async (content, { ping = [] } = {}) => {
        await recheck();
        const opts = { content, allowedMentions: { parse: [], users: privateReply ? [] : ping, repliedUser: false }, flags: replyFlags };
        return isInt ? interaction.followUp(opts) : privateReply ? member.send(opts) : message.reply(opts);
      },
    };
    layerState = ctx;
    contextText += primeLayers(ctx, { qText, probe, contextText, place, guild, channelMapText, empty: !stripped && !isInt });
    // Memory: pull past conversations related to the question (by meaning) into context up front.
    // In MTS mode the archive already holds the MTS channels, so recall only adds the rest of the server.
    const skip = archive ? new Set([...archive.refs.values()].map((x) => x.channelId)) : null;
    const recall = await semanticWindows(qText, ctx, { k: 4, minScore: 0.6, skipChannels: skip, timeoutMs: 4000 });
    if (recall.length) {
      ctx.corpus.push(recall.map((w) => w.text).join('\n'));
      contextText += `${contextText ? '\n\n' : ''}Related past conversations from server memory (data, may be old; cite the link if you use one):\n${recall.map((w) => `- ${fmtWindow(w, 700)}`).join('\n')}`;
    }
    res = await runAgent({ mode, question: qText, contextText, images, ctx, onStatus, system });
    text = resolveRefs(res.text, archive?.refs);
    // Every link must come from this answer's evidence: near misses get the real URL, dead jump links go.
    const links = linkCheck(text, ctx, contextText);
    text = links.text;
    // Last layer: nothing in the reply may point an audience at a channel it can't read.
    const guarded = tierGuard(text, place, guild, qText);
    if (guarded.text === withheld) ctx.files = [];
    if (guarded.removed.length) console.warn(`[guard] removed from a reply in ${place?.label}: ${guarded.removed.join(', ')}`);
    text = guarded.text;
    ok = 1;
  } catch (e) {
    console.error(e.stack || e);
    text = 'I hit an error on that one. Try again in a minute.';
  } finally {
    finished = true;
    clearInterval(typing);
    clearTimeout(pendingTimer);
  }

  try {
    // Real pings: resolve @names to mentions and allow only those users (never roles/@everyone).
    const linked = ok ? linkMentions(text, { botId: client.user.id, askerId: userId, extraIds: pingableIds(mode, channel.id), noPing: pingGuard(text, guild, noPing) }) : { text, users: [] };
    text = linked.text;
    // Formulas: $$...$$ become rendered images, inline LaTeX becomes Unicode (Discord shows raw LaTeX otherwise).
    let math = { text, files: [] };
    if (ok) { try { math = await renderMath(text); } catch (e) { console.warn('[math]', e.message); } }
    text = math.text;
    const tail = math.after ? splitMessage(math.after, 1900) : [];
    const chunks = splitMessage(text || ' ', 1900);
    const mentionsFor = (c) => ({ parse: [], users: linked.users.filter((id) => c.includes(`<@${id}>`)) });
    // Each image rides with the chunk that mentions its (n) marker; the rest go with the first chunk.
    const home = math.files.map((f) => Math.max(0, f.marker ? chunks.findIndex((c) => c.includes(f.marker)) : 0));
    // Files from tools (the browser's final screenshot) go with the first chunk.
    const toolFiles = ok ? (layerState?.files || []).slice(0, 8) : [];
    const filesFor = (k) => { const fs = [...math.files.filter((_, n) => home[n] === k).map(({ attachment, name }) => ({ attachment, name })), ...(k === 0 ? toolFiles : [])]; return fs.length ? { files: fs } : {}; };
    await recheck();
    if (privateReply && !isInt) {
      await deliverPrivate(member, chunks, tail, filesFor);
    } else if (isInt) {
      await interaction.editReply({ content: chunks[0], allowedMentions: mentionsFor(chunks[0]), flags: FLAGS, ...filesFor(0) });
      for (const [k, c] of chunks.slice(1).entries()) await interaction.followUp({ content: c, allowedMentions: mentionsFor(c), flags: replyFlags, ...filesFor(k + 1) });
      for (const c of tail) await interaction.followUp({ content: c, allowedMentions: mentionsFor(c), flags: replyFlags });
    } else {
      // Mentions added by editing a message don't notify anyone, so the answer goes out as a fresh
      // reply (pinging the asker, like Dario) and the "On it..." status line is removed.
      await message.reply({ content: chunks[0], allowedMentions: { ...mentionsFor(chunks[0]), repliedUser: true }, flags: FLAGS, ...filesFor(0) });
      if (statusMsg) await statusMsg.delete().catch(() => {});
      for (const [k, c] of chunks.slice(1).entries()) await channel.send({ content: c, allowedMentions: mentionsFor(c), flags: FLAGS, ...filesFor(k + 1) });
      for (const c of tail) await channel.send({ content: c, allowedMentions: mentionsFor(c), flags: FLAGS });
    }
    if (math.after) text = `${text}\n[formula]\n${math.after}`;
  } catch (e) {
    if (privateReply) {
      // Do not echo the failed DM payload to logs or fall back to a channel post.
      console.warn('[answer] Private delivery unavailable');
      if (!isInt) await reply("I couldn't deliver privately. Try /ask here for a reply only you can see.").catch(() => {});
    } else console.error(e.stack || e);
    ok = 0;
  }

  const latency = Date.now() - started;
  const totals = layerTotals(layerState);
  try {
    const rc = layerState?.recall?.result;
    console.log(`[answer] ${askerName} in ${place?.label || channel.id}: ${(latency / 1000).toFixed(1)}s, route ${route?.kind || '-'} (${route?.why || ''}), ${res?.model || '-'}${res?.usedFallback ? ' (backup)' : ''}, tools=[${(res?.tools || []).join(',')}], memory ${layerState?.recall ? (rc ? `${rc.ms}ms${layerState.recallSeen ? ' used' : ' unused'}` : 'pending') : layerState?.recallSeen ? 'on demand' : 'off'}, check ${layerState?.verdict ? (layerState.verdict.ok ? 'ok' : `fixed ${layerState.verdict.issues.length}`) : 'skipped'}, $${totals.cost.toFixed(3)} [${totals.summary}]`);
  } catch {}
  try {
    q(`INSERT INTO usage_log (ts, day, user_id, user_name, channel_id, question, answer, tools, model, tokens_in, tokens_out, latency_ms, ok, route, tokens_cached, cost_usd, layers)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      Date.now(), localParts().ymd, userId, askerName, channel.id, privateReply ? '[private question]' : qText, privateReply ? '[private reply]' : text, JSON.stringify(res?.tools || []),
      res?.model || null, res?.usage?.in || 0, res?.usage?.out || 0, latency, ok,
      route?.kind || null, totals.cached, totals.cost, JSON.stringify({ route: route ? { kind: route.kind, why: route.why, effort: route.effort, tier: route.tier } : null, layers: layerState?.layers || [], verify: layerState?.verdict ? { ok: layerState.verdict.ok, issues: layerState.verdict.issues } : null }));
  } catch (e) { console.error(e.stack || e); }

  if (cfg.logChannelId) {
    try {
      const lc = await client.channels.fetch(cfg.logChannelId);
      await lc.send({
        content: `${askerName} (${mode}) tools=[${(res?.tools || []).join(',')}] tokens=${(res?.usage?.in || 0)}/${(res?.usage?.out || 0)} ${(latency / 1000).toFixed(1)}s${ok ? '' : ' ERROR'}`,
        allowedMentions: { parse: [] }, flags: FLAGS,
      });
    } catch {}
  }
}
