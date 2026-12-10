import { ChannelType, MessageType, PermissionFlagsBits as P } from 'discord.js';
import { cfg } from './config.js';
import { q, upsertMessage, upsertChannel, deleteMessage } from './db.js';
import { messageText, sleep } from './util.js';

const MESSAGE_PARENTS = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice]);
const THREAD_PARENTS = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia]);
const KEEP_TYPES = new Set([MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand]);

const maxId = (ids) => ids.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a));
const minId = (ids) => ids.reduce((a, b) => (BigInt(b) < BigInt(a) ? b : a));

export class Indexer {
  constructor(client) {
    this.client = client;
    this.names = new Map(); // author id -> server display name
    this.running = false;
    this.sweepTimer = null;
    this.stats = { channels: 0, messages: 0, lastSweep: null };
  }

  get guild() { return this.client.guilds.cache.get(cfg.guildId); }

  canRead(ch) {
    const me = this.guild?.members.me;
    const p = me && ch.permissionsFor(me);
    return !!p?.has(P.ViewChannel) && p.has(P.ReadMessageHistory);
  }

  async nameFor(user) {
    if (!user) return 'unknown';
    if (this.names.has(user.id)) return this.names.get(user.id);
    let name = user.globalName || user.username;
    if (!user.bot) {
      const m = await this.guild?.members.fetch(user.id).catch(() => null);
      if (m?.displayName) name = m.displayName;
    }
    this.names.set(user.id, name);
    return name;
  }

  channelRow(ch) {
    const isThread = ch.isThread();
    return {
      id: ch.id, name: ch.name, type: ch.type, parent_id: ch.parentId ?? null,
      is_thread: isThread, is_private: ch.type === ChannelType.PrivateThread,
    };
  }

  async rowFromMessage(msg) {
    const ch = msg.channel;
    const isThread = ch.isThread?.();
    return {
      id: msg.id,
      channel_id: ch.id,
      parent_id: isThread ? ch.parentId : null,
      thread_private: isThread && ch.type === ChannelType.PrivateThread,
      channel_name: isThread ? `${ch.parent?.name ?? '?'} > ${ch.name}` : ch.name,
      author_id: msg.author?.id,
      author_name: msg.member?.displayName || await this.nameFor(msg.author),
      author_bot: !!msg.author?.bot,
      created_at: msg.createdTimestamp,
      edited_at: msg.editedTimestamp,
      content: messageText(msg),
      reply_to: msg.reference?.messageId ?? null,
      pinned: msg.pinned,
    };
  }

  async store(msg) {
    if (!msg.guildId || msg.guildId !== cfg.guildId) return;
    if (!KEEP_TYPES.has(msg.type)) return;
    const row = await this.rowFromMessage(msg);
    if (!row.content.trim()) return;
    upsertMessage(row);
    this.stats.messages++;
  }

  async indexChannel(ch) {
    if (!this.canRead(ch)) return 0;
    upsertChannel(this.channelRow(ch));
    let count = 0;

    // 1) Forward catch-up from the newest stored message.
    const newest = q('SELECT id FROM messages WHERE channel_id = ? ORDER BY created_at DESC LIMIT 1').get(ch.id);
    if (newest) {
      let after = newest.id;
      for (;;) {
        const batch = await ch.messages.fetch({ limit: 100, after, cache: false }).catch(() => null);
        if (!batch?.size) break;
        for (const m of batch.values()) { await this.store(m); count++; }
        after = maxId([...batch.keys()]);
        if (batch.size < 100) break;
      }
    }

    // 2) Backfill history once.
    const crow = q('SELECT backfill_done FROM channels WHERE id = ?').get(ch.id);
    if (!crow?.backfill_done) {
      const oldest = q('SELECT id FROM messages WHERE channel_id = ? ORDER BY created_at ASC LIMIT 1').get(ch.id);
      let before = oldest?.id;
      for (;;) {
        const batch = await ch.messages.fetch({ limit: 100, ...(before ? { before } : {}), cache: false }).catch((e) => {
          console.warn(`[indexer] fetch failed in ${ch.name}: ${e.message}`);
          return null;
        });
        if (batch === null) return count; // retry next sweep
        for (const m of batch.values()) { await this.store(m); count++; }
        if (batch.size < 100) break;
        before = minId([...batch.keys()]);
      }
      q('UPDATE channels SET backfill_done = 1 WHERE id = ?').run(ch.id);
    }

    await this.refreshPins(ch);
    return count;
  }

  async refreshPins(ch) {
    if (ch.isThread?.() || !ch.messages?.fetchPins) return;
    const pinned = [];
    let before;
    for (let page = 0; page < 10; page++) {
      const res = await ch.messages.fetchPins({ limit: 50, ...(before ? { before } : {}) }).catch(() => null);
      if (!res?.items?.length) break;
      for (const it of res.items) pinned.push(it.message);
      if (!res.hasMore) break;
      before = res.items[res.items.length - 1].pinnedTimestamp;
    }
    if (!pinned.length) return;
    q('UPDATE messages SET pinned = 0 WHERE channel_id = ? AND pinned = 1').run(ch.id);
    for (const m of pinned) {
      await this.store(m);
      q('UPDATE messages SET pinned = 1 WHERE id = ?').run(m.id);
    }
  }

