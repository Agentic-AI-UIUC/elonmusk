import { q } from './db.js';

// Three tiers of context, each a level above the last: public (#general) < MTS < private (exec and
// other staff channels, private threads). A source may be used in a place only if every reader of that
// place can read the source (see place.js). Facts, notes and lessons carry where they came from so they
// follow the same rule: what is said in exec never reaches MTS or #general.

const parentOf = (id) => q('SELECT parent_id, is_thread FROM channels WHERE id = ?').get(id || '');
// Base channel of a channel or thread id (threads are scoped by their parent channel).
export function baseId(id) {
  const r = parentOf(id);
  return r?.is_thread && r.parent_id ? r.parent_id : id;
}

// May something that came from `sourceId` (a channel or thread) be used in `place`?
export function sourceAllowed(place, sourceId) {
  if (!sourceId) return true;
  if (!place) return false;
  if (place.channelId === sourceId || place.baseId === sourceId) return true;
  const r = parentOf(sourceId);
  // Private threads are a source only inside themselves.
  if (r?.is_thread && q('SELECT is_private FROM channels WHERE id = ?').get(sourceId)?.is_private) return place.channelId === sourceId;
  return place.allowed?.has(r?.is_thread ? r.parent_id : sourceId) || false;
}

// The tier a place sits in, for labels and for scoping new facts/lessons by default.
export const tierOf = (place) => (!place || place.public ? 'public' : place.kind === 'mts' ? 'mts' : 'private');

export function visibleFacts(place, mode) {
  const rows = q('SELECT key, value, scope, source_channel_id FROM facts ORDER BY key').all();
  return rows.filter((f) => {
    if (f.scope === 'public') return true;
    if (mode === 'public' || place?.public) return false;
    if (f.scope === 'private') return sourceAllowed(place, f.source_channel_id);
    // 'mts': places the whole MTS audience shares, or private places whose readers can read all of MTS.
    return !place || place.kind === 'mts' || place.includesMts;
  });
}

export function visibleNotes(userId, place) {
  return q('SELECT note, channel_id FROM user_notes WHERE user_id = ? ORDER BY created_at').all(userId)
    .filter((n) => !n.channel_id || sourceAllowed(place, n.channel_id));
}
