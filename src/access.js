import { PermissionFlagsBits as P, ChannelType } from 'discord.js';
import { cfg } from './config.js';

// Two modes:
//  'mts'    - MTS category channels (and threads). Only MTS members (or admins) may ask.
//             Context = channels the asker can see AND the MTS role can see, so an answer posted
//             in an MTS channel never quotes a channel that MTS members can't open.
//  'public' - #general (and its threads). Anyone may ask. Context = channels @everyone can see.
// Anywhere else (other channels, DMs): the bot does not answer.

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

// Returns 'mts' | 'public' | null for the channel a question was asked in.
export function modeForChannel(channel) {
  if (!channel || channel.type === ChannelType.DM || channel.guildId !== cfg.guildId) return null;
  const base = baseChannel(channel);
  if (!base) return null;
  if (cfg.mtsChannelIds.has(base.id) || (base.parentId && cfg.mtsCategoryIds.has(base.parentId))) return 'mts';
  if (cfg.publicChannelIds.has(base.id)) return 'public';
  return null;
}

export function canAsk(mode, member) {
  if (!member) return false;
  if (mode === 'mts') return isMts(member);
  if (mode === 'public') return true;
  return false;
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
