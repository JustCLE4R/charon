import { ChannelType, MessageFlags } from 'discord.js';
import { adminCommand, embed } from './common.js';
import type { Command } from './types.js';

export const join: Command = {
  data: adminCommand('join', 'Join a voice channel and stay there 24/7 (self-muted and deafened)').addChannelOption(
    (o) =>
      o
        .setName('channel')
        .setDescription('Voice channel to join (defaults to your current one)')
        .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
        .setRequired(false),
  ),

  async execute(interaction, ctx) {
    const picked = interaction.options.getChannel('channel', false, [
      ChannelType.GuildVoice,
      ChannelType.GuildStageVoice,
    ]);
    const channel = picked ?? interaction.member.voice.channel;
    if (!channel) {
      await interaction.reply({
        embeds: [embed('error', 'No channel', 'Pick a `channel`, or join a voice channel first.')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await ctx.voice.join(interaction.guildId, channel.id);
    ctx.log.info(`/join ${channel.id} by ${interaction.user.tag}: ${result.ok ? 'connected' : result.error}`);
    await interaction.editReply({
      embeds: [
        result.ok
          ? embed('ok', 'Standing by', `Connected to ${channel} (self-muted, self-deafened). Standby is **on**.`)
          : embed(
              'warn',
              'Standby on, not connected yet',
              `Target saved as ${channel}, but the connection is not ready: ${result.error}\nI will keep retrying.`,
            ),
      ],
    });
  },
};
