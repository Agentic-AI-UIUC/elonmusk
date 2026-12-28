import { cfg } from './config.js';
import { db, q } from './db.js';
import { realNameFor, peopleAliases, allPeople, personById } from './people.js';
import { liveGuild, internalChannelIds } from './place.js';

// Live member + role roster (needs the Server Members intent). Stored in SQLite so the
// prompt builder and the dry-run CLI can read it without a gateway connection.
db.exec(`
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY, display_name TEXT, username TEXT, global_name TEXT,
  role_ids TEXT, joined_at INTEGER, is_bot INTEGER DEFAULT 0, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY, name TEXT, position INTEGER, managed INTEGER, bot_role INTEGER, updated_at INTEGER
);
`);
// Role color, so "what color is X" comes from Discord instead of the bot's own earlier messages (Dec 9).
if (!db.prepare('PRAGMA table_info(roles)').all().some((c) => c.name === 'color')) db.exec('ALTER TABLE roles ADD COLUMN color INTEGER NOT NULL DEFAULT 0');

const MAX_PINGS = 25; // tag everyone the answer names (a list of 11 MTS members pings all 11)

function memberRow(m) {
  return {
    id: m.id,
    display_name: m.displayName,
    username: m.user?.username ?? null,
    global_name: m.user?.globalName ?? null,
    role_ids: JSON.stringify([...m.roles.cache.keys()].filter((r) => r !== m.guild.id)),
    joined_at: m.joinedTimestamp ?? null,
    is_bot: m.user?.bot ? 1 : 0,
  };
}

export function upsertMember(m) {
  const r = memberRow(m);
  q(`INSERT INTO members (id, display_name, username, global_name, role_ids, joined_at, is_bot, updated_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, username = excluded.username,
       global_name = excluded.global_name, role_ids = excluded.role_ids, joined_at = excluded.joined_at,
       is_bot = excluded.is_bot, updated_at = excluded.updated_at`)
    .run(r.id, r.display_name, r.username, r.global_name, r.role_ids, r.joined_at, r.is_bot, Date.now());
}

export function removeMember(id) { q('DELETE FROM members WHERE id = ?').run(id); }

export function refreshRoles(guild) {
  const now = Date.now();
  for (const r of guild.roles.cache.values()) {
    q(`INSERT INTO roles (id, name, position, managed, bot_role, color, updated_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, position = excluded.position, managed = excluded.managed,
         bot_role = excluded.bot_role, color = excluded.color, updated_at = excluded.updated_at`)
      .run(r.id, r.name, r.position, r.managed ? 1 : 0, r.tags?.botId ? 1 : 0, r.color || 0, now);
  }
  q('DELETE FROM roles WHERE updated_at < ?').run(now);
}

