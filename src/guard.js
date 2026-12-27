import { q } from './db.js';
import { restrictedText, withheld } from './partnerships.js';

// Tier guard: the last, deterministic check before a reply posts. Every layer already reads only what this place's
// audience may read (place.allowed), so this should never fire; it exists so a slip in any layer (a model quoting a
// link from its own earlier reply, a stale cache, a tool bug) still can't show a public audience where internal
// talk lives. It removes jump links into channels the audience can't read, turns mentions of those channels into
// "a private channel", and never touches code blocks.

function channelRow(id) {
  try { return q('SELECT id, name, parent_id, is_thread, is_private FROM channels WHERE id = ?').get(id) || null; } catch { return null; }
}

// May this place's audience see channel (or thread) id?
export function audienceMaySee(place, id, guild = null) {
  if (!place || !id) return true;
  if (id === place.channelId || id === place.baseId || id === place.ownPrivateThreadId) return true;
  const live = guild?.channels?.cache?.get?.(id);
  const row = live
    ? { id, parent_id: live.isThread?.() ? live.parentId : null, is_thread: live.isThread?.() ? 1 : 0, is_private: live.type === 12 ? 1 : 0 }
    : channelRow(id);
  if (!row) return !!place.allowed?.has(id);
  if (row.is_thread) {
    if (row.is_private) return false; // private threads are a source only inside themselves
    return !!place.allowed?.has(row.parent_id);
  }
  return !!place.allowed?.has(id);
}

function hiddenNames(place, guild) {
  const all = new Map(); // lowercased name -> [ids]
  try {
    const rows = guild?.channels?.cache?.size
      ? [...guild.channels.cache.values()].filter((c) => !c.isThread?.() && c.type !== 4).map((c) => ({ id: c.id, name: c.name }))
      : q('SELECT id, name FROM channels WHERE COALESCE(is_thread, 0) = 0').all();
    for (const r of rows) if (r.name) { const k = r.name.toLowerCase(); all.set(k, [...(all.get(k) || []), r.id]); }
  } catch {}
  const hidden = new Set();
  for (const [name, ids] of all) if (!ids.some((id) => audienceMaySee(place, id, guild))) hidden.add(name);
  return hidden;
}

// Returns { text, removed } where removed lists what was taken out (logged, and counted by the eval).
export function tierGuard(text, place, guild = null, question = '') {
  if (restrictedText(text, place, question)) return { text: withheld, removed: ['restricted relationship'] };
  const removed = [];
  if (!text || !place) return { text, removed };
  // Leave code alone (fenced blocks and inline code).
  const parts = String(text).split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  const hidden = hiddenNames(place, guild);
  const out = parts.map((seg) => {
    if (seg.startsWith('`')) return seg;
    const before = removed.length;
    // Discord shows a masked link whose label is itself a URL as raw markdown ("[https://x](https://x)"), so
    // those become a plain <url> (still no embed).
    let s = seg.replace(/\[\s*<?(https?:\/\/[^\]\s>]+)>?\s*\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)/g, (all, a, b) => (a.replace(/\/$/, '') === b.replace(/\/$/, '') ? `<${b}>` : all));
    // Masked jump links: [label](<https://discord.com/channels/g/c/m>) and bare ones.
    s = s.replace(/\[([^\]\n]{0,80})\]\(\s*<?https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/\d+\/([\w-]+)(?:\/\d+)?>?\s*\)/g, (all, label, cid) => {
      if (audienceMaySee(place, cid, guild)) return all;
      removed.push(`link to ${cid}`);
      return /^(?:link|source|\d+|here|this|msg|message|m\d+)$/i.test(label.trim()) ? '' : label;
    });
    s = s.replace(/<?https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/\d+\/([\w-]+)(?:\/\d+)?>?/g, (all, cid) => {
      if (audienceMaySee(place, cid, guild)) return all;
      removed.push(`link to ${cid}`);
      return '';
    });
    s = s.replace(/<#([\w-]+)>/g, (all, cid) => {
      if (audienceMaySee(place, cid, guild)) return all;
      removed.push(`<#${cid}>`);
      return 'a private channel';
    });
    if (hidden.size) {
      s = s.replace(/(^|[\s(*_"'`])#([a-z0-9][\w-]{1,99})\b/gi, (all, pre, name) => {
        if (!hidden.has(name.toLowerCase())) return all;
        removed.push(`#${name}`);
        return `${pre}a private channel`;
      });
    }
    // Tidy what a removed link leaves behind in this prose segment: an empty "( )" after a space (never a call
    // like f() in prose), doubled spaces, trailing spaces.
    if (removed.length === before) return s;
    return s.replace(/(^|\s)\(\s*\)/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n');
  }).join('');
  return { text: out, removed };
}
