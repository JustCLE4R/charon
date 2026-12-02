import { REST, Routes } from 'discord.js';
import { ConfigError, loadDeployConfig } from '../config.js';
import { commands } from './index.js';

/** Registers slash commands: to one guild if DISCORD_GUILD_ID is set (instant), else globally. */
async function main(): Promise<void> {
  const cfg = loadDeployConfig();
  const rest = new REST({ version: '10' }).setToken(cfg.discordToken);
  const body = commands.map((c) => c.data.toJSON());
  const route = cfg.guildId
    ? Routes.applicationGuildCommands(cfg.clientId, cfg.guildId)
    : Routes.applicationCommands(cfg.clientId);
  const result = (await rest.put(route, { body })) as unknown[];
  const where = cfg.guildId ? `in guild ${cfg.guildId}` : 'globally (can take up to an hour to appear)';
  console.log(`Registered ${result.length} command(s) ${where}: ${body.map((c) => `/${c.name}`).join(', ')}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