  async allThreads() {
    const guild = this.guild;
    const out = new Map();
    const active = await guild.channels.fetchActiveThreads().catch(() => null);
    for (const t of active?.threads?.values() ?? []) out.set(t.id, t);
    for (const parent of guild.channels.cache.values()) {
      if (!THREAD_PARENTS.has(parent.type) || !this.canRead(parent)) continue;
      for (const type of ['public', 'private']) {
        let before;
        for (let page = 0; page < 50; page++) {
          const res = await parent.threads.fetchArchived({ type, before, limit: 100, fetchAll: type === 'private' }).catch(() => null);
          if (!res?.threads?.size) break;
          for (const t of res.threads.values()) out.set(t.id, t);
          if (!res.hasMore) break;
          const last = [...res.threads.values()].sort((a, b) => (a.archiveTimestamp ?? 0) - (b.archiveTimestamp ?? 0))[0];
          before = last.archiveTimestamp;
        }
      }
    }
    return [...out.values()];
  }

  // Full pass: every readable channel and thread. Safe to run repeatedly; it only fetches what is new.
  async sweep() {
    if (this.running || !this.guild) return;
    this.running = true;
    const t0 = Date.now();
    let total = 0, chans = 0;
    try {
      await this.guild.channels.fetch();
      for (const ch of this.guild.channels.cache.values()) {
        if (ch.isThread()) continue;
        if (ch.type === ChannelType.GuildCategory) { upsertChannel(this.channelRow(ch)); continue; }
        if (THREAD_PARENTS.has(ch.type) || MESSAGE_PARENTS.has(ch.type)) upsertChannel(this.channelRow(ch));
        if (!MESSAGE_PARENTS.has(ch.type) || !this.canRead(ch)) continue;
        total += await this.indexChannel(ch); chans++;
      }
      // Drop rows for channels and categories that no longer exist (a deleted old #exec-channel and three deleted
      // voice channels were still listed on Dec 9, so "#exec-channel" could resolve to the dead one). Threads stay:
      // archived ones aren't in the cache but still exist.
      const live = new Set(this.guild.channels.cache.keys());
      const dead = q('SELECT id FROM channels WHERE is_thread = 0').all().map((r) => r.id).filter((id) => !live.has(id));
      for (const id of dead) q('DELETE FROM channels WHERE id = ?').run(id);
      if (dead.length) console.log(`[indexer] pruned ${dead.length} deleted channel(s)`);
      for (const t of await this.allThreads()) {
        if (!this.canRead(t)) continue;
        total += await this.indexChannel(t); chans++;
        await sleep(50);
      }
      this.stats.channels = chans;
      this.stats.lastSweep = Date.now();
      console.log(`[indexer] sweep done: ${chans} channels/threads, ${total} messages fetched, ${Math.round((Date.now() - t0) / 1000)} s`);
      if (this.onSweep) Promise.resolve(this.onSweep()).catch((e) => console.error('[indexer] onSweep', e));
    } catch (e) {
      console.error('[indexer] sweep error', e);
    } finally {
      this.running = false;
    }
  }

  scheduleSweep(delayMs = 30_000) {
    clearTimeout(this.sweepTimer);
    this.sweepTimer = setTimeout(() => this.sweep(), delayMs);
  }

  attach() {
    const c = this.client;
    c.on('messageCreate', (m) => this.store(m).catch((e) => console.warn('[indexer] store', e.message)));
    c.on('messageUpdate', async (_old, m) => {
      try { if (m.partial) m = await m.fetch(); await this.store(m); } catch { /* deleted or no access */ }
    });
    c.on('messageDelete', (m) => deleteMessage(m.id));
    c.on('messageDeleteBulk', (ms) => { for (const id of ms.keys()) deleteMessage(id); });
    c.on('threadCreate', (t) => { if (t.guildId === cfg.guildId) upsertChannel(this.channelRow(t)); });
    c.on('threadUpdate', (_o, t) => { if (t.guildId === cfg.guildId) upsertChannel(this.channelRow(t)); });
    c.on('threadDelete', (t) => { q('DELETE FROM messages WHERE channel_id = ?').run(t.id); q('DELETE FROM channels WHERE id = ?').run(t.id); });
    c.on('channelDelete', (ch) => { q('DELETE FROM messages WHERE channel_id = ? OR parent_id = ?').run(ch.id, ch.id); q(ch.type === ChannelType.GuildCategory ? 'DELETE FROM channels WHERE id = ?' : 'DELETE FROM channels WHERE id = ? OR parent_id = ?').run(...(ch.type === ChannelType.GuildCategory ? [ch.id] : [ch.id, ch.id])); });
    // Permission or name changes can make new channels readable: pick them up soon.
    c.on('channelUpdate', (_o, ch) => { if (ch.guildId === cfg.guildId) { upsertChannel(this.channelRow(ch)); this.scheduleSweep(); } });
    c.on('channelCreate', (ch) => { if (ch.guildId === cfg.guildId) this.scheduleSweep(); });
    c.on('guildMemberUpdate', (_o, m) => { if (m.id === c.user.id) this.scheduleSweep(); this.names.delete(m.id); });
    c.on('roleUpdate', (r) => { if (r.guild.id === cfg.guildId) this.scheduleSweep(); });
    c.on('channelPinsUpdate', (ch) => { if (ch.guildId === cfg.guildId) this.refreshPins(ch).catch(() => {}); });
    setInterval(() => this.sweep(), 10 * 60_000).unref();
  }
}
