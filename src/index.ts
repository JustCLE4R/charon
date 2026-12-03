import { generateDependencyReport } from '@discordjs/voice';
import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Options,
  PermissionFlagsBits,
  type Interaction,
} from 'discord.js';
import { commandMap } from './commands/index.js';
import { embed } from './commands/common.js';
import type { CommandContext } from './commands/types.js';
import { ConfigError, loadConfig, type AppConfig } from './config.js';
import { evaluateHealth } from './health/evaluate.js';
import { startHealthServer, type HealthServerHandle } from './health/server.js';
import { createLogger, setLogLevel } from './logger.js';
import { buildPresence } from './presence.js';
import { TeleHookClient } from './services/telehook.js';
import { StateStore } from './state/store.js';
import { VoiceManager } from './voice/manager.js';

const log = createLogger();

function loadConfigOrExit(): AppConfig {
  try {
    return loadConfig();
  } catch (err) {
    log.error(err instanceof ConfigError ? err.message : `Invalid configuration: ${String(err)}`);
    process.exit(1);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/** Resolves after `promise` settles or `ms` elapses, whichever is first. Never rejects. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  setLogLevel(config.logLevel);
  log.debug(`Voice dependency report:\n${generateDependencyReport()}`);

  const store = new StateStore(config.stateFile, log.child('state'));
  const initial = await store.load();
  log.info(
    `State: standby=${initial.standbyActive} mode=${initial.mode} channel=${initial.channelId ?? '—'} reconnects=${initial.reconnectCount}`,
  );

  const telehook = new TeleHookClient(config.telehook, config.botName, log.child('telehook'));

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    presence: buildPresence(initial.presence),
    // Keep memory flat: this bot never reads messages, emojis, presences, etc.
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      ReactionManager: 0,
      PresenceManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
      GuildScheduledEventManager: 0,
      ThreadManager: 0,
      GuildMemberManager: { maxSize: 0, keepOverLimit: (m) => m.id === m.client.user.id },
      UserManager: { maxSize: 0, keepOverLimit: (u) => u.id === u.client.user.id },
    }),
  });

  const voice = new VoiceManager(
    client,
    store,
    telehook,
    { disconnectAlertMs: config.disconnectAlertMs, debug: config.logLevel === 'debug' },
    log.child('voice'),
  );
  voice.attach();

  let healthServer: HealthServerHandle | null = null;
  if (config.healthPort > 0) {
    healthServer = await startHealthServer({
      host: config.healthHost,
      port: config.healthPort,
      evaluate: () =>
        evaluateHealth({
          gatewayReady: client.isReady(),
          voice: voice.status(),
          disconnectAlertMs: config.disconnectAlertMs,
          nowMs: Date.now(),
          uptimeSeconds: process.uptime(),
        }),
      log: log.child('health'),
    });
  }

  // ------------------------------------------------------------ shutdown & fatal errors
  let shuttingDown = false;
  const shutdown = async (reason: string, code: number): Promise<never> => {
    if (shuttingDown) process.exit(code);
    shuttingDown = true;
    log.info(`Shutting down (${reason})`);
    const force = setTimeout(() => process.exit(code), 10_000);
    force.unref();
    try {
      if (healthServer) await within(healthServer.close(), 3_000);
      voice.shutdown();
      await within(store.flush(), 3_000);
      await client.destroy();
    } catch (err) {
      log.error(`Error during shutdown: ${errorText(err)}`);
    }
    process.exit(code);
  };

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));

  process.on('uncaughtException', (err) => {
    log.error(`Uncaught exception: ${errorText(err)}`);
    void within(telehook.alert('fatal', `Fatal uncaught exception, restarting: ${errorText(err)}`, { force: true }), 8_000).then(
      () => shutdown('uncaught exception', 1),
    );
  });
  process.on('unhandledRejection', (reason) => {
    log.error(`Unhandled promise rejection: ${errorText(reason)}`);
    void telehook.alert('fatal', `Unhandled promise rejection: ${errorText(reason)}`, { key: 'unhandled-rejection' });
  });

  // ------------------------------------------------------------ gateway events
  client.on(Events.Error, (err) => {
    log.error(`Discord client error: ${errorText(err)}`);
    void telehook.alert('gateway-error', `Discord client error: ${err.message}`);
  });
  client.on(Events.ShardError, (err, shardId) => {
    log.error(`Gateway shard ${shardId} error: ${errorText(err)}`);
    void telehook.alert('gateway-error', `Discord gateway shard ${shardId} error: ${err.message}`, { key: 'shard-error' });
  });
  client.on(Events.ShardDisconnect, (event, shardId) => {
    log.warn(`Gateway shard ${shardId} disconnected (code ${event.code})`);
  });
  client.on(Events.ShardReconnecting, (shardId) => log.info(`Gateway shard ${shardId} reconnecting`));
  client.on(Events.ShardResume, (shardId, replayed) => {
    log.info(`Gateway shard ${shardId} resumed (${replayed} events replayed)`);
  });
  client.on(Events.Warn, (msg) => log.warn(`discord.js: ${msg}`));
  if (config.logLevel === 'debug') client.on(Events.Debug, (msg) => log.debug(`discord.js: ${msg}`));

  client.once(Events.ClientReady, (ready) => {
    log.info(`Logged in as ${ready.user.tag} in ${ready.guilds.cache.size} guild(s)`);
    const saved = store.get().presence;
    if (saved) {
      ready.user.setPresence(buildPresence(saved));
      log.info(`Restored presence: ${saved.type} "${saved.text}" (${saved.status})`);
    }
    void voice.resume().catch((err: unknown) => log.error(`Resume failed: ${errorText(err)}`));
  });

  // ------------------------------------------------------------ slash commands
  client.on(Events.InteractionCreate, (interaction: Interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const command = commandMap.get(interaction.commandName);
    if (!command) return;

    void (async () => {
      if (!interaction.inCachedGuild()) {
        await interaction.reply({ content: 'Commands only work inside a server.', flags: MessageFlags.Ephemeral });
        return;
      }
      // Server admins can override default command permissions; enforce Manage Server regardless.
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({
          embeds: [embed('error', 'Not allowed', 'You need the **Manage Server** permission.')],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const ctx: CommandContext = { client: interaction.client, store, voice, telehook, log: log.child('cmd') };
      await command.execute(interaction, ctx);
    })().catch(async (err: unknown) => {
      log.error(`/${interaction.commandName} failed: ${errorText(err)}`);
      const payload = {
        embeds: [embed('error', 'Command failed', err instanceof Error ? err.message.slice(0, 1000) : 'Unknown error')],
        flags: MessageFlags.Ephemeral as const,
      };
      try {
        if (interaction.deferred || interaction.replied) await interaction.editReply({ embeds: payload.embeds });
        else await interaction.reply(payload);
      } catch {
        // Interaction expired; nothing else to do.
      }
    });
  });

  try {
    await client.login(config.discordToken);
  } catch (err) {
    log.error(`Discord login failed: ${errorText(err)}`);
    await within(telehook.alert('fatal', `Discord login failed: ${err instanceof Error ? err.message : String(err)}`, { force: true }), 8_000);
    await shutdown('login failed', 1);
  }
}

void main().catch((err: unknown) => {
  log.error(`Startup failed: ${errorText(err)}`);
  process.exit(1);
});
