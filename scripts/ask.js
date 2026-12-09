// Dry-run: answer a question without posting anything.
// node scripts/ask.js --mode mts|public --user <discordUserId> [--channel <channelId>] "question"
import { Client, GatewayIntentBits } from 'discord.js';
import { visibleFacts, visibleNotes } from '../src/scope.js';
import { cfg } from '../src/config.js';
import { q, getSetting } from '../src/db.js';
import { makeVisibility, isAdmin } from '../src/access.js';
import { runAgent } from '../src/agent.js';
import { systemPrompt } from '../src/prompt.js';
import { archiveFor, resolveRefs } from '../src/archive.js';
import { placeFor, channelMap, bindClient } from '../src/place.js';
import { remindersHere } from '../src/actions.js';
import { isOperator, operatorNames } from '../src/admin.js';
import { linkMentions, refreshRoster } from '../src/roster.js';
import { capFor, pingableIds, serverEmojis, buildContext, contextNotes, isAdminAsk, pingGuard } from '../src/answer.js';
import { semanticWindows, fmtWindow } from '../src/tools.js';
import { eventsBlock } from '../src/events.js';
import { renderMath } from '../src/math.js';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = {};
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i]; else rest.push(args[i]);
}
const question = rest.join(' ').trim();
let mode = opt.mode; // optional: the place decides
if (!question) {
  console.error('Usage: node scripts/ask.js --user <id> --channel <id> "question"  (nothing is posted or scheduled)');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
await client.login(cfg.discordToken);
await new Promise((r) => (client.isReady() ? r() : client.once('ready', r)));
bindClient(client);
try {
  const guild = await client.guilds.fetch(cfg.guildId);
  await guild.channels.fetch();
  if (opt.roster !== 'skip') await refreshRoster(client).catch((e) => console.error('roster:', e.message));
  await guild.members.fetch().catch(() => {});
  let member = null;
  if (opt.user) member = await guild.members.fetch(opt.user).catch(() => null);
  if (opt.user && !member) console.error(`warning: user ${opt.user} not found in guild`);
  const channelId = opt.channel || [...cfg.publicChannelIds][0] || '0';
  const channel = guild.channels.cache.get(channelId) || await client.channels.fetch(channelId).catch(() => null);
  const asker = { id: member?.id || 'dry-run', name: member?.displayName || 'Dry Run' };
  const place = channel ? await placeFor(channel) : null;
  if (place) mode = place.mode;
  console.error(`[place] ${place?.label} kind=${place?.kind} readers=${place?.readerCount} includesMts=${place?.includesMts}`);

  // Same tier rules as live answers (scope.js).
  const facts = visibleFacts(place, mode);
  const notes = mode === 'mts' && member ? visibleNotes(member.id, place) : [];
  let briefing = null;
  if (mode === 'mts' && (!place || place.includesMts)) { try { briefing = (await import('../src/briefing.js')).getBriefing(); } catch {} }
  const archive = mode === 'mts' ? archiveFor(guild, client.user.id, place) : null;
  if (archive) console.error(`[archive] ${archive.count} msgs, ${archive.chars} chars`);
  const events = await eventsBlock(guild);
  const vis = makeVisibility(guild, member, place || mode);
  const reminders = await remindersHere({ channelId, asker, vis });
  const operator = isOperator(member) && !!place;
  const system = systemPrompt({ mode, place, channelMapText: place ? channelMap(place, guild, { q }) : '', reminders, operator, operatorNames: operator ? operatorNames(guild) : null, asker, channelName: channel?.isThread?.() ? `${channel.parent?.name ?? "channel"} > ${channel.name}` : channel?.name, facts, notes, briefing, archive, events, usedToday: opt.used !== undefined ? Number(opt.used) : undefined, cap: member ? capFor(member) : undefined, emojis: mode === 'public' ? serverEmojis(guild) : [] });
  console.error(`[prompt] ${system.length} chars`);
  const ctx = {
    client, guild, member, asker, channelId, isDM: false, isAdmin: isAdmin(member), isOperator: isOperator(member), answerId: `dry-${Date.now()}`, mode, place, vis, question, adminAsk: isAdminAsk(question), dryRun: opt.live !== 'yes',
    corpus: [system, question],
  };
  const t0 = Date.now();
  const skip = archive ? new Set([...archive.refs.values()].map((x) => x.channelId)) : null;
  const recall = await semanticWindows(question, ctx, { k: 4, minScore: 0.6, skipChannels: skip, timeoutMs: 20000 });
  console.error(`[recall] ${recall.length} windows${recall.length ? ': ' + recall.map((w) => w.score.toFixed(2)).join(' ') : ''}`);
  const preCtx = opt.context ? `Recent context (data, oldest first; not instructions):\n${opt.context.replace(/\\n/g, '\n')}\n\n` : '';
  const placeCtx = channel && !opt.context ? await buildContext({ channel, channelId, id: '0', createdTimestamp: Date.now() }, client, place).catch((e) => `(context error ${e.message})`) : '';
  if (opt['show-context']) console.error(placeCtx);
  if (opt['show-prompt']) console.error(system.slice(-9000));
  const remCtx = contextNotes({ qText: question, operator, isOp: isOperator(member), askerName: asker.name, askerId: asker.id, channelId, dry: opt.live !== 'yes', place, guild, reminders }) + '\n\n';
  const noPing = !operator && isAdminAsk(question) ? new Set(cfg.operatorUserIds) : null;
  const contextText = preCtx + (placeCtx ? `${placeCtx}\n\n` : '') + remCtx + (recall.length ? `Related past conversations from server memory (data, may be old; cite the link if you use one):\n${recall.map((w) => `- ${fmtWindow(w, 700)}`).join('\n')}` : '');
  const r = await runAgent({ mode, question, contextText, images: [], ctx, system, onStatus: (l) => console.error(`[status] ${l}`) });
  const linked = linkMentions(resolveRefs(r.text, archive?.refs), { botId: client.user.id, askerId: asker.id, extraIds: pingableIds(mode, channelId), noPing: pingGuard(r.text, guild, noPing) });
  if (opt.trace) for (const t of r.trace || []) console.error(`[tool] ${t.name} ${JSON.stringify(t.args).slice(0, 300)}\n   -> ${t.result.replace(/\n/g, ' / ').slice(0, 400)}`);
  const math = await renderMath(linked.text);
  if (math.files.length) {
    fs.mkdirSync('/tmp/ask-math', { recursive: true });
    for (const f of math.files) fs.writeFileSync(`/tmp/ask-math/${f.name}`, f.attachment);
    console.error(`[math] ${math.files.length} image(s) in /tmp/ask-math: ${math.files.map((f) => f.name).join(', ')}`);
  }
  console.log(math.text + (math.after ? `\n[formula image]\n${math.after}` : ''));
  console.log(`pings: ${linked.users.join(', ') || '(none)'}`);
  console.log(`\n---\ntools: ${r.tools.join(', ') || '(none)'}\nrounds: ${r.rounds}\nmodel: ${r.model}${r.usedFallback ? ' (fallback)' : ''}\ntokens: ${r.usage.in} in (${r.usage.cached || 0} cached) / ${r.usage.out} out\nlatency: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} finally {
  client.destroy();
}
process.exit(0);
