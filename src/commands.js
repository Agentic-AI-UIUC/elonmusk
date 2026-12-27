import * as chrono from 'chrono-node';
import { MessageFlags } from 'discord.js';
import { cfg } from './config.js';
import { q, getSetting, setSetting } from './db.js';
import { fmtTime, localParts, parseWhen, splitMessage, truncate, tzOffsetMinutes } from './util.js';
import { canAsk, getMember, isAdmin, modeForChannel } from './access.js';
import { handleQuestion } from './answer.js';
import { refreshBriefing, getBriefing } from './briefing.js';
import { COMMANDS } from './command-defs.js';
import { placeFor, requesterAllowed } from './place.js';
import { restrictedText } from './partnerships.js';
import { visibleFacts, tierOf } from './scope.js';

export { COMMANDS };

const NOPE = "I can't read this channel, so I can't answer here.";
const NO_MENTIONS = { parse: [] };
const EPH = MessageFlags.Ephemeral;
const MAX_PENDING = 15;

const say = (i, content) => i.reply({ content: truncate(content, 1990), flags: EPH, allowedMentions: NO_MENTIONS });

async function sayLong(i, text) {
  const parts = splitMessage(text, 1900);
  const send = (c, first) => (first && !i.deferred && !i.replied
    ? i.reply({ content: c, flags: EPH, allowedMentions: NO_MENTIONS })
    : i.deferred && first ? i.editReply({ content: c, allowedMentions: NO_MENTIONS })
      : i.followUp({ content: c, flags: EPH, allowedMentions: NO_MENTIONS }));
  for (const [n, p] of parts.entries()) await send(p, n === 0);
}

// Parse "tomorrow 9am" etc. relative to now in the bot's time zone. Returns epoch ms or null.
export function parseReminderTime(text, now = new Date()) {
  const d = chrono.parseDate(text, { instant: now, timezone: tzOffsetMinutes(now) }, { forwardDate: true });
  return d ? d.getTime() : null;
}

const cost = (tin, tout) => (tin * 1.25 + tout * 2.5) / 1e6;
const money = (n) => `$${n.toFixed(n < 1 ? 3 : 2)}`;

