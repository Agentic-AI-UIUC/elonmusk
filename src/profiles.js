import { cfg } from './config.js';
import { db, q, getSetting, setSetting } from './db.js';
import { chatOnce, MODELS } from './llm-client.js';
import { truncate } from './util.js';
import { personById } from './people.js';
import { liveGuild, everyoneCanRead, mtsCanRead } from './place.js';

// Member profiles: a short, grounded "who is this person" line for every regular, written from their
// own messages. Two scopes so nothing from MTS leaks into #general:
//   public = built only from public channels (used everywhere)
//   mts    = public + channels every MTS member can read (used only in internal places)
// Private channels (exec) and private threads never feed a profile: profiles show up in places those
// channels' audiences don't cover.

db.exec(`CREATE TABLE IF NOT EXISTS member_profiles (
  user_id TEXT, scope TEXT, display_name TEXT, stated_name TEXT, profile TEXT, msgs INTEGER, built_at INTEGER,
  PRIMARY KEY (user_id, scope)
)`);

const MIN_MSGS = 10;

function channelScopes() {
  const rows = q('SELECT id, parent_id, is_thread, is_private FROM channels').all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map();
  const g = liveGuild();
  for (const c of rows) {
    const base = c.is_thread ? (byId.get(c.parent_id) || c) : c;
    const live = g?.channels?.cache?.get(base.id);
    if (cfg.execChannelIds.has(base.id) || c.is_private) { out.set(c.id, 'private'); continue; }
    if (live) {
      out.set(c.id, c.is_private ? 'private' : everyoneCanRead(live) ? 'public' : mtsCanRead(live) ? 'mts' : 'private');
      continue;
    }
    if (g) { out.set(c.id, 'private'); continue; } // deleted or unreadable channel
    let s = 'private';
    if (cfg.mtsChannelIds?.has?.(base.id) || (base.parent_id && cfg.mtsCategoryIds.has(base.parent_id))) s = 'mts';
    else if (base.is_private || c.is_private) s = 'private';
    out.set(c.id, s);
  }
  return out;
}

function allowedChannels(scope) {
  const allow = scope === 'mts' ? new Set(['public', 'mts']) : new Set(['public']);
  return [...channelScopes()].filter(([, s]) => allow.has(s)).map(([id]) => id);
}

function candidates(scope, chans) {
  if (!chans.length) return [];
  const ph = chans.map(() => '?').join(',');
  const rows = q(`SELECT m.author_id AS id, count(*) AS n FROM messages m JOIN members mb ON mb.id = m.author_id
                  WHERE m.author_bot = 0 AND mb.is_bot = 0 AND m.channel_id IN (${ph}) AND length(trim(COALESCE(m.content,''))) > 3
                  GROUP BY m.author_id HAVING n >= ? ORDER BY n DESC`).all(...chans, MIN_MSGS);
  if (scope === 'public') return rows;
  // MTS scope: only people who actually post in MTS (their public-only profile already exists).
  const mtsChans = [...channelScopes()].filter(([, s]) => s === 'mts').map(([id]) => id);
  if (!mtsChans.length) return [];
  const mph = mtsChans.map(() => '?').join(',');
  const inMts = new Set(q(`SELECT author_id FROM messages WHERE channel_id IN (${mph}) GROUP BY author_id HAVING count(*) >= 3`).all(...mtsChans).map((r) => r.author_id));
  return rows.filter((r) => inMts.has(r.id));
}

function evidence(id, chans) {
  const ph = chans.map(() => '?').join(',');
  const own = q(`SELECT channel_name, created_at, content FROM messages WHERE author_id = ? AND channel_id IN (${ph})
                 AND length(trim(COALESCE(content,''))) > 3 ORDER BY created_at DESC LIMIT 140`).all(id, ...chans).reverse();
  const about = q(`SELECT author_name, channel_name, created_at, content FROM messages WHERE author_id != ? AND channel_id IN (${ph})
                   AND instr(content, ?) > 0 ORDER BY created_at DESC LIMIT 25`).all(id, ...chans, `<@${id}>`).reverse();
  const d = (ms) => new Date(ms).toISOString().slice(0, 7);
  return [
    ...own.map((r) => `[${d(r.created_at)} #${r.channel_name}] ${truncate(r.content.replace(/\s+/g, ' '), 220)}`),
    ...(about.length ? ['Others mentioning them:', ...about.map((r) => `[${d(r.created_at)} #${r.channel_name}] ${r.author_name}: ${truncate(r.content.replace(/\s+/g, ' '), 200)}`)] : []),
  ].join('\n');
}

const SYSTEM = `You write short, accurate profiles of members of a university AI club's Discord server (Agentic AI @ UIUC), so the club's assistant knows people like a regular would. Use only the messages provided. Return only JSON.`;
const INSTRUCTIONS = `For each member below, write a profile of at most 380 characters covering what applies: what they study or build, projects and tools they work with, hackathon results, internships or club roles they mention, recurring topics, their humor or vibe in chat, and who they often talk with. Concrete beats generic ("won HackIllinois Stripe track with ...", "asks a lot about RAG evals").
- stated_name: their real name only if they state it themselves ("my name is ...", "I'm Ada") or others clearly name them; otherwise null. Never guess from a username.
- Skip anything sensitive: health, family, relationships, religion, politics, finances, addresses, phone numbers, emails, grades.
- No invented facts, no filler like "active member" or "engaged in discussions".
Return a JSON object mapping each member id to {"stated_name": string|null, "profile": string}.`;

