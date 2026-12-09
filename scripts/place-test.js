// Prints the audience model for a few channels: node scripts/place-test.js <channelId>...
import { Client, GatewayIntentBits } from 'discord.js';
import { cfg } from '../src/config.js';
import { q } from '../src/db.js';
import { placeFor, channelMap, bindClient } from '../src/place.js';
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
await client.login(cfg.discordToken);
await new Promise((r) => (client.isReady() ? r() : client.once('ready', r)));
bindClient(client);
const guild = await client.guilds.fetch(cfg.guildId);
await guild.channels.fetch(); await guild.members.fetch();
const ids = process.argv.slice(2);
let mtsRef = null;
for (const id of ids) {
  const ch = guild.channels.cache.get(id) || await client.channels.fetch(id).catch(() => null);
  if (!ch) { console.log(id, 'not found'); continue; }
  const t0 = Date.now();
  const p = await placeFor(ch);
  const names = (s) => [...s].map((x) => guild.channels.cache.get(x)?.name || x);
  if (!mtsRef && p.kind === 'mts') mtsRef = p.allowed;
  console.log(`\n=== ${p.label} kind=${p.kind} readers=${p.readerCount} named=${p.namedReaders.length} includesMts=${p.includesMts} allowed=${p.allowed.size} archive=${p.archiveIds.size} (${Date.now() - t0}ms)`);
  console.log(p.describe());
  if (mtsRef && p.kind !== 'public') {
    const extra = names([...p.allowed].filter((x) => !mtsRef.has(x))), missing = names([...mtsRef].filter((x) => !p.allowed.has(x)));
    console.log('vs first MTS channel: +', extra.join(', ') || '-', ' | missing:', missing.join(', ') || '-');
  }
  if (p.kind === 'public') console.log('allowed:', names(p.allowed).join(', '));
}
const ex = process.env.EXEC_CHANNEL_ID && guild.channels.cache.get(process.env.EXEC_CHANNEL_ID); // optional: a private staff channel to inspect
if (ex) { console.log('\n=== channel map for exec'); console.log(channelMap(await placeFor(ex), guild, { q })); }
client.destroy(); process.exit(0);