async function botCommand(i, { client, indexer }) {
  const sub = i.options.getSubcommand();
  const today = localParts().ymd;
  if (sub === 'status') {
    const msgs = q('SELECT COUNT(*) n FROM messages').get().n;
    const chans = q('SELECT COUNT(*) n FROM channels').get().n;
    const upd = Number(getSetting('mts_briefing_updated_at', 0));
    const b = getBriefing();
    const u = q('SELECT COUNT(*) n, COALESCE(SUM(tokens_in),0) tin, COALESCE(SUM(tokens_out),0) tout FROM usage_log WHERE day = ?').get(today);
    const digest = getSetting('digest_channel_id');
    return say(i, [
      `Paused: ${getSetting('paused') === '1' ? 'yes' : 'no'}`,
      `Indexer: ${indexer?.stats?.messages ?? '?'} messages this run, ${indexer?.stats?.channels ?? '?'} channels, last sweep ${indexer?.stats?.lastSweep ? fmtTime(indexer.stats.lastSweep) : 'never'}`,
      `Database: ${msgs} messages, ${chans} channels`,
      `Briefing: ${b ? `${b.length} chars, updated ${upd ? fmtTime(upd) : '?'}, covers through ${fmtTime(Number(getSetting('mts_briefing_through', 0)))}` : 'none yet'}`,
      `Digest channel: ${digest ? `<#${digest}>` : 'off'}`,
      `Today (${today}): ${u.n} questions, ${u.tin} in / ${u.tout} out tokens, about ${money(cost(u.tin, u.tout))}`,
    ].join('\n'));
  }
  if (sub === 'usage') {
    const from = localParts(new Date(Date.now() - 6 * 86400e3)).ymd;
    const fmtRows = (rows) => rows.map((r) => `- ${r.user_name || r.user_id}: ${r.n} q, ${r.tin}/${r.tout} tok, ${money(cost(r.tin, r.tout))}`).join('\n') || '- none';
    const sql = (where) => `SELECT user_id, MAX(user_name) user_name, COUNT(*) n, SUM(tokens_in) tin, SUM(tokens_out) tout FROM usage_log WHERE ${where} GROUP BY user_id ORDER BY n DESC LIMIT 25`;
    const t = q(sql('day = ?')).all(today);
    const w = q(sql('day >= ?')).all(from);
    const tot = (rows) => rows.reduce((a, r) => ({ n: a.n + r.n, tin: a.tin + r.tin, tout: a.tout + r.tout }), { n: 0, tin: 0, tout: 0 });
    const tt = tot(t); const wt = tot(w);
    return sayLong(i, `Today (${today}): ${tt.n} questions, ${tt.tin}/${tt.tout} tokens, about ${money(cost(tt.tin, tt.tout))}\n${fmtRows(t)}\n\nLast 7 days (since ${from}): ${wt.n} questions, ${wt.tin}/${wt.tout} tokens, about ${money(cost(wt.tin, wt.tout))}\n${fmtRows(w)}\n\nCost estimate: $1.25/M input, $2.50/M output.`);
  }
  if (sub === 'reset-limits') {
    setSetting('limits_reset_at', String(Date.now()));
    return say(i, `Limits reset. Everyone gets a fresh ${cfg.perUserDailyLimit} questions in MTS and ${cfg.publicPerUserDailyLimit} in #general for the rest of today.`);
  }
  if (sub === 'pause') { setSetting('paused', '1'); return say(i, 'Paused. I will not answer questions until /bot resume.'); }
  if (sub === 'resume') { setSetting('paused', null); return say(i, 'Resumed.'); }
  if (sub === 'digest') {
    const ch = i.options.getChannel('channel', true);
    setSetting('digest_channel_id', ch.id);
    return say(i, `Weekly digest will post in <#${ch.id}> on the configured weekday.`);
  }
  if (sub === 'digest-off') { setSetting('digest_channel_id', null); return say(i, 'Weekly digest is off.'); }
  if (sub === 'reindex') {
    indexer.sweep().catch((e) => console.error('[commands] reindex failed', e));
    return say(i, 'Reindex started in the background.');
  }
  if (sub === 'briefing-refresh') {
    await i.deferReply({ flags: EPH });
    try {
      const r = await refreshBriefing({ client, full: true });
      return i.editReply({ content: r.updated ? `Briefing rebuilt: ${r.chars} chars.` : `Briefing not updated (${r.skipped || 'no MTS messages indexed yet'}). Current length: ${r.chars} chars.`, allowedMentions: NO_MENTIONS });
    } catch (e) {
      console.error('[commands] briefing-refresh failed', e);
      return i.editReply({ content: `Briefing refresh failed: ${truncate(e.message, 300)}`, allowedMentions: NO_MENTIONS });
    }
  }
  if (sub === 'briefing-show') {
    const place = await placeFor(i.channel, { fresh: true });
    if (!place?.includesMts || !requesterAllowed(place, await getMember(client, i.user.id))) return say(i, 'The team briefing is unavailable here.');
    const b = getBriefing();
    if (!b) return say(i, 'No briefing yet.');
    await i.deferReply({ flags: EPH });
    return sayLong(i, b);
  }
}

async function remind(i, member) {
  const when = i.options.getString('when', true);
  const what = i.options.getString('what', true).trim();
  const destination = await placeFor(i.channel, { fresh: true });
  if (!requesterAllowed(destination, member) || restrictedText(what, destination.exec ? null : destination, 'club reminder')) return say(i, 'That reminder cannot be posted here.');
  const due = parseReminderTime(when);
  if (!due) return say(i, `I couldn't read "${when}" as a time. Try "tomorrow 9am" or "in 2 hours".`);
  if (due <= Date.now() + 5000) return say(i, `That time (${fmtTime(due)}) is in the past.`);
  if (due > Date.now() + 366 * 86400e3) return say(i, 'That is more than a year out. Pick something closer.');
  if (!what) return say(i, 'What should I remind you about?');
  const pending = q("SELECT COUNT(*) n FROM commitments WHERE created_by = ? AND status IN ('pending','sending')").get(i.user.id).n;
  if (pending >= MAX_PENDING) return say(i, `You already have ${MAX_PENDING} pending reminders. Cancel one with /unremind.`);
  const r = q('INSERT INTO commitments (created_by, created_by_name, channel_id, due_at, text, created_at) VALUES (?,?,?,?,?,?)')
    .run(i.user.id, member?.displayName || i.user.username, i.channelId, due, what, Date.now());
  return say(i, `Reminder #${r.lastInsertRowid} set for ${fmtTime(due, true)} in this channel. Cancel with /unremind id:${r.lastInsertRowid}.`);
}

