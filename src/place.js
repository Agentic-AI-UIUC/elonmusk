import { PermissionFlagsBits as P, ChannelType } from 'discord.js';
import { cfg } from './config.js';
import { realNameFor } from './people.js';

// Where a question was asked, and exactly who can read it.
//
// The rule that keeps every answer leak-free: a source channel S may be used in place X only if
// everyone who can read X can also read S. Then nothing in the answer is news to anyone who sees it.
//   #general        -> audience is everyone        -> only channels @everyone can read
//   #team-chat      -> audience is the MTS role    -> MTS channels + public
//   #staff          -> audience is a few named people -> staff + MTS + public (when all of them are MTS)
//   a private thread -> its members                 -> the thread itself + what all of them can read
// Private threads are never a source anywhere except inside themselves.

const READ = P.ViewChannel | P.ReadMessageHistory;
const TTL = 90_000;
const cache = new Map(); // channelId -> { at, place }

let boundClient = null;
export function bindClient(client) { boundClient = client; }
export function liveGuild() { return boundClient?.guilds?.cache?.get(cfg.guildId) || null; }

const isText = (c) => c && !c.isThread?.() && c.type !== ChannelType.GuildCategory && (c.isTextBased?.() || c.type === ChannelType.GuildForum || c.type === ChannelType.GuildMedia);
export const baseOf = (c) => (c?.isThread?.() ? c.parent : c);

function memberCanRead(channel, member) {
  try { return !!channel.permissionsFor(member)?.has(READ); } catch { return false; }
}
function roleCanRead(channel, roleId) {
  const guild = channel.guild;
  const role = guild.roles.cache.get(roleId);
  if (!role) return false;
  let perms = guild.roles.everyone.permissions.bitfield | role.permissions.bitfield;
  if (perms & P.Administrator) return true;
  const ow = channel.permissionOverwrites?.cache;
  if (ow) {
    const ev = ow.get(guild.id);
    if (ev) perms = (perms & ~ev.deny.bitfield) | ev.allow.bitfield;
    if (roleId !== guild.id) {
      const o = ow.get(roleId);
      if (o) perms = (perms & ~o.deny.bitfield) | o.allow.bitfield;
    }
  }
  return (perms & READ) === READ;
}
export const everyoneCanRead = (c) => roleCanRead(c, c.guild.id);
export const mtsCanRead = (c) => !!cfg.mtsRoleId && roleCanRead(c, cfg.mtsRoleId);

// Discord admins read every channel, so they never narrow what a place may draw on. (Bot-config admins are not
// Discord admins: their real channel access still counts.)
const isAdminMember = (m) => !!m && !!m.permissions?.has(P.Administrator);
const humans = (guild) => [...guild.members.cache.values()].filter((m) => !m.user?.bot);
// Internal club channels: every text channel the public can't read, wherever it sits (the old rule, "channels in the
// MTS category", dropped #exec-channel from its own archive when it moved to another category on Dec 9).
const isClubChannel = (c) => !!c && isText(c) && !everyoneCanRead(c);
export const internalChannelIds = (guild) => [...(guild?.channels?.cache?.values() || [])].filter((c) => isClubChannel(c)).map((c) => c.id);

function nameOf(m) {
  const real = realNameFor?.(m.id);
  return real ? `${real.split(' ')[0]} (@${m.displayName})` : `@${m.displayName}`;
}

async function audienceOf(channel) {
  const guild = channel.guild;
  const base = baseOf(channel);
  const readers = humans(guild).filter((m) => memberCanRead(base, m));
  if (!channel.isThread?.() || channel.type !== ChannelType.PrivateThread) return { readers, threadMembers: null };
  // Private thread: the people added to it, plus anyone who can manage threads in the parent (mods see all).
  let ids = new Set();
  try { const tm = await channel.members.fetch(); ids = new Set([...tm.keys()]); } catch {}
  const out = readers.filter((m) => ids.has(m.id) || base.permissionsFor(m)?.has(P.ManageThreads));
  return { readers: out, threadMembers: ids };
}

// Non-thread channels every member of the audience can read.
function allowedSources(guild, { pub, mtsWide, readers }) {
  const out = new Set();
  const strict = readers.filter((m) => !isAdminMember(m)); // admins read everything; they never narrow the set
  for (const c of guild.channels.cache.values()) {
    if (!isText(c)) continue;
    if (pub) { if (everyoneCanRead(c)) out.add(c.id); continue; }
    if (mtsWide && !(everyoneCanRead(c) || mtsCanRead(c))) continue; // future MTS members must be able to read it too
    if (strict.every((m) => memberCanRead(c, m))) out.add(c.id);
  }
  return out;
}

