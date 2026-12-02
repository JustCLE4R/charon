import { MessageFlags } from 'discord.js';
import { RECONNECT_MODES, type ReconnectMode } from '../state/store.js';
import { adminCommand, embed } from './common.js';
import type { Command } from './types.js';

const DESCRIPTIONS: Record<ReconnectMode, string> = {
  'auto-rejoin': 'If someone moves or disconnects me, I rejoin the target channel after 3 seconds.',
  'stay-disconnected': 'If someone moves or disconnects me, I stop standby and send an alert.',
};

export const mode: Command = {
  data: adminCommand('mode', 'Choose what happens when the bot is moved or disconnected').addStringOption((o) =>
    o
      .setName('setting')
      .setDescription('Reconnect policy')
      .setRequired(true)
      .addChoices(...RECONNECT_MODES.map((m) => ({ name: m, value: m }))),
  ),

  async execute(interaction, ctx) {
    const setting = interaction.options.getString('setting', true) as ReconnectMode;
    await ctx.voice.setMode(setting);
    await interaction.reply({
      embeds: [embed('ok', `Mode: ${setting}`, DESCRIPTIONS[setting])],
      flags: MessageFlags.Ephemeral,
    });
  },
};