export async function refreshRoster(client) {
  const guild = client.guilds.cache.get(cfg.guildId);
  if (!guild) return 0;
  refreshRoles(guild);
  const t0 = Date.now();
  const members = await guild.members.fetch();
  db.exec('BEGIN');
  try {
    for (const m of members.values()) upsertMember(m);
    q('DELETE FROM members WHERE updated_at < ?').run(t0);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  console.log(`[roster] ${members.size} members, ${guild.roles.cache.size} roles`);
  return members.size;
}

function allMembers() {
  return q('SELECT * FROM members').all().map((m) => ({ ...m, roleIds: JSON.parse(m.role_ids || '[]') }));
}

const hex = (c) => (c ? `#${Number(c).toString(16).padStart(6, '0').toUpperCase()}` : 'no color');

// Prompt block: every role (highest first) with its color and human holders, so the model knows titles. Roles nobody
// holds are listed too: on Dec 9 it said the brand-new FDE roles were "#5865F2" (its own earlier guess, never applied)
// because empty roles and colors weren't in here at all.
export function rosterBlock() {
  const roles = q("SELECT * FROM roles WHERE id != ? AND bot_role = 0 AND managed = 0 ORDER BY position DESC").all(cfg.guildId);
  if (!roles.length) return '';
  const members = allMembers().filter((m) => !m.is_bot);
  const lines = [];
  for (const r of roles) {
    const holders = members.filter((m) => m.roleIds.includes(r.id));
    const tag = `${r.name} [${hex(r.color)}]`;
    if (!holders.length) lines.push(`- ${tag} (0): nobody holds it`);
    else if (holders.length <= 40) {
      lines.push(`- ${tag} (${holders.length}): ${holders.map((m) => { const rn = realNameFor(m.id); const h = cleanName(m.display_name) || m.display_name; return `@${h}${rn && rn.toLowerCase() !== h.toLowerCase() ? ` (${rn})` : ''}`; }).join(', ')}`);
    } else {
      lines.push(`- ${tag}: ${holders.length} members`);
    }
  }
  const total = members.length;
  return `Server roles, live from Discord (highest first), with each role's color. This is the authority for titles like President or Founder, for who is MTS, and for role colors; anything said in chat about a role's color or holders (including your own earlier messages) is not:\n${lines.join('\n')}\nTotal human members: ${total}.`;
}

export function roleNamesFor(userId) {
  const m = q('SELECT role_ids FROM members WHERE id = ?').get(userId);
  if (!m) return [];
  const ids = new Set(JSON.parse(m.role_ids || '[]'));
  return q('SELECT id, name FROM roles WHERE bot_role = 0 ORDER BY position DESC').all().filter((r) => ids.has(r.id)).map((r) => r.name);
}

export function findMembers(query, limit = 5) {
  const s = String(query || '').replace(/^@/, '').replace(/^<@!?(\d+)>$/, '$1').trim().toLowerCase();
  if (!s) return [];
  const all = allMembers();
  const exact = all.filter((m) => m.id === s || [m.display_name, m.username, m.global_name].some((n) => n && n.toLowerCase() === s));
  const partial = all.filter((m) => !exact.includes(m) && [m.display_name, m.username, m.global_name].some((n) => n && n.toLowerCase().includes(s)));
  return [...exact, ...partial].slice(0, limit);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FIRST_NAMES = new Set(peopleAliases().map(([n]) => n).filter((n) => !/\s/.test(n)));
const cleanName = (n) => String(n || '').replace(/\s*[|(\[].*$/, '').trim();

// People whose plain names get auto-pinged: holders of any real role (not the catch-all member
// role) and regular posters in the MTS channels. Everyone else only via explicit @Name.
export function keyPeople(members, internalIds = (() => { try { return internalChannelIds(liveGuild()); } catch { return null; } })()) {
  const roleCount = new Map();
  for (const m of members) for (const r of m.roleIds) roleCount.set(r, (roleCount.get(r) || 0) + 1);
  const special = new Set([...roleCount].filter(([, n]) => n <= 40).map(([r]) => r));
  let mtsAuthors = new Set();
  try {
    // Internal channels from the live server (wherever they sit), else the configured MTS categories.
    const live = internalIds?.length ? internalIds : null;
    const cats = [...cfg.mtsCategoryIds];
    if (live) {
      const ph = live.map(() => '?').join(',');
      mtsAuthors = new Set(q(`SELECT author_id FROM messages WHERE channel_id IN (${ph}) OR parent_id IN (${ph}) GROUP BY author_id HAVING count(*) >= 5`).all(...live, ...live).map((r) => r.author_id));
    } else if (cats.length) {
      const ph = cats.map(() => '?').join(',');
      mtsAuthors = new Set(q(`SELECT author_id FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE parent_id IN (${ph}))
        OR parent_id IN (SELECT id FROM channels WHERE parent_id IN (${ph})) GROUP BY author_id HAVING count(*) >= 5`).all(...cats, ...cats).map((r) => r.author_id));
    }
  } catch {}
  const directory = new Set(allPeople().map((p) => p.discord_id));
  return members.filter((m) => m.roleIds.some((r) => special.has(r)) || mtsAuthors.has(m.id) || directory.has(m.id));
}

// Names that are also everyday words never auto-ping (people with them can still be @Named).
const COMMON = new Set(('night day time build team code agent agents claude cursor open voice demo test data cloud light dark star sky king queen ' +
  'bot ai gpt user admin member staff lead boss chief prime nova echo ghost shadow storm fire ice snow rain sun moon river ocean ' +
  'apple mango tea coffee pizza blue red green black white gold silver tiger lion wolf fox bear eagle hawk ninja wizard pilot ' +
  'zero one two max ace rock stone night hunter maker builder coder dev hacker sage legend boy girl man guy dude bro ' +
  'happy lucky sunny joy hope faith grace will may june april august mark bill rich frank art jack chase lance grant hunter ' +
  'summer winter spring fall autumn north south east west mts exec founder president general').split(' '));

export function aliasList(people) {
  const ids = new Set(people.map((m) => m.id));
  const raw = peopleAliases().filter(([, id]) => ids.has(id));
  for (const m of people) {
    const names = new Set([m.display_name, m.global_name, m.username, cleanName(m.display_name), cleanName(m.global_name)].filter(Boolean));
    const first = cleanName(m.display_name).split(/\s+/)[0];
    if (first && first.length >= 3) names.add(first);
    for (const n of names) if (n.length >= 2 && /\p{L}/u.test(n) && !COMMON.has(n.toLowerCase())) raw.push([n, m.id]);
  }
  // Drop aliases shared by two different people (ambiguous).
  const owners = new Map();
  for (const [n, id] of raw) { const k = n.toLowerCase(); if (!owners.has(k)) owners.set(k, new Set()); owners.get(k).add(id); }
  return raw.filter(([n]) => owners.get(n.toLowerCase()).size === 1).sort((a, b) => b[0].length - a[0].length);
}

// Split into [text, protected] segments so links, code and existing mentions are never rewritten.
const PROTECTED = /(```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\(<?[^)\s]*>?\)|<[^>\s]+>|https?:\/\/\S+)/g;
function mapUnprotected(text, fn) {
  return text.split(PROTECTED).map((part, i) => (i % 2 ? part : fn(part))).join('');
}

// Turn "@Name" and plain names of key people into real mentions (first mention of each person),
// cap pings, and return the user ids allowed to be pinged.
// Calls fn for each <@id> outside code/links, with the text around it.
const PROTECTED_NOT_MENTIONS = /(```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\(<?[^)\s]*>?\)|<(?!@)[^>\s]+>|https?:\/\/\S+)/g;
function mapUnprotectedMentions(text, fn) {
  const parts = text.split(PROTECTED_NOT_MENTIONS);
  return parts.map((part, i) => (i % 2 ? part : part.replace(/<@!?(\d+)>/g, (whole, id, off, str) => fn(whole, id, str.slice(0, off), str.slice(off + whole.length))))).join('');
}
function firstNameFor(id) {
  const p = personById(id);
  if (p?.first_name) return p.first_name;
  return null;
}

export function linkMentions(text, opts = {}) {
  const r = linkMentionsInner(text, opts);
  if (!opts.noPing?.size || !r?.text) return r;
  // Ids that must not be pinged in this reply (e.g. naming who can run admin commands): plain names instead.
  const out = r.text.replace(/<@!?(\d+)>/g, (m, id) => {
    if (!opts.noPing.has(id)) return m;
    const row = allMembers().find((x) => x.id === id);
    return row ? (cleanName(row.display_name) || row.display_name) : m;
  });
  return { ...r, text: out, users: (r.users || []).filter((id) => !opts.noPing.has(id)) };
}

const ARTICLE = '\\b(?:[Aa]n?|[Tt]he|[Tt]his|[Tt]hat|[Tt]hese|[Tt]hose|[Mm]y|[Yy]our|[Oo]ur|[Tt]heir|[Hh]is|[Hh]er|[Ii]ts|[Ss]ome|[Aa]ny|[Ee]very|[Ee]ach|[Nn]o|[Oo]ne|[Vv]ery|[Ss]o|[Mm]ore)';
function linkMentionsInner(text, { botId, askerId, max = MAX_PINGS, extraIds = null, realNames = true } = {}) {
  if (!text) return { text, users: [] };
  const members = allMembers().filter((m) => !m.is_bot);
  const nameOf = new Map(members.map((m) => [m.id, cleanName(m.display_name) || m.display_name]));
  let out = text;
  // 1) Explicit @Name. Key people (role holders, MTS regulars) win name clashes; other members
  //    resolve only when their name is unique in the server.
  const keyAliases = aliasList(keyPeople(members));
  const byName = new Map(keyAliases.map(([n, id]) => [n.toLowerCase(), id]));
  const counts = new Map();
  const general = [];
  for (const m of members) for (const n of new Set([m.display_name, m.global_name, m.username, cleanName(m.display_name)].filter((x) => x && x.length >= 2))) {
    const k = n.toLowerCase();
    if (!counts.has(k)) counts.set(k, new Set());
    counts.get(k).add(m.id);
    general.push([n, m.id]);
  }
  for (const [n, id] of general) { const k = n.toLowerCase(); if (!byName.has(k) && counts.get(k).size === 1) byName.set(k, id); }
  const all = [...byName].sort((a, b) => b[0].length - a[0].length);
  if (out.includes('@')) {
    for (const [n, id] of all) {
      out = mapUnprotected(out, (t) => t.replace(new RegExp(`(^|[\\s(\\[,/"'*])@${esc(n)}(?![\\p{L}\\p{N}_])`, 'giu'), `$1<@${id}>`));
    }
  }
  // 2) Plain names of key people: first mention becomes a ping.
  const linked = new Set([...out.matchAll(/<@!?(\d+)>/g)].map((x) => x[1]));
  for (const [n, id] of keyAliases) {
    if (linked.has(id) || id === botId) continue;
    // Real first names ("Ada", "Grace") only ping when capitalized and not part of someone
    // else's full name ("Grace Hopper", "Ada Lovelace").
    const firstName = FIRST_NAMES.has(n);
    const flags = firstName || (n.length <= 4 && !/[\d_]/.test(n)) ? 'u' : 'iu';
    const re = firstName
      ? new RegExp(`(?<![\\p{L}\\p{N}_@#/])(?<!\\p{Lu}\\p{Ll}+ )${esc(n)}(?![\\p{L}\\p{N}_])(?! \\p{Lu})`, flags)
      : new RegExp(`(?<![\\p{L}\\p{N}_@#/])${esc(n)}(?![\\p{L}\\p{N}_])`, flags);
    let done = false;
    out = mapUnprotected(out, (t) => {
      if (done) return t;
      return t.replace(re, () => { done = true; return `<@${id}>`; });
    });
    if (done) linked.add(id);
  }
  // 2b) Regulars the model knows (profiled members, people active in this channel): their exact
  //     names ping too ("with @adalove and Sky"). Case-sensitive; short or word-like names also
  //     never ping at the start of a sentence, so "Sky high..." stays a word.
  if (extraIds?.size) {
    const keyIds = new Set(keyAliases.map(([, id]) => id));
    const extra = members.filter((m) => extraIds.has(m.id) && !keyIds.has(m.id) && m.id !== botId && !linked.has(m.id));
    const forms = [];
    for (const m of extra) {
      const base = new Set([cleanName(m.display_name), cleanName(m.global_name), m.username].filter((n) => n && n.length >= 3 && /\p{L}/u.test(n)));
      for (const n of base) {
        if ((counts.get(n.toLowerCase())?.size || 0) > 1) continue; // ambiguous across the server
        forms.push([n, m.id]);
        const cap = n[0].toUpperCase() + n.slice(1);
        if (cap !== n) forms.push([cap, m.id]);
      }
    }
    forms.sort((a, b) => b[0].length - a[0].length);
    for (const [n, id] of forms) {
      if (linked.has(id)) continue;
      const wordy = n.length <= 5 || COMMON.has(n.toLowerCase()) || /^[A-Z]?[a-z]+$/.test(n);
      // Dec 27: "a mini PC" pinged a member whose name is that word. A lowercase name that is also a plain word stays
      // a word after an article, inside a compound ("gpt-5-mini", "Mac mini") and in front of a product or number.
      const word = /^[a-z]+$/.test(n);
      const re = new RegExp(`${wordy ? '(?<![.!?:]\\s)(?<!^)(?<!\\n)' : ''}${word ? `(?<!${ARTICLE} )(?<!(?<=[^.!?:\\n] )\\p{Lu}[\\p{L}\\p{N}]* )(?<!-)` : ''}(?<![\\p{L}\\p{N}_@#/'])${esc(n)}(?![\\p{L}\\p{N}_'])${word ? '(?!-| \\p{Lu}| \\d)' : ''}`, 'u');
      let done = false;
      out = mapUnprotected(out, (t) => (done ? t : t.replace(re, () => { done = true; return `<@${id}>`; })));
      if (done) linked.add(id);
    }
  }
  const aliasesOf = new Map();
  for (const [n, id] of [...all]) { if (!aliasesOf.has(id)) aliasesOf.set(id, []); aliasesOf.get(id).push(n); }
  out = out.replace(/<@!?(\d+)>(\s+)([^\n:,;.)]{1,60})/g, (whole, id, sp, after) => {
    for (const n of (aliasesOf.get(id) || []).sort((a, b) => b.length - a.length)) {
      if (after.toLowerCase().startsWith(n.toLowerCase()) && !/[\p{L}\p{N}_]/u.test(after[n.length] || '')) return `<@${id}>${after.slice(n.length)}`;
    }
    return whole;
  });
  // "@ada lovelace (cs '27)" resolves on the short name; drop the leftover display-name suffix.
  const qn = (x) => String(x || '').toLowerCase().replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim();
  out = out.replace(/<@!?(\d+)>(\s*(?:\([^)\n]{1,40}\)|\|[^,\n]{1,30}?(?=[,.;:!?\n]|$)))/g, (whole, id, tail) => {
    const m = members.find((x) => x.id === id);
    const dn = qn(m?.display_name);
    return dn && dn.length > qn(cleanName(m?.display_name)).length && dn.endsWith(qn(tail)) ? `<@${id}>` : whole;
  });
  // The asker is notified by the reply itself: address them as "you" instead of pinging them.
  if (askerId) {
    out = out.replace(new RegExp(`(^|\\n|[-*] |[.!?] )?<@!?${askerId}>(['’]s)?`, 'g'), (m, pre = '', poss) => {
      const word = poss ? 'your' : 'you';
      return pre !== undefined && pre !== '' || m.startsWith('<') && out.indexOf(m) === 0 ? `${pre}${word[0].toUpperCase()}${word.slice(1)}` : `${pre}${word}`;
    });
  }
  // Real names: the first mention of a club person whose handle isn't their name reads
  // "Ada (@adalove)", unless the name is already right next to the mention.
  if (realNames) {
    const done = new Set();
    out = mapUnprotectedMentions(out, (whole, id, before, after) => {
      if (done.has(id) || id === askerId || id === botId) return whole;
      done.add(id);
      const first = firstNameFor(id);
      const handle = (nameOf.get(id) || '').toLowerCase();
      if (!first || handle.includes(first.toLowerCase())) return whole;
      const near = (before.slice(-24) + ' ' + after.slice(0, 24)).toLowerCase();
      if (near.includes(first.toLowerCase())) return whole;
      if (/^'s\b|^’s\b/.test(after)) return whole;
      return `${first} (${whole})`;
    });
  }
  // 3) Cap distinct pings; extra mentions become plain names, repeats of one person stay names.
  const seen = [];
  out = out.replace(/<@!?(\d+)>/g, (tag, id) => {
    if (id === botId) return 'me';
    if (!nameOf.has(id)) return tag;
    if (seen.includes(id)) return nameOf.get(id);
    seen.push(id);
    return seen.length <= max ? `<@${id}>` : nameOf.get(id);
  });
  // Back-to-back mentions ("@a @b", "Ada (@a) @b") read as a list: separate them with commas.
  out = out.replace(/(<@!?\d+>\)?)[ \t]+(?=(?:\p{Lu}[\p{L}'-]+ \()?<@!?\d+>)/gu, '$1, ');
  return { text: out, users: seen.slice(0, max) };
}
