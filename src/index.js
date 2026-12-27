import { Client, GatewayIntentBits, Partials, Events, ChannelType, SnowflakeUtil, Status } from 'discord.js';
import { cfg, checkConfig } from './config.js';
import { db, q, getSetting, setSetting } from './db.js';
import { Indexer } from './indexer.js';
import { modeForChannel } from './access.js';
import { handleQuestion } from './answer.js';
import { handleInteraction } from './commands.js';
import { startScheduler, onSweepDone } from './scheduler.js';
import { refreshRoster, refreshRoles, upsertMember, removeMember } from './roster.js';
import { startMemory } from './memory.js';
import { startDocs } from './docs.js';
import { startProfiles } from './profiles.js';
import { bindClient, invalidatePlaces } from './place.js';
import { applyAutoRoles, startAutoRoleSweep, pendingHere, isOperator, GO_AHEAD } from './admin.js';
import { startPresence } from './presence.js';
import { startAdminPlus, handleComponent } from './admin-plus.js';
import { startLearning } from './learning.js';
import { closeOrphans, closeAll } from './browser.js';

checkConfig();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildScheduledEvents,
    GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildExpressions, GatewayIntentBits.GuildInvites],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.GuildMember, Partials.User],
  // Long waits (channel renames are capped at 2 per 10 min) fail fast instead of freezing an answer.
  rest: { rejectOnRateLimit: (r) => r.method !== 'GET' && Math.max(r.timeToReset || 0, r.retryAfter || 0, r.sublimitTimeout || 0) > 20_000 },
  allowedMentions: { parse: [], repliedUser: false },
});

bindClient(client);
const indexer = new Indexer(client);
indexer.attach();

client.once(Events.ClientReady, async (c) => {
  console.log(`[bot] logged in as ${c.user.tag} (${c.user.id})`);
  // Single-server bot: every handler ignores other guilds (modeForChannel checks GUILD_ID).
  const others = c.guilds.cache.filter((g) => g.id !== cfg.guildId).map((g) => g.name);
  if (others.length) console.warn(`[bot] also in other guilds (ignored): ${others.join(', ')}`);
  // Status: Elon's latest clean X post, or a teaser for a public club event in the 24 h before it starts.
  startPresence(c);
  // Live member/role roster: who holds which title, and mention ids for pings.
  await refreshRoster(c).catch((e) => console.error('[roster]', e.message));
  setInterval(() => refreshRoster(c).catch((e) => console.error('[roster]', e.message)), 6 * 3600_000).unref();
  startScheduler(c);
  startAutoRoleSweep(c);
  startAdminPlus(c);
  startMemory(); // semantic memory: first sync after 60 s, then every 5 min
  startDocs(); // Notion / Google Docs / Wispr notes linked in the server: first sync after 90 s, then every 3 h
  startProfiles(); // member profiles from their own messages: after 150 s, then every 12 h
  startLearning(c); // self-improvement from feedback in MTS and exec: after 240 s, then every 3 h
  closeOrphans().catch((e) => console.warn('[browser] orphan check:', e.message)); // browser sessions a restart left open
  // After every sweep: if MTS history exists but no briefing yet (e.g. access was just granted), build it.
  indexer.onSweep = () => onSweepDone(c);
  joinActiveThreads(c).catch((e) => console.warn('[threads]', e.message));
  checkAccess(c).catch(() => {}); // baseline of what it can read
  catchUp(c).catch((e) => console.error('[catchup]', e.message));
  await indexer.sweep();
});


function mentionsBot(msg) {
  if (msg.mentions.users.has(client.user.id)) return true;
  // People sometimes @ the bot's managed role instead of the bot user.
  return msg.mentions.roles.some((r) => r.tags?.botId === client.user.id);
}

// ---------- every message the bot answers goes through here ----------

// One answer per message, across processes: a deploy's catch-up and the live handler never both answer.
db.exec('CREATE TABLE IF NOT EXISTS handled_messages (id TEXT PRIMARY KEY, ts INTEGER)');
const claim = (id) => q('INSERT OR IGNORE INTO handled_messages (id, ts) VALUES (?, ?)').run(id, Date.now()).changes === 1;
setInterval(() => { try { q('DELETE FROM handled_messages WHERE ts < ?').run(Date.now() - 7 * 86400e3); } catch {} }, 6 * 3600e3).unref();

