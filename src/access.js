import { PermissionFlagsBits as P, ChannelType } from 'discord.js';
import { cfg } from './config.js';
import { everyoneCanRead } from './place.js';

// Where the bot answers: every channel, thread, forum post and voice-channel chat in the server it can read,
// wherever it sits. The tier comes from who can read the place (place.js), never from a category list, so new
// channels and channels moved between categories just work (#exec-channel moving out of the old MTS category
// on Dec 9 silenced the bot there for good under the old category rule).
//  'public' - @everyone can read it (and it isn't a private thread). Anyone may ask. Public context only.
//  'mts'    - anything internal: MTS-wide channels, the exec channel, private channels and private threads.
//             Anyone who can read it may ask; what an answer draws on is scoped to that place's audience.
// null: DMs, other servers, IGNORE_CHANNEL_IDS, or a place the bot itself can't read.

export function getGuild(client) {
  return client.guilds.cache.get(cfg.guildId);
}

export async function getMember(client, userId) {
  const guild = getGuild(client);
  if (!guild) return null;
  return guild.members.fetch(userId).catch(() => null);
}

export function isAdmin(member) {
  if (!member) return false;
  if (cfg.adminUserIds.has(member.id)) return true;
  if (member.permissions?.has(P.ManageGuild)) return true;
  return [...cfg.adminRoleIds].some((r) => member.roles.cache.has(r));
}

export function isMts(member) {
  return !!member && (member.roles.cache.has(cfg.mtsRoleId) || isAdmin(member));
}

function baseChannel(channel) {
  return channel?.isThread?.() ? channel.parent : channel;
}

const TEXTISH = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia]);

// Returns 'mts' | 'public' | null for the channel a question was asked in.
export function modeForChannel(channel) {
  if (!channel || channel.type === ChannelType.DM || channel.guildId !== cfg.guildId) return null;
  const base = baseChannel(channel);
  if (!base || !TEXTISH.has(base.type)) return null;
  if (cfg.ignoreChannelIds.has(base.id) || cfg.ignoreChannelIds.has(channel.id)) return null;
  const me = channel.guild?.members?.me;
  try { if (me && !base.permissionsFor(me)?.has(P.ViewChannel)) return null; } catch { return null; }
  const privateThread = channel.type === ChannelType.PrivateThread;
  try { if (!privateThread && everyoneCanRead(base)) return 'public'; } catch { return null; }
  return 'mts';
}

// Public places: anyone. Internal places: MTS members, plus anyone who can read the channel (they already see it;
// the answer only draws on what everyone reading the place can read).
export function canAsk(mode, member, channel = null) {
  if (!member) return false;
  if (mode === 'public') return true;
  if (mode !== 'mts') return false;
  if (isMts(member)) return true;
  const base = baseChannel(channel);
  try { return !!base?.permissionsFor?.(member)?.has(P.ViewChannel | P.ReadMessageHistory); } catch { return false; }
}

// Permissions of a hypothetical member holding exactly @everyone + roleIds, in a non-thread channel.
function audiencePermissions(channel, roleIds) {
  const guild = channel.guild;
  let perms = guild.roles.everyone.permissions.bitfield;
  for (const id of roleIds) perms |= guild.roles.cache.get(id)?.permissions.bitfield ?? 0n;
  if (perms & P.Administrator) return -1n; // everything
  const ow = channel.permissionOverwrites?.cache;
  if (ow) {
    const ev = ow.get(guild.id);
    if (ev) perms = (perms & ~ev.deny.bitfield) | ev.allow.bitfield;
    let allow = 0n, deny = 0n;
    for (const id of roleIds) { const o = ow.get(id); if (o) { allow |= o.allow.bitfield; deny |= o.deny.bitfield; } }
    perms = (perms & ~deny) | allow;
  }
  return perms;
}

const has = (perms, flag) => perms === -1n || (perms & flag) === flag;
const READ = P.ViewChannel | P.ReadMessageHistory;

export function audienceRoles(mode) {
  return mode === 'mts' ? [cfg.mtsRoleId] : [];
}

// Channel ids (non-thread) readable by the audience of a mode.
export function audienceChannels(guild, mode) {
  const roles = audienceRoles(mode);
  const out = new Set();
  for (const c of guild.channels.cache.values()) {
    if (c.isThread() || c.type === ChannelType.GuildCategory) continue;
    if (has(audiencePermissions(c, roles), READ)) out.add(c.id);
  }
  return out;
}

// What a given answer may draw on. Search results and reads go through this.
// With a place (see place.js): sources every reader of that place can read, and private threads only
// inside themselves. With a bare mode string (legacy callers): the old role-based audiences.
export function makeVisibility(guild, member, placeOrMode) {
  const place = typeof placeOrMode === 'object' && placeOrMode ? placeOrMode : null;
  const mode = place ? place.mode : placeOrMode;
  const visible = new Set();
  if (place) {
    for (const id of place.allowed) {
      const c = guild.channels.cache.get(id);
      const p = member && c ? c.permissionsFor(member) : null;
      if (place.public || (p?.has(P.ViewChannel) && p.has(P.ReadMessageHistory))) visible.add(id);
    }
  } else {
    const audience = audienceChannels(guild, mode);
    for (const c of guild.channels.cache.values()) {
      if (c.isThread() || !audience.has(c.id)) continue;
      const p = member ? c.permissionsFor(member) : null;
      if (mode === 'public' || (p?.has(P.ViewChannel) && p.has(P.ReadMessageHistory))) visible.add(c.id);
    }
  }
  const ownThread = place?.ownPrivateThreadId || null;

  function canSeeThread(threadId, parentId, isPrivate) {
    if (isPrivate) return threadId === ownThread; // a private thread is only ever a source inside itself
    return visible.has(parentId);
  }

  return {
    mode,
    place,
    visible,
    async canSeeRow(row) {
      if (!row.parent_id) return visible.has(row.channel_id);
      return canSeeThread(row.channel_id, row.parent_id, !!row.thread_private);
    },
    async canSeeChannelId(id, channelsRow) {
      if (!channelsRow || !channelsRow.is_thread) return visible.has(id);
      return canSeeThread(id, channelsRow.parent_id, !!channelsRow.is_private);
    },
  };
}
