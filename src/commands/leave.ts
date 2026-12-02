import { MessageFlags } from 'discord.js';
import { adminCommand, embed } from './common.js';
import type { Command } from './types.js';

export const leave: Command = {
  data: adminCommand('leave', 'Leave the voice channel and stop standby until /join'),

  async execute(interaction, ctx) {
    const changed = await ctx.voice.leave();
    ctx.log.info(`/leave by ${interaction.user.tag}`);
    await interaction.reply({
      embeds: [
        changed
          ? embed('ok', 'Left voice', 'Standby is **off**. I will not rejoin until `/join` is used.')
          : embed('info', 'Already idle', 'Standby was not active.'),
      ],
      flags: MessageFlags.Ephemeral,
    });
  },
};