const inflight = new Set();
let draining = false;

// A thread message from someone it just answered there, with nobody else in between, continues that conversation
// ("ok now set them up" after the bot replied) even without an @. Threads only: main channels need an @ or a reply.
const ACK_ONLY = /^\s*(?:lol|lmao|lmfao|ok|okay|k|kk|thanks|thank you|thx|ty|tysm|nice|cool|bet|word|haha+|ha|w|great|perfect|got it|sounds good|sg|sgtm|[\p{Extended_Pictographic}\s]+)\W*$/iu;
async function continuesThread(msg) {
  if (!msg.channel?.isThread?.() || ACK_ONLY.test(msg.content || '')) return false;
  const prev = (await msg.channel.messages.fetch({ limit: 1, before: msg.id }).catch(() => null))?.first();
  if (!prev || prev.author?.id !== client.user.id) return false;
  if (msg.createdTimestamp - prev.createdTimestamp > 5 * 60_000) return false;
  return prev.mentions?.repliedUser?.id === msg.author.id;
}

async function triggerFor(msg, { live = true } = {}) {
  if (mentionsBot(msg)) return 'mention';
  if (msg.reference?.messageId) {
    const ref = await msg.fetchReference().catch(() => null);
    if (ref?.author?.id === client.user.id) return 'reply';
  }
  if (!live) return null;
  // A bare yes/no right after the bot asked for a go-ahead counts, even without an @mention
  // (in a staff channel an operator's "Yes" was ignored and the delete never ran).
  if (GO_AHEAD.test(msg.content || '') && pendingHere(msg.channelId).length && isOperator(msg.member)) return 'go-ahead';
  if (await continuesThread(msg)) return 'follow-up';
  return null;
}

// Threads and channels the client never cached (archived at startup, created while reconnecting) arrive as partial
// channels with no parent or permissions: load the real one before deciding anything.
async function resolveChannel(msg) {
  const ch = msg.channel;
  if (ch && !ch.partial && (!ch.isThread?.() || ch.parent)) return ch;
  return client.channels.fetch(msg.channelId, { force: true }).catch(() => null);
}

async function handleMessage(msg, { live = true } = {}) {
  if (draining) return; // the next process answers it (catch-up)
  if (msg.author.bot || !msg.guildId || msg.system) return; // no DMs, no bots
  if (msg.guildId !== cfg.guildId) return;
  const ch = await resolveChannel(msg);
  if (!ch || !modeForChannel(ch)) return;
  const why = await triggerFor(msg, { live });
  if (!why || !claim(msg.id)) return;
  const job = handleQuestion({ client, source: 'message', message: msg, question: msg.content })
    .catch((e) => console.error('[bot] answer', e));
  inflight.add(job);
  job.finally(() => inflight.delete(job));
  await job;
}

client.on(Events.MessageCreate, async (msg) => {
  try { await handleMessage(msg); } catch (e) { console.error('[bot] messageCreate', e); }
});

