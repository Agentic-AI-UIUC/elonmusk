// Runs one indexer sweep and exits. Read-only on Discord. Usage: node scripts/index-only.js
import { Client, GatewayIntentBits, Events } from 'discord.js';
import { cfg } from '../src/config.js';
import { q } from '../src/db.js';
import { Indexer } from '../src/indexer.js';

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
const indexer = new Indexer(client);
client.once(Events.ClientReady, async () => {
  await indexer.sweep();
  const byChan = q(`SELECT c.name, c.is_thread, COUNT(m.id) n, MIN(m.created_at) first, MAX(m.created_at) last
                    FROM messages m LEFT JOIN channels c ON c.id = m.channel_id GROUP BY m.channel_id ORDER BY n DESC`).all();
  for (const r of byChan) console.log(`${r.is_thread ? '  thread' : '#'}${r.name}: ${r.n} msgs, ${new Date(r.first).toISOString().slice(0, 10)} to ${new Date(r.last).toISOString().slice(0, 10)}`);
  console.log('total', q('SELECT COUNT(*) n FROM messages').get().n);
  await client.destroy();
  process.exit(0);
});
client.login(cfg.discordToken);
