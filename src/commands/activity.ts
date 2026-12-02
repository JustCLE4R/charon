import { MessageFlags } from 'discord.js';
import { buildPresence } from '../presence.js';
import {
  ACTIVITY_TYPES,
  PRESENCE_STATUSES,
  type ActivityKind,
  type PresenceStatusKind,
  type SavedPresence,
} from '../state/store.js';
import { adminCommand, embed } from './common.js';
import type { Command } from './types.js';

export const activity: Command = {
  data: adminCommand('activity', 'Set the bot presence (persists across restarts)')
    .addStringOption((o) =>
      o
        .setName('type')
        .setDescription('Activity type')
        .setRequired(true)
        .addChoices(...ACTIVITY_TYPES.map((t) => ({ name: t, value: t }))),
    )
    .addStringOption((o) => o.setName('text').setDescription('Activity text').setRequired(true).setMaxLength(128))
    .addStringOption((o) =>
      o
        .setName('status')
        .setDescription('Online status (default: online)')
        .setRequired(false)
        .addChoices(...PRESENCE_STATUSES.map((s) => ({ name: s, value: s }))),
    ),

  async execute(interaction, ctx) {
    const saved: SavedPresence = {
      type: interaction.options.getString('type', true) as ActivityKind,
      text: interaction.options.getString('text', true).trim(),
      status: (interaction.options.getString('status') ?? 'online') as PresenceStatusKind,
    };
    if (!saved.text) {
      await interaction.reply({ embeds: [embed('error', 'Text is empty')], flags: MessageFlags.Ephemeral });
      return;
    }
    const presence = buildPresence(saved);
    ctx.client.user.setPresence(presence);
    // Also sent on IDENTIFY if the gateway session has to be re-established.
    ctx.client.options.presence = presence;
    await ctx.store.update({ presence: saved });
    ctx.log.info(`/activity set to ${saved.type} "${saved.text}" (${saved.status}) by ${interaction.user.tag}`);
    await interaction.reply({
      embeds: [embed('ok', 'Presence updated', `**${saved.type}** ${saved.text}\nStatus: \`${saved.status}\``)],
      flags: MessageFlags.Ephemeral,
    });
  },
};