async function writeBatch(batch) {
  const user = `${INSTRUCTIONS}\n\n${batch.map((b) => `=== MEMBER id=${b.id} display_name="${b.name}" ===\n${b.text}`).join('\n\n')}`;
  const m = MODELS.bulk;
  const r = await chatOnce({ ...m, timeoutMs: Math.max(m.timeoutMs, 300_000) }, {
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
    max_tokens: 6000, reasoning_effort: 'low',
  });
  const txt = String(r.message?.content || '').replace(/^```(?:json)?\s*|\s*```$/g, '');
  const json = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  return { json, usage: r.usage };
}

let building = false;
export async function buildProfiles({ force = false, log = console.log, scopes = ['public', 'mts'] } = {}) {
  if (building) return;
  building = true;
  try {
    for (const scope of scopes) {
      const chans = allowedChannels(scope);
      const cands = candidates(scope, chans);
      const todo = cands.filter((c) => {
        const row = q('SELECT msgs, built_at FROM member_profiles WHERE user_id = ? AND scope = ?').get(c.id, scope);
        if (!row || force) return true;
        const grown = c.n - row.msgs;
        return grown >= 20 || (grown >= 5 && Date.now() - row.built_at > 7 * 86400_000);
      });
      if (!todo.length) { log(`[profiles:${scope}] ${cands.length} regulars, all fresh`); continue; }
      const names = new Map(q('SELECT id, display_name FROM members').all().map((r) => [r.id, r.display_name]));
      let batch = [], size = 0, done = 0, tokens = 0;
      const flush = async () => {
        if (!batch.length) return;
        try {
          const { json, usage } = await writeBatch(batch);
          tokens += (usage?.prompt_tokens || 0) + (usage?.completion_tokens || 0);
          for (const b of batch) {
            const p = json[b.id];
            if (!p?.profile) continue;
            q(`INSERT INTO member_profiles (user_id, scope, display_name, stated_name, profile, msgs, built_at) VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(user_id, scope) DO UPDATE SET display_name = excluded.display_name, stated_name = excluded.stated_name,
               profile = excluded.profile, msgs = excluded.msgs, built_at = excluded.built_at`)
              .run(b.id, scope, b.name, p.stated_name || null, truncate(String(p.profile), 420), b.n, Date.now());
            done++;
          }
        } catch (e) { console.error(`[profiles:${scope}] batch failed: ${e.message}`); }
        batch = []; size = 0;
      };
      for (const c of todo) {
        const text = evidence(c.id, chans);
        batch.push({ id: c.id, name: names.get(c.id) || c.id, n: c.n, text });
        size += text.length;
        if (size > 110_000 || batch.length >= 10) await flush();
      }
      await flush();
      log(`[profiles:${scope}] built ${done}/${todo.length} (${cands.length} regulars), ${tokens} tokens`);
    }
  } finally { building = false; }
}

export function startProfiles() {
  setTimeout(async () => {
    // v2 (2026-12-09): MTS profiles were once built from the whole MTS category, which included a staff channel.
    // Wipe and rebuild them once from live permissions so no exec talk survives in a profile.
    if (getSetting('profiles_scope_v') !== '2' && liveGuild()) {
      const n = q("DELETE FROM member_profiles WHERE scope = 'mts'").run().changes;
      console.log(`[profiles] scope v2: dropped ${n} MTS profiles, rebuilding from live permissions`);
      await buildProfiles({ force: true, scopes: ['mts'] }).catch((e) => console.error('[profiles]', e.message));
      setSetting('profiles_scope_v', '2');
    }
    buildProfiles().catch((e) => console.error('[profiles]', e.message));
  }, 150_000).unref?.();
  setInterval(() => buildProfiles().catch((e) => console.error('[profiles]', e.message)), 12 * 3600_000).unref?.();
}

// Prompt block. MTS mode prefers the MTS-scope profile; #general only ever sees public ones.
export function profilesBlock(mode, max = 90) {
  const rows = q(`SELECT p.*, mb.display_name AS live_name FROM member_profiles p JOIN members mb ON mb.id = p.user_id
                  WHERE p.scope IN (${mode === 'mts' ? "'mts','public'" : "'public'"}) ORDER BY p.msgs DESC`).all();
  const best = new Map();
  for (const r of rows) {
    const prev = best.get(r.user_id);
    if (!prev || (mode === 'mts' && r.scope === 'mts' && prev.scope !== 'mts')) best.set(r.user_id, r);
  }
  return [...best.values()].sort((a, b) => b.msgs - a.msgs).slice(0, max).map((r) => {
    const handle = String(r.live_name || r.display_name || '').replace(/\s*[|(\[].*$/, '').trim() || r.live_name;
    const real = personById(r.user_id)?.real_name || r.stated_name;
    const nameBit = real && real.toLowerCase() !== handle.toLowerCase() ? ` (${real})` : '';
    return `- @${handle}${nameBit}: ${r.profile}`;
  }).join('\n');
}

// Members the bot may ping by plain name (they're in the prompt, so the model knows them).
export function profiledIds(mode) {
  return new Set(q(`SELECT user_id FROM member_profiles WHERE scope IN (${mode === 'mts' ? "'mts','public'" : "'public'"})`).all().map((r) => r.user_id));
}
