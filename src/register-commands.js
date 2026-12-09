import { REST, Routes } from 'discord.js';
import { cfg } from './config.js';
import { COMMANDS } from './command-defs.js';

// Standalone: node src/register-commands.js. Registers guild commands (instant, no global propagation delay).
if (!cfg.discordToken || !cfg.appId || !cfg.guildId) {
  console.error('Missing DISCORD_TOKEN, DISCORD_APP_ID or GUILD_ID');
  process.exit(1);
}
const rest = new REST({ version: '10' }).setToken(cfg.discordToken);
const res = await rest.put(Routes.applicationGuildCommands(cfg.appId, cfg.guildId), { body: COMMANDS });
console.log(`Registered ${res.length} commands: ${res.map((c) => '/' + c.name).join(', ')}`);
