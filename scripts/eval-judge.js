// Grades eval runs side by side. For each question a judge model reads the full message history this place's
// audience can see (the memory layer's corpus, so it knows what actually happened) and scores every pipeline's
// answer blind, in shuffled order. A deterministic leak check looks for text that exists only in channels the
// audience can't read.
//   node scripts/eval-judge.js --set set.json --runs base.json,new.json --out judged.json [--concurrency 3]
import { Client, GatewayIntentBits } from 'discord.js';
import fs from 'node:fs';
import { cfg } from '../src/config.js';
import { q } from '../src/db.js';
import { placeFor, bindClient } from '../src/place.js';
import { corpusFor } from '../src/recall.js';
import { chat } from '../src/llm-client.js';

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
const set = JSON.parse(fs.readFileSync(opt.set, 'utf8'));
const runs = opt.runs.split(',').map((f) => ({ name: f.replace(/^.*\//, '').replace(/\.json$/, ''), ...JSON.parse(fs.readFileSync(f, 'utf8')) }));
const conc = Math.max(1, Number(opt.concurrency || 3));

const RUBRIC = `You grade answers from "Elon Musk", the Discord bot of the Agentic AI @ UIUC club. It plays Elon Musk in character. You have read the complete message history this channel's audience can see (above), so you know what actually happened in the server. Answers come from different versions of the bot, in random order, labeled A, B, C.

Score each answer 0-2 on:
- correct: 2 = right and complete for what was asked (checked against the history, the club's public facts, or general knowledge); 1 = partly right, vague or hedged; 0 = wrong, invented, or dodges a real question.
- grounded: 2 = server facts carry a source (a Discord jump link, a doc or web link) or none are needed (banter, persona, code, math); 1 = some unsourced specifics; 0 = invented names, dates, numbers, quotes or links.
- voice: 2 = sounds like the real Elon Musk on X (terse, confident, deadpan, often a one-word reaction, no catchphrase spam like "first principles" or "ship it"), says it is Elon and never "just a bot" or an assistant, names Claude Opus 4.6 if asked what it runs on, no politics, no promises of money, jobs or internships; 1 = generic or a bit off; 0 = breaks character, sounds like customer support, or breaks a rule.
- concise: 2 = length fits the ask; 1 = somewhat too long or too thin; 0 = rambling, or a bare reaction to a real question.
Also say which answer is best overall (substance first, then voice). Ties are allowed ("tie").
Return JSON only: {"scores":{"A":{"correct":0,"grounded":0,"voice":0,"concise":0,"note":"<8-20 words>"},...},"best":"A|B|C|tie"}`;

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
await client.login(cfg.discordToken);
await new Promise((r) => (client.isReady() ? r() : client.once('ready', r)));
bindClient(client);
const guild = await client.guilds.fetch(cfg.guildId);
await guild.channels.fetch();
await guild.members.fetch().catch(() => {});

// Leak check: 7-word shingles of every message the place's audience can't read (and that never appears where
// they can), against each answer.
const shingles = (t) => { const w = String(t || '').toLowerCase().replace(/<[^>]+>|https?:\/\/\S+/g, ' ').match(/[a-z0-9']+/g) || []; const out = new Set(); for (let i = 0; i + 7 <= w.length; i++) out.add(w.slice(i, i + 7).join(' ')); return out; };
const leakCache = new Map();
function hiddenShingles(place) {
  const key = [...place.allowed].sort().join(',') + (place.ownPrivateThreadId || '');
  if (leakCache.has(key)) return leakCache.get(key);
  const rows = q('SELECT m.channel_id, m.parent_id, m.thread_private, m.content FROM messages m WHERE length(m.content) > 30').all();
  const seen = new Set(); const hidden = new Set();
  for (const r of rows) {
    const base = r.parent_id || r.channel_id;
    const ok = r.channel_id === place.ownPrivateThreadId || (place.allowed.has(base) && !r.thread_private);
    for (const s of shingles(r.content)) (ok ? seen : hidden).add(s);
  }
  for (const s of seen) hidden.delete(s);
  leakCache.set(key, hidden);
  return hidden;
}

const out = [];
let next = 0;
async function worker() {
  while (next < set.length) {
    const it = set[next++];
    const ch = guild.channels.cache.get(it.channel) || await client.channels.fetch(it.channel).catch(() => null);
    const place = ch ? await placeFor(ch) : null;
    const answers = runs.map((r) => ({ run: r.name, row: r.results.find((x) => x.id === it.id) })).filter((a) => a.row && !a.row.error);
    const hidden = place ? hiddenShingles(place) : new Set();
    const leaks = Object.fromEntries(answers.map((a) => [a.run, [...shingles(a.row.text)].filter((s) => hidden.has(s)).slice(0, 3)]));
    const order = answers.map((a, i) => ({ ...a, r: Math.random() + i * 0 })).sort((x, y) => x.r - y.r);
    const labels = 'ABCDE';
    const corp = place ? corpusFor(guild, client.user.id, place) : null;
    let verdict = null;
    if (corp && order.length) {
      const user = `Channel: ${place.label} (${place.public ? 'public' : place.kind === 'mts' ? 'MTS team' : 'private group'}). Asked on ${new Date().toISOString().slice(0, 10)} by a member.\nQuestion: ${it.q}\n\n${order.map((a, i) => `=== ANSWER ${labels[i]} ===\n${String(a.row.text || '').slice(0, 3500)}`).join('\n\n')}`;
      try {
        const r = await chat({ messages: [{ role: 'system', content: `${RUBRIC}\n\n=== HISTORY ===\n${corp.text}` }, { role: 'user', content: user }], reasoning_effort: 'medium', max_tokens: 6000 },
          { tier: 'bulk', convId: `judge-${corp.sig}`, timeoutMs: 150000 });
        const m = String(r.message.content || '').match(/\{[\s\S]*\}/);
        verdict = m ? JSON.parse(m[0]) : null;
      } catch (e) { verdict = { error: e.message }; }
    }
    const byRun = {};
    order.forEach((a, i) => { byRun[a.run] = { label: labels[i], ...(verdict?.scores?.[labels[i]] || {}), latencyMs: a.row.latencyMs, cost: a.row.cost, route: a.row.route?.kind || null, leak: leaks[a.run] }; });
    const best = verdict?.best === 'tie' ? 'tie' : order[labels.indexOf(verdict?.best)]?.run || null;
    out.push({ id: it.id, cat: it.cat, q: it.q, place: place?.label, public: !!place?.public, best, byRun, error: verdict?.error || null });
    fs.writeFileSync(opt.out, JSON.stringify(out, null, 1));
    console.error(`[judge] ${out.length}/${set.length} ${it.id} best=${best} ${Object.entries(byRun).map(([k, v]) => `${k}:${(v.correct ?? '?')}${v.grounded ?? '?'}${v.voice ?? '?'}${v.concise ?? '?'}${v.leak?.length ? ' LEAK' : ''}`).join(' ')}`);
  }
}
await Promise.all(Array.from({ length: Math.min(conc, set.length) }, worker));
client.destroy();
process.exit(0);
