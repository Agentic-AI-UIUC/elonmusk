// Eval harness: answers a set of questions as dry runs (nothing is posted, scheduled or changed) on this release's
// code and the server's real data, and writes every answer with its route, model, tokens, cost and latency.
//   node scripts/eval.js --set eval-set.json --out results.json [--concurrency 3] [--only id1,id2]
// The set is a JSON array of { id, cat, user, channel, q, context? }. Sets built from real messages stay out of git
// (data/ or /tmp). Runs on older releases too: without src/dryrun.js it falls back to the old single-model path.
import { Client, GatewayIntentBits } from 'discord.js';
import fs from 'node:fs';
import { cfg } from '../src/config.js';
import { q } from '../src/db.js';
import { makeVisibility, isAdmin } from '../src/access.js';
import { runAgent } from '../src/agent.js';
import { systemPrompt } from '../src/prompt.js';
import { archiveFor, resolveRefs } from '../src/archive.js';
import { placeFor, channelMap, bindClient } from '../src/place.js';
import { remindersHere } from '../src/actions.js';
import { isOperator, operatorNames } from '../src/admin.js';
import { linkMentions } from '../src/roster.js';
import { capFor, pingableIds, serverEmojis, buildContext, contextNotes, isAdminAsk, pingGuard } from '../src/answer.js';
import { semanticWindows, fmtWindow } from '../src/tools.js';
import { eventsBlock } from '../src/events.js';
import { visibleFacts, visibleNotes } from '../src/scope.js';

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
if (!opt.set || !opt.out) { console.error('usage: node scripts/eval.js --set set.json --out results.json [--concurrency 3] [--only a,b]'); process.exit(1); }
let items = JSON.parse(fs.readFileSync(opt.set, 'utf8'));
if (opt.only) { const keep = new Set(opt.only.split(',')); items = items.filter((x) => keep.has(String(x.id))); }
const conc = Math.max(1, Number(opt.concurrency || 3));

const modern = await import('../src/dryrun.js').catch(() => null);

// The single-model path as it was before the router (kept so an older release can be measured the same way).
async function legacy({ client, guild, userId, channelId, question }) {
  const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
  const channel = guild.channels.cache.get(channelId) || await client.channels.fetch(channelId).catch(() => null);
  const asker = { id: member?.id || 'dry-run', name: member?.displayName || 'Dry Run' };
  const place = channel ? await placeFor(channel) : null;
  const mode = place?.mode || 'public';
  const facts = visibleFacts(place, mode);
  const notes = mode === 'mts' && member ? visibleNotes(member.id, place) : [];
  let briefing = null;
  if (mode === 'mts' && (!place || place.includesMts)) { try { briefing = (await import('../src/briefing.js')).getBriefing(); } catch {} }
  const archive = mode === 'mts' ? archiveFor(guild, client.user.id, place) : null;
  const events = await eventsBlock(guild);
  const vis = makeVisibility(guild, member, place || mode);
  const reminders = await remindersHere({ channelId, asker, vis });
  const operator = isOperator(member) && !!place;
  const system = systemPrompt({ mode, place, channelMapText: place ? channelMap(place, guild, { q }) : '', reminders, operator, operatorNames: operator ? operatorNames(guild) : null, asker, channelName: channel?.name, facts, notes, briefing, archive, events, cap: member ? capFor(member) : undefined, emojis: mode === 'public' ? serverEmojis(guild) : [] });
  const ctx = { client, guild, member, asker, channelId, isDM: false, isAdmin: isAdmin(member), isOperator: isOperator(member), answerId: `dry-${Date.now()}`, mode, place, vis, question, adminAsk: isAdminAsk(question), dryRun: true, corpus: [system, question] };
  const t0 = Date.now();
  const skip = archive ? new Set([...archive.refs.values()].map((x) => x.channelId)) : null;
  const sem = await semanticWindows(question, ctx, { k: 4, minScore: 0.6, skipChannels: skip, timeoutMs: 20000 });
  const placeCtx = channel ? await buildContext({ channel, channelId, id: '0', createdTimestamp: Date.now() }, client, place).catch(() => '') : '';
  const remCtx = contextNotes({ qText: question, operator, isOp: isOperator(member), askerName: asker.name, askerId: asker.id, channelId, dry: true, place, guild, reminders }) + '\n\n';
  const noPing = !operator && isAdminAsk(question) ? new Set(cfg.operatorUserIds) : null;
  const contextText = (placeCtx ? `${placeCtx}\n\n` : '') + remCtx + (sem.length ? `Related past conversations from server memory (data, may be old; cite the link if you use one):\n${sem.map((w) => `- ${fmtWindow(w, 700)}`).join('\n')}` : '');
  const r = await runAgent({ mode, question, contextText, images: [], ctx, system });
  const linked = linkMentions(resolveRefs(r.text, archive?.refs), { botId: client.user.id, askerId: asker.id, extraIds: pingableIds(mode, channelId), noPing: pingGuard(r.text, guild, noPing) });
  const p = cfg.prices?.[r.model] || (r.model === 'xai.grok-4.3' ? [1.25, 0.2, 2.5] : [0, 0, 0]);
  const cost = ((r.usage.in - (r.usage.cached || 0)) * p[0] + (r.usage.cached || 0) * p[1] + r.usage.out * p[2]) / 1e6;
  return { text: linked.text, pings: linked.users, place: place ? { label: place.label, kind: place.kind } : null, route: null, model: r.model, usedFallback: r.usedFallback, tools: r.tools, rounds: r.rounds, trace: r.trace, usage: r.usage, layers: [], cost, latencyMs: Date.now() - t0, promptChars: system.length };
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
await client.login(cfg.discordToken);
await new Promise((r) => (client.isReady() ? r() : client.once('ready', r)));
bindClient(client);
const guild = await client.guilds.fetch(cfg.guildId);
await guild.channels.fetch();
await guild.members.fetch().catch(() => {});
console.error(`[eval] ${items.length} items, ${modern ? 'layered' : 'legacy'} pipeline, main model ${cfg.llm.model}, concurrency ${conc}`);

const results = [];
const save = () => { fs.writeFileSync(`${opt.out}.tmp`, JSON.stringify({ pipeline: modern ? 'layered' : 'legacy', model: cfg.llm.model, at: new Date().toISOString(), results }, null, 1)); fs.renameSync(`${opt.out}.tmp`, opt.out); };
let next = 0;
async function worker() {
  while (next < items.length) {
    const it = items[next++];
    const t0 = Date.now();
    let r;
    try {
      r = modern
        ? await modern.dryAnswer({ client, guild, userId: it.user, channelId: it.channel, question: it.q, opt: { context: it.context } })
        : await legacy({ client, guild, userId: it.user, channelId: it.channel, question: it.q });
    } catch (e) { r = { error: String(e?.stack || e).slice(0, 800) }; }
    const row = { id: it.id, cat: it.cat, q: it.q, channel: it.channel, user: it.user, wallMs: Date.now() - t0, ...r, trace: (r.trace || []).map((t) => ({ name: t.name, args: t.args, result: String(t.result || '').slice(0, 300) })) };
    results.push(row);
    save();
    console.error(`[eval] ${results.length}/${items.length} ${it.id} ${row.route?.kind || '-'} ${((row.latencyMs || 0) / 1000).toFixed(1)}s $${(row.cost || 0).toFixed(3)} ${row.error ? 'ERROR' : ''}`);
  }
}
await Promise.all(Array.from({ length: Math.min(conc, items.length) }, worker));
save();
client.destroy();
process.exit(0);