// After a restart or outage: answer @mentions and replies to the bot that came in while it was away and that
// nothing answered yet (deploys used to drop them, and one killed an answer halfway on Dec 9).
// only: limit it to these channel ids (and their threads), for a channel the bot was just given access to.
async function catchUp(c, { only = null } = {}) {
  if (!(cfg.catchupMinutes > 0)) return;
  const guild = c.guilds.cache.get(cfg.guildId);
  if (!guild) return;
  const lastAlive = Number(getSetting('last_alive') || 0);
  const floor = Date.now() - cfg.catchupMinutes * 60_000;
  const since = only || !lastAlive ? floor : Math.max(floor, lastAlive - 120_000);
  const after = SnowflakeUtil.generate({ timestamp: since }).toString();
  await guild.channels.fetchActiveThreads().catch(() => null);
  const inScope = (ch) => !only || only.has(ch.id) || only.has(ch.parentId);
  const places = [...guild.channels.cache.values()].filter((ch) => ch.isTextBased?.() && inScope(ch) && ch.lastMessageId && BigInt(ch.lastMessageId) > BigInt(after) && modeForChannel(ch));
  const todo = [];
  for (const ch of places) {
    const got = await ch.messages.fetch({ after, limit: 50 }).catch(() => null);
    if (!got?.size) continue;
    const msgs = [...got.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    for (const m of msgs) {
      if (m.author.bot || m.system) continue;
      if (msgs.some((b) => b.author.id === c.user.id && b.reference?.messageId === m.id)) continue; // already answered
      if (await triggerFor(m, { live: false })) todo.push(m);
    }
  }
  // Three "hi @Elon"s from one person in one thread get one answer: the latest.
  const latest = new Map();
  for (const m of todo.sort((a, b) => a.createdTimestamp - b.createdTimestamp)) latest.set(`${m.channelId}:${m.author.id}`, m);
  for (const m of todo) if (latest.get(`${m.channelId}:${m.author.id}`) !== m) claim(m.id);
  const run = [...latest.values()].slice(-8);
  if (run.length) console.log(`[catchup] answering ${run.length} ping(s) missed since ${new Date(since).toISOString()}`);
  for (const m of run) await handleMessage(m, { live: false }).catch((e) => console.error('[catchup]', e.message));
}

// Join public threads as they appear (and the active ones at startup), so every thread delivers its messages
// and shows the bot as a member. Private threads: only when someone adds or @s it.
async function joinThread(t) {
  try {
    if (!t?.isThread?.() || t.guildId !== cfg.guildId || t.joined || !t.joinable || t.archived) return;
    if (t.type === ChannelType.PrivateThread || !modeForChannel(t)) return;
    await t.join();
  } catch (e) { console.warn('[threads] join', t?.name, e.message); }
}
client.on(Events.ThreadCreate, (t) => { joinThread(t); });
client.on(Events.ThreadUpdate, (_o, t) => { if (!t.archived) joinThread(t); });
async function joinActiveThreads(c) {
  const guild = c.guilds.cache.get(cfg.guildId);
  const act = await guild?.channels.fetchActiveThreads().catch(() => null);
  let n = 0;
  for (const t of act?.threads?.values() || []) { if (!t.joined && t.type !== ChannelType.PrivateThread) { await joinThread(t); n++; await new Promise((r) => setTimeout(r, 400)); } }
  if (n) console.log(`[threads] joined ${n} active thread(s)`);
}

// Channels the bot can read, rechecked every minute and on every channel/role change. When it gains a channel
// (a category re-sync dropped it from #exec-channel on Dec 9 and an admin added it back), it indexes it right away,
// joins its threads and answers pings from the last CATCHUP_MINUTES that went unanswered while it was locked out.
let readable = null;
let accessTimer = null;
async function checkAccess(c) {
  const guild = c.guilds.cache.get(cfg.guildId);
  if (!guild || draining) return;
  await guild.channels.fetch().catch(() => null);
  const now = new Set([...guild.channels.cache.values()].filter((ch) => !ch.isThread?.() && ch.isTextBased?.() && modeForChannel(ch)).map((ch) => ch.id));
  const gained = readable ? [...now].filter((id) => !readable.has(id)) : [];
  const lost = readable ? [...readable].filter((id) => !now.has(id)) : [];
  readable = now;
  for (const id of lost) console.warn(`[access] lost #${guild.channels.cache.get(id)?.name || id}`);
  if (!gained.length) return;
  console.log(`[access] can now read ${gained.map((id) => `#${guild.channels.cache.get(id)?.name || id}`).join(', ')}`);
  for (const id of gained) { const ch = guild.channels.cache.get(id); await indexer.indexChannel(ch).catch((e) => console.warn('[access] index', e.message)); }
  await joinActiveThreads(c).catch(() => {});
  await catchUp(c, { only: new Set(gained) }).catch((e) => console.error('[catchup]', e.message));
}
const soonCheckAccess = () => { clearTimeout(accessTimer); accessTimer = setTimeout(() => checkAccess(client).catch((e) => console.warn('[access]', e.message)), 3000); };
for (const ev of [Events.ChannelCreate, Events.ChannelUpdate, Events.GuildRoleUpdate, Events.GuildMemberUpdate, Events.ThreadCreate]) client.on(ev, () => { if (client.isReady()) soonCheckAccess(); });
setInterval(() => { if (client.isReady()) checkAccess(client).catch((e) => console.warn('[access]', e.message)); }, 60_000).unref();

// Liveness: a heartbeat for catch-up, and a watchdog that exits (systemd restarts it) if the gateway stays down.
setInterval(() => { try { if (!draining && client.ws.status === Status.Ready) setSetting('last_alive', String(Date.now())); } catch {} }, 20_000).unref();
let downSince = null;
setInterval(() => {
  if (draining || client.ws.status === Status.Ready) { downSince = null; return; }
  downSince ??= Date.now();
  if (Date.now() - downSince > 4 * 60_000) { console.error('[watchdog] gateway not ready for 4 min; exiting so systemd restarts me'); process.exit(1); }
}, 30_000).unref();

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) await handleInteraction(interaction, { client, indexer });
    else if (interaction.isButton() || interaction.isStringSelectMenu()) await handleComponent(interaction);
  } catch (e) {
    console.error('[bot] interaction', e);
    const reply = { content: 'Something broke on my end. Try again in a minute.', ephemeral: true, allowedMentions: { parse: [] } };
    if (interaction.deferred || interaction.replied) interaction.followUp(reply).catch(() => {});
    else interaction.reply(reply).catch(() => {});
  }
});

