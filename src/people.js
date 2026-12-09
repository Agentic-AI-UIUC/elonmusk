import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { truncate } from './util.js';

// Club people directory: Discord id -> real name, club role, LinkedIn background.
// knowledge/people.json is the hand-verified mapping (team page + the members' own intros);
// knowledge/people.linkedin.json holds public LinkedIn profile summaries (professional info only).

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge');
let cache = null;

function load() {
  if (cache) return cache;
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { return []; } };
  const base = read('people.json');
  const li = read('people.linkedin.json');
  const norm = (u) => String(u || '').toLowerCase().replace(/\/+$/, '').replace(/^https?:\/\/(www\.)?/, '');
  const byUrl = new Map(li.filter((p) => p.status === 'ok').map((p) => [norm(p.linkedin), p]));
  const byName = new Map(li.filter((p) => p.status === 'ok').map((p) => [String(p.name || '').toLowerCase(), p]));
  const people = base.map((p) => ({ ...p, li: byUrl.get(norm(p.linkedin)) || byName.get(p.real_name.toLowerCase()) || null }));
  cache = { people, byId: new Map(people.filter((p) => p.discord_id).map((p) => [p.discord_id, p])) };
  return cache;
}

export function personById(id) { return load().byId.get(id) || null; }
export function allPeople() { return load().people; }
export function realNameFor(id) { return personById(id)?.real_name || null; }

// Name aliases for pings: full real name and first name / nicknames.
export function peopleAliases() {
  const out = [];
  for (const p of allPeople()) {
    if (!p.discord_id) continue;
    for (const n of [p.real_name, p.first_name, ...(p.nicknames || [])]) if (n && n.length >= 2) out.push([n, p.discord_id]);
  }
  return out;
}

function liLine(li) {
  if (!li) return '';
  const edu = (li.education || []).slice(0, 2).map((e) => [e.school, [e.degree, e.major].filter(Boolean).join(' '), e.years].filter(Boolean).join(', ')).join('; ');
  const exp = (li.experience || []).slice(0, 4).map((e) => `${e.title || ''}${e.company ? ` at ${e.company}` : ''}${e.dates ? ` (${e.dates})` : ''}`.trim()).filter(Boolean).join('; ');
  const proj = (li.projects || []).slice(0, 3).map((x) => (typeof x === 'string' ? x : x.name || x.title || '')).filter(Boolean).join('; ');
  return [
    li.headline ? `headline: ${truncate(li.headline, 140)}` : '',
    edu ? `education: ${edu}` : '',
    exp ? `experience: ${exp}` : '',
    proj ? `projects: ${truncate(proj, 260)}` : '',
    (li.awards || []).length ? `awards: ${truncate(li.awards.slice(0, 5).map((a) => (typeof a === 'string' ? a : a.name || a.title || '')).join('; '), 260)}` : '',
    li.about ? `about: ${truncate(li.about, 240)}` : '',
  ].filter(Boolean).join(' | ');
}

// Prompt block: who everyone is. Public professional info only.
export function peopleBlock() {
  const ps = allPeople();
  if (!ps.length) return '';
  return ps.map((p) => {
    const handle = p.handle && p.handle.toLowerCase() !== p.real_name.toLowerCase() ? ` (Discord: ${p.handle.replace(/\s*[|(].*$/, '')})` : '';
    const extra = liLine(p.li);
    return `- ${p.real_name}${handle}: ${p.team_role}${p.pronouns ? `, ${p.pronouns}` : ''}.${p.known_for ? ` Known for: ${p.known_for}` : ''}${extra ? ` ${extra}` : ''}${p.linkedin ? ` LinkedIn: ${p.linkedin}` : ''}`;
  }).join('\n');
}

export function personDetail(id) {
  const p = personById(id);
  if (!p) return '';
  return `real name: ${p.real_name}; club role (team page): ${p.team_role}${p.linkedin ? `; LinkedIn: ${p.linkedin}` : ''}${p.li ? `\n  ${liLine(p.li)}` : ''}`;
}