export async function placeFor(channel, { fresh = false } = {}) {
  if (!channel?.guild) return null;
  const hit = cache.get(channel.id);
  if (!fresh && hit && Date.now() - hit.at < TTL) return hit.place;
  const guild = channel.guild;
  const base = baseOf(channel);
  if (!base) return null;
  const isThread = !!channel.isThread?.();
  const privateThread = isThread && channel.type === ChannelType.PrivateThread;
  const forum = isThread && (base.type === ChannelType.GuildForum || base.type === ChannelType.GuildMedia);
  const pub = everyoneCanRead(base) && !privateThread;
  const mtsWide = !pub && !privateThread && mtsCanRead(base);
  const { readers } = await audienceOf(channel);
  const allowed = allowedSources(guild, { pub, mtsWide, readers });
  allowed.add(base.id);

  // Named = people given access (or non-admins who can read); admins = Discord admins not explicitly added.
  const explicit = new Set([...(base.permissionOverwrites?.cache?.values() || [])].filter((o) => o.type === 1 && (o.allow.bitfield & P.ViewChannel)).map((o) => o.id));
  const admins = readers.filter((m) => isAdminMember(m) && !explicit.has(m.id));
  const named = readers.filter((m) => !isAdminMember(m) || explicit.has(m.id));
  const mtsIds = new Set(guild.roles.cache.get(cfg.mtsRoleId)?.members?.map((m) => m.id) || []);
  const clubAll = [...guild.channels.cache.values()].filter((c) => isText(c) && isClubChannel(c) && mtsCanRead(c)).map((c) => c.id);
  const includesMts = !pub && clubAll.every((id) => allowed.has(id));

  const kind = pub ? 'public' : mtsWide ? 'mts' : 'private';
  const label = isThread ? `${forum ? 'forum post' : privateThread ? 'private thread' : 'thread'} "${channel.name}" in #${base.name}` : `#${base.name}`;
  const category = base.parent?.name || null;

  const place = {
    channelId: channel.id, baseId: base.id, threadId: isThread ? channel.id : null, ownPrivateThreadId: privateThread ? channel.id : null,
    isThread, privateThread, forum, kind, public: pub, mode: pub ? 'public' : 'mts',
    name: channel.name, baseName: base.name, category, label, topic: base.topic || null,
    readerIds: new Set(readers.map((m) => m.id)), readerCount: readers.length,
    namedReaders: named.map((m) => ({ id: m.id, name: nameOf(m), mts: mtsIds.has(m.id) })),
    adminReaders: admins.map((m) => ({ id: m.id, name: nameOf(m) })),
    allowed, includesMts, archiveIds: new Set([...allowed].filter((id) => isClubChannel(guild.channels.cache.get(id)) && !everyoneCanRead(guild.channels.cache.get(id)))),
  };
  const me = guild.members.me;
  place.bot = {
    manageThreads: !!base.permissionsFor(me)?.has(P.ManageThreads),
    canPostHere: !!base.permissionsFor(me)?.has(isThread ? P.SendMessagesInThreads : P.SendMessages),
  };
  place.describe = () => describePlace(place, guild);
  cache.set(channel.id, { at: Date.now(), place });
  return place;
}

// Who can read a source channel, in words (for the channel map and archive headers).
export function audienceLabel(c) {
  if (!c) return 'unknown';
  if (everyoneCanRead(c)) return 'public';
  if (mtsCanRead(c)) return 'MTS';
  const named = humans(c.guild).filter((m) => !isAdminMember(m) && memberCanRead(c, m));
  return named.length <= 8 ? `private: ${named.map((m) => m.displayName).join(', ')} + admins` : `private: ${named.length} members + admins`;
}

function list(xs, max = 12) {
  if (xs.length <= max) return xs.join(', ');
  return `${xs.slice(0, max).join(', ')} and ${xs.length - max} more`;
}

