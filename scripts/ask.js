// Dry-run: answer a question without posting anything.
// node scripts/ask.js --user <discordUserId> --channel <channelId> [--trace 1] [--roster skip] [--context "..."] [--browser 1] [--reply <messageId>] "question"
// --reply asks as a reply to that message in the channel (its pictures and reply chain load like a live reply).
// --browser 1 runs browser_task for real (it acts on websites); without it the browser is simulated like every other action.
import { Client, GatewayIntentBits } from 'discord.js';
import fs from 'node:fs';
import { cfg } from '../src/config.js';
import { bindClient } from '../src/place.js';
import { refreshRoster } from '../src/roster.js';
import { dryAnswer } from '../src/dryrun.js';
import { renderMath } from '../src/math.js';

const args = process.argv.slice(2);
const opt = {};
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i]; else rest.push(args[i]);
}
const question = rest.join(' ').trim();
if (!question) {
  console.error('Usage: node scripts/ask.js --user <id> --channel <id> "question"  (nothing is posted or scheduled)');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
await client.login(cfg.discordToken);
await new Promise((r) => (client.isReady() ? r() : client.once('ready', r)));
bindClient(client);
try {
  const guild = await client.guilds.fetch(cfg.guildId);
  await guild.channels.fetch();
  if (opt.roster !== 'skip') await refreshRoster(client).catch((e) => console.error('roster:', e.message));
  await guild.members.fetch().catch(() => {});
  const channelId = opt.channel || [...cfg.publicChannelIds][0] || '0';
  const r = await dryAnswer({ client, guild, userId: opt.user, channelId, question, opt: { context: opt.context, used: opt.used, noVerify: !!opt['no-verify'], browser: !!opt.browser, replyTo: opt.reply, log: (l) => console.error(l) } });
  for (const f of r.files || []) { const out = `/tmp/${f.name}`; (await import('node:fs')).writeFileSync(out, f.attachment); console.error(`[file] ${out} (${f.attachment.length} bytes)`); }
  if (opt.trace) for (const t of r.trace || []) console.error(`[tool] ${t.name} ${JSON.stringify(t.args).slice(0, 300)}\n   -> ${t.result.replace(/\n/g, ' / ').slice(0, 400)}`);
  const math = await renderMath(r.text);
  if (math.files.length) {
    fs.mkdirSync('/tmp/ask-math', { recursive: true });
    for (const f of math.files) fs.writeFileSync(`/tmp/ask-math/${f.name}`, f.attachment);
    console.error(`[math] ${math.files.length} image(s) in /tmp/ask-math: ${math.files.map((f) => f.name).join(', ')}`);
  }
  console.log(math.text + (math.after ? `\n[formula image]\n${math.after}` : ''));
  console.log(`pings: ${r.pings.join(', ') || '(none)'}`);
  if (r.guardRemoved.length) console.log(`guard removed: ${r.guardRemoved.join(', ')}`);
  const m = r.memory;
  console.log(`\n---\nroute: ${r.route.kind} (${r.route.why}), effort ${r.route.effort}, ${r.route.tier} model, memory ${r.route.recall || 'off'}, check ${r.route.verify ? 'on' : 'claims only'}, ${r.route.slim ? 'slim' : 'full'} prompt (${r.promptChars} chars)`);
  console.log(`memory: ${m ? (m.pending ? 'pending/failed' : m.onDemand ? 'on demand' : `${m.ms} ms, ${m.in} in (${m.cached} cached)${m.used ? ', used' : ', not used'}`) : 'off'}\ncheck: ${r.verdict ? (r.verdict.ok ? 'ok' : `fixed: ${r.verdict.issues.join(' | ')}`) : 'skipped'}`);
  console.log(`tools: ${r.tools.join(', ') || '(none)'}\nrounds: ${r.rounds}\nmodel: ${r.model}${r.usedFallback ? ' (fallback)' : ''}\ntokens: ${r.usage.in} in (${r.usage.cached || 0} cached) / ${r.usage.out} out`);
  console.log(`layers: ${r.layers.map((l) => `${l.layer} ${l.model} ${l.in}/${l.cached}c/${l.out} ${l.ms ?? '?'}ms $${l.cost.toFixed(4)}`).join('; ') || '(none)'}\ncost: $${r.cost.toFixed(4)}\nlatency: ${(r.latencyMs / 1000).toFixed(1)}s`);
} finally {
  client.destroy();
}
process.exit(0);
