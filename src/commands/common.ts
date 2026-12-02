import { EmbedBuilder, InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';

export const COLORS = { ok: 0x2ecc71, warn: 0xf1c40f, error: 0xe74c3c, info: 0x5865f2 } as const;

/** Every command: guild-only, hidden from members without Manage Server. */
export function adminCommand(name: string, description: string): SlashCommandBuilder {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild);
}

export function embed(kind: keyof typeof COLORS, title: string, description?: string): EmbedBuilder {
  const e = new EmbedBuilder().setColor(COLORS[kind]).setTitle(title);
  if (description) e.setDescription(description);
  return e;
}