async function fact(i, member, mode) {
  const sub = i.options.getSubcommand();
  if (sub === 'list') {
    const place = await placeFor(i.channel, { fresh: true });
    if (!requesterAllowed(place, member)) return say(i, 'I could not verify access.');
    const rows = visibleFacts(place, mode);
    if (!rows.length) return say(i, 'No facts stored.');
    await i.deferReply({ flags: EPH });
    return sayLong(i, rows.map((r) => `- ${r.key}${mode === 'mts' ? ` [${r.scope}]` : ''}: ${r.value}`).join('\n'));
  }
  if (!isAdmin(member)) return say(i, 'Only admins can change facts.');
  const key = i.options.getString('key', true).trim().toLowerCase();
  if (sub === 'set') {
    const value = i.options.getString('value', true).trim();
    // Default scope is the tier of the channel it's set in: a fact set in exec stays in exec.
    const place = await placeFor(i.channel).catch(() => null);
    if (!requesterAllowed(place, member)) return say(i, 'I could not verify access.');
    const scope = i.options.getString('scope') || tierOf(place);
    if ((place.exec && scope !== 'private') || (place.team && scope === 'public') || (place.privateThread && scope !== 'private')) return say(i, 'This fact must stay in its original audience.');
    q(`INSERT INTO facts (key, value, set_by, updated_at, scope, source_channel_id) VALUES (?,?,?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_by = excluded.set_by, updated_at = excluded.updated_at, scope = excluded.scope, source_channel_id = excluded.source_channel_id`)
      .run(key, value, i.user.id, Date.now(), scope, place.privateThread ? i.channelId : place.baseId);
    return say(i, `Saved fact "${key}" (scope ${scope}).`);
  }
  const r = q('DELETE FROM facts WHERE key = ?').run(key);
  return say(i, r.changes ? `Deleted fact "${key}".` : `No fact named "${key}".`);
}

export async function handleInteraction(interaction, { client, indexer }) {
  if (!interaction.isChatInputCommand()) return;
  try {
    const name = interaction.commandName;
    const inGuild = interaction.inGuild() && interaction.guildId === cfg.guildId;
    const member = inGuild ? await getMember(client, interaction.user.id) : null;

    if (name === 'bot') {
      if (!inGuild || !isAdmin(member)) return say(interaction, inGuild ? 'Admins only.' : NOPE);
      return await botCommand(interaction, { client, indexer });
    }

    const mode = inGuild ? modeForChannel(interaction.channel) : null;
    if (!mode) return await say(interaction, NOPE);
    if (!canAsk(mode, member, interaction.channel)) return await say(interaction, "You can't read this channel, so I can't answer for you here.");

    switch (name) {
      case 'ask':
        return await handleQuestion({ client, source: 'interaction', interaction, question: interaction.options.getString('question', true) });
      case 'catchup': {
        const ch = interaction.options.getChannel('channel');
        const since = (interaction.options.getString('since') || '7d').trim();
        const target = ch ? `<#${ch.id}>` : 'this channel';
        const sinceIso = parseWhen(since) ? since : '7d';
        const question = `Catch me up on ${target} since ${sinceIso}. Use read_channel and get_summaries. Lead with what changed, then decisions, open items and dates, with links.`;
        return await handleQuestion({ client, source: 'interaction', interaction, question });
      }
      case 'remind': return await remind(interaction, member);
      case 'reminders': {
        const rows = q("SELECT * FROM commitments WHERE created_by = ? AND status IN ('pending','sending') ORDER BY due_at").all(interaction.user.id);
        if (!rows.length) return await say(interaction, 'You have no pending reminders.');
        return await say(interaction, rows.map((r) => `#${r.id} ${fmtTime(r.due_at)} in <#${r.channel_id}>: ${truncate(r.text, 120)}`).join('\n'));
      }
      case 'unremind': {
        const id = interaction.options.getInteger('id', true);
        const row = q('SELECT * FROM commitments WHERE id = ?').get(id);
        if (!row || row.status !== 'pending') return await say(interaction, `No pending reminder #${id}.`);
        if (row.created_by !== interaction.user.id && !isAdmin(member)) return await say(interaction, 'That reminder is not yours.');
        q("UPDATE commitments SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
        return await say(interaction, `Cancelled reminder #${id}.`);
      }
      case 'fact': return await fact(interaction, member, mode);
      case 'forget': {
        const r = q('DELETE FROM user_notes WHERE user_id = ?').run(interaction.user.id);
        return await say(interaction, r.changes ? `Forgot ${r.changes} note${r.changes === 1 ? '' : 's'} about you.` : 'I had no notes about you.');
      }
      default: return await say(interaction, 'Unknown command.');
    }
  } catch (e) {
    console.error('[commands] error', e);
    const msg = { content: 'Something went wrong with that command.', flags: EPH, allowedMentions: NO_MENTIONS };
    try { if (interaction.deferred || interaction.replied) await interaction.followUp(msg); else await interaction.reply(msg); } catch { /* gone */ }
  }
}