function describePlace(p, guild) {
  const lines = [];
  lines.push(`You are in ${p.label}${p.category ? ` (category: ${p.category})` : ''}.`);
  if (p.public) {
    lines.push('Tier: PUBLIC (the bottom of three: public < MTS < exec/private). Everyone in the server can read this, including people who are not in MTS or the exec board.');
    lines.push('Draw only on public channels, public docs and the open web. Anything from MTS or private channels does not exist here.');
  } else if (p.kind === 'mts') {
    const extra = p.namedReaders.filter((r) => !r.mts);
    lines.push(`Tier: MTS (the middle of three: public < MTS < exec/private). Audience: the MTS team (every MTS member can read this${extra.length ? `, plus ${list(extra.map((r) => r.name))}` : ''}; admins too). It is NOT public and NOT the exec channel.`);
    lines.push('Draw on public channels, the MTS channels and docs shared in them. Private channels (like the exec channel) never come up here, even if you remember them.');
  } else {
    const ppl = p.namedReaders.map((r) => r.name);
    const adm = p.adminReaders.map((r) => r.name);
    lines.push(`Tier: ${/exec/i.test(p.baseName) ? 'EXEC' : 'PRIVATE'} (the top of three: public < MTS < exec/private; a level above MTS). Audience: only ${list(ppl, 20) || 'nobody besides admins'}${adm.length ? `, plus admins (${list(adm)})` : ''} can read this.${p.privateThread ? '' : ' Regular MTS members cannot see it.'}`);
    if (/exec/i.test(p.baseName)) lines.push(`#${p.baseName} is the exec board's private channel: club leadership talking logistics, recruiting, partners and who does what. Talk to them as the leadership team.`);
    lines.push(`Draw on this ${p.privateThread ? 'thread' : 'channel'}${p.includesMts ? ', the MTS channels' : ''}, public channels and docs shared in any of them. What is said here stays here: never repeat it in MTS channels, #general or a post to another channel unless the asker explicitly asks you to send that exact content. A post or reminder you send from here to a lower tier carries only the words they asked for, never extra context from this channel.`);
  }
  lines.push(`Your own access: you read the channels in the CHANNEL MAP below and every public thread in them. ${p.bot?.manageThreads ? 'You can also see private threads here.' : 'You do NOT see private threads unless someone adds you to one (your role lacks Manage Threads; a server admin can grant it). You are not in "all threads".'} You never see channels you weren't given access to.`);
  if (p.isThread) lines.push(`This is a ${p.privateThread ? 'private ' : ''}thread under #${p.baseName}. A question here is about the thread's topic unless it clearly isn't; the parent channel's recent messages are in the context for background.`);
  return lines.join('\n');
}

// Channels and active threads this place's audience can all read, grouped by audience, for the prompt.
export function channelMap(place, guild, { threadsPerChannel = 12, maxThreads = 90, q }) {
  if (!place || !guild) return '';
  const groups = { public: [], MTS: [], private: [] };
  const chans = [...place.allowed].map((id) => guild.channels.cache.get(id)).filter(Boolean)
    .sort((a, b) => (a.parent?.rawPosition ?? 0) - (b.parent?.rawPosition ?? 0) || a.rawPosition - b.rawPosition);
  let threadBudget = maxThreads;
  for (const c of chans) {
    const aud = audienceLabel(c);
    const key = aud === 'public' ? 'public' : aud === 'MTS' ? 'MTS' : 'private';
    let line = `#${c.name}${c.parent?.name ? ` (category: ${c.parent.name})` : ''}${c.id === place.baseId ? ' (YOU ARE HERE)' : ''}${key === 'private' ? ` (${aud})` : ''}`;
    if (key !== 'public' && q && threadBudget > 0) {
      const rows = q(`SELECT c.id, c.name, c.is_private, MAX(m.created_at) last FROM channels c LEFT JOIN messages m ON m.channel_id = c.id
                      WHERE c.parent_id = ? AND c.is_thread = 1 GROUP BY c.id ORDER BY last DESC LIMIT ?`).all(c.id, threadsPerChannel);
      const ts = rows.filter((r) => !r.is_private || r.id === place.ownPrivateThreadId).map((r) => `"${r.name}"${r.id === place.threadId ? ' (YOU ARE HERE)' : ''}`);
      threadBudget -= ts.length;
      if (ts.length) line += `\n    threads: ${ts.join(', ')}`;
    }
    groups[key].push(line);
  }
  const out = [];
  if (groups.private.length) out.push(`Private (only the people listed + admins):\n${groups.private.map((l) => `- ${l}`).join('\n')}`);
  if (groups.MTS.length) out.push(`MTS (every MTS member):\n${groups.MTS.map((l) => `- ${l}`).join('\n')}`);
  if (groups.public.length) out.push(`Public (everyone):\n${groups.public.map((l) => `- ${l}`).join('\n')}`);
  return out.join('\n');
}

export function invalidatePlaces() { cache.clear(); }