const ours = (g) => g?.id === cfg.guildId;
const rosterSafe = (f) => (...a) => { try { f(...a); } catch (e) { console.error('[roster]', e.message); } };
client.on(Events.GuildMemberAdd, rosterSafe((m) => ours(m.guild) && upsertMember(m)));
client.on(Events.GuildMemberUpdate, rosterSafe((_o, m) => ours(m.guild) && upsertMember(m)));
// Auto-roles for new members (and for people who finish Discord's membership screening).
client.on(Events.GuildMemberAdd, (m) => { if (ours(m.guild)) applyAutoRoles(m).catch((e) => console.error('[auto-roles]', e.message)); });
client.on(Events.GuildMemberUpdate, (o, m) => { if (ours(m.guild) && o.pending && !m.pending) applyAutoRoles(m).catch((e) => console.error('[auto-roles]', e.message)); });
client.on(Events.GuildMemberRemove, rosterSafe((m) => ours(m.guild) && removeMember(m.id)));
// Permission changes move who can read what: recompute places on the next question.
for (const ev of [Events.ChannelUpdate, Events.ChannelCreate, Events.ChannelDelete, Events.GuildMemberUpdate, Events.GuildMemberAdd, Events.GuildMemberRemove, Events.GuildRoleUpdate, Events.GuildRoleCreate, Events.GuildRoleDelete, Events.ThreadMembersUpdate, Events.ThreadUpdate]) client.on(ev, () => invalidatePlaces());
for (const ev of [Events.GuildRoleCreate, Events.GuildRoleUpdate, Events.GuildRoleDelete]) {
  client.on(ev, rosterSafe((r) => ours(r.guild) && refreshRoles(r.guild)));
}

client.on(Events.Error, (e) => console.error('[discord]', e));
client.on(Events.ShardDisconnect, (ev) => console.warn('[discord] disconnected', ev?.code));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

// Deploys send SIGTERM: stop taking new pings (the next process catches them up), finish the answers in flight
// (up to 50 s; systemd allows 90), then go.
async function shutdown(sig) {
  if (draining) return;
  draining = true;
  try { setSetting('last_alive', String(Date.now())); } catch {}
  console.log(`[bot] ${sig}, finishing ${inflight.size} answer(s) in flight, then shutting down`);
  if (inflight.size) await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, 50_000))]);
  await closeAll().catch(() => {}); // browser sessions: close them rather than leave them to time out
  client.destroy().finally(() => { try { db.close(); } catch {} process.exit(0); });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

client.login(cfg.discordToken);
