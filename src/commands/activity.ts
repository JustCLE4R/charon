import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { buildPresence } from '../presence.js';
import {
  ACTIVITY_TYPES,
  PRESENCE_STATUSES,
  type ActivityKind,
  type PresenceStatusKind,
  type SavedPresence,
} from '../state/store.js';
import { adminCommand, embed } from './common.js';
import type { Command, CommandContext } from './types.js';

export const activity: Command = {
  data: adminCommand('activity', 'Set or clear the bot presence (persists across restarts)')
    .addSubcommand((sub) =>
      sub
        .setName('set')
        .setDescription('Set the bot activity')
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
        )
        .addStringOption((o) =>
          o
            .setName('detail')
            .setDescription('Optional second line under the activity (not used with Custom)')
            .setRequired(false)
            .setMaxLength(128),
        ),
    )
    .addSubcommand((sub) => sub.setName('clear').setDescription('Remove the activity and go back to plain online')),

  async execute(interaction, ctx) {
    if (interaction.options.getSubcommand() === 'clear') return clear(interaction, ctx);
    return set(interaction, ctx);
  },
};

async function set(interaction: ChatInputCommandInteraction<'cached'>, ctx: CommandContext): Promise<void> {
  const type = interaction.options.getString('type', true) as ActivityKind;
  const text = interaction.options.getString('text', true).trim();
  const detail = interaction.options.getString('detail')?.trim();
  if (!text) {
    await interaction.reply({ embeds: [embed('error', 'Text is empty')], flags: MessageFlags.Ephemeral });
    return;
  }
  const saved: SavedPresence = {
    type,
    text,
    status: (interaction.options.getString('status') ?? 'online') as PresenceStatusKind,
    ...(detail && type !== 'Custom' ? { detail } : {}),
  };
  apply(ctx, saved);
  await ctx.store.update({ presence: saved });
  ctx.log.info(`/activity set ${saved.type} "${saved.text}"${saved.detail ? ` / "${saved.detail}"` : ''} (${saved.status}) by ${interaction.user.tag}`);

  let description = `**${saved.type}** ${saved.text}`;
  if (saved.detail) description += `\n${saved.detail}`;
  description += `\nStatus: \`${saved.status}\``;
  if (detail && type === 'Custom') description += '\n-# `detail` is ignored for Custom statuses.';
  await interaction.reply({ embeds: [embed('ok', 'Presence updated', description)], flags: MessageFlags.Ephemeral });
}

async function clear(interaction: ChatInputCommandInteraction<'cached'>, ctx: CommandContext): Promise<void> {
  apply(ctx, null);
  await ctx.store.update({ presence: null });
  ctx.log.info(`/activity clear by ${interaction.user.tag}`);
  await interaction.reply({
    embeds: [embed('ok', 'Presence cleared', 'No activity, status `online`.')],
    flags: MessageFlags.Ephemeral,
  });
}

function apply(ctx: CommandContext, saved: SavedPresence | null): void {
  const presence = buildPresence(saved);
  ctx.client.user.setPresence(presence);
  // Also sent on IDENTIFY if the gateway session has to be re-established.
  ctx.client.options.presence = presence;
}
