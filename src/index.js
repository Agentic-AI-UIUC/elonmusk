import { Client, GatewayIntentBits, Partials, Events, ActivityType } from 'discord.js';
import { cfg, checkConfig } from './config.js';
import { db } from './db.js';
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
  // After every sweep: if MTS history exists but no briefing yet (e.g. access was just granted), build it.
  indexer.onSweep = () => onSweepDone(c);
  await indexer.sweep();
});


function mentionsBot(msg) {
  if (msg.mentions.users.has(client.user.id)) return true;
  // People sometimes @ the bot's managed role instead of the bot user.
  return msg.mentions.roles.some((r) => r.tags?.botId === client.user.id);
}

client.on(Events.MessageCreate, async (msg) => {
  try {
    if (msg.author.bot || !msg.guildId || msg.system) return; // no DMs, no bots
    if (!modeForChannel(msg.channel)) return;
    let trigger = mentionsBot(msg);
    if (!trigger && msg.reference?.messageId) {
      const ref = await msg.fetchReference().catch(() => null);
      trigger = ref?.author?.id === client.user.id;
    }
    // A bare yes/no right after the bot asked for a go-ahead counts, even without an @mention
    // (in a staff channel an operator's "Yes" was ignored and the delete never ran).
    if (!trigger && GO_AHEAD.test(msg.content || '') && pendingHere(msg.channelId).length && isOperator(msg.member)) trigger = true;
    if (!trigger) return;
    await handleQuestion({ client, source: 'message', message: msg, question: msg.content });
  } catch (e) {
    console.error('[bot] messageCreate', e);
  }
});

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
for (const ev of [Events.ChannelUpdate, Events.ChannelCreate, Events.ChannelDelete, Events.GuildMemberUpdate, Events.GuildRoleUpdate, Events.ThreadMembersUpdate]) client.on(ev, () => invalidatePlaces());
for (const ev of [Events.GuildRoleCreate, Events.GuildRoleUpdate, Events.GuildRoleDelete]) {
  client.on(ev, rosterSafe((r) => ours(r.guild) && refreshRoles(r.guild)));
}

client.on(Events.Error, (e) => console.error('[discord]', e));
client.on(Events.ShardDisconnect, (ev) => console.warn('[discord] disconnected', ev?.code));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

function shutdown(sig) {
  console.log(`[bot] ${sig}, shutting down`);
  client.destroy().finally(() => { try { db.close(); } catch {} process.exit(0); });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

client.login(cfg.discordToken);
