import { MessageFlags, time, TimestampStyles } from 'discord.js';
import { formatDuration } from '../voice/policy.js';
import { adminCommand, embed } from './common.js';
import type { Command } from './types.js';

export const status: Command = {
  data: adminCommand('status', 'Show voice standby status'),

  async execute(interaction, ctx) {
    const s = ctx.voice.status();
    const th = ctx.telehook.status();
    const now = Date.now();

    let connection: string;
    if (s.connectedToTarget) connection = '🟢 Connected';
    else if (!s.standbyActive) connection = '⚪ Standby off';
    else if (s.disconnectedSince !== null) connection = `🔴 Disconnected for ${formatDuration(now - s.disconnectedSince)}`;
    else connection = `🟡 ${s.connectionStatus}`;
    if (s.nextReconnectAt) {
      connection += `\nNext attempt ${time(Math.ceil(s.nextReconnectAt / 1000), TimestampStyles.RelativeTime)}`;
    }

    const target = s.channelId ? `<#${s.channelId}>` : '—';
    const uptime = s.sessionStartedAt ? formatDuration(now - s.sessionStartedAt) : '—';
    let alerts = th.enabled ? `✅ ${th.detail}` : `❌ ${th.detail}`;
    if (th.lastResult) {
      const when = time(Math.floor(th.lastResult.at / 1000), TimestampStyles.RelativeTime);
      alerts += `\nLast delivery ${th.lastResult.ok ? 'succeeded' : `failed (${th.lastResult.info})`} ${when}`;
    }

    const color = s.connectedToTarget ? 'ok' : s.standbyActive ? 'warn' : 'info';
    const e = embed(color, 'Voice standby status').addFields(
      { name: 'Connection', value: connection, inline: true },
      { name: 'Target channel', value: target, inline: true },
      { name: 'Session uptime', value: uptime, inline: true },
      { name: 'Reconnects', value: String(s.reconnectCount), inline: true },
      { name: 'Mode', value: `\`${s.mode}\``, inline: true },
      { name: 'Standby', value: s.standbyActive ? 'on' : 'off', inline: true },
      { name: 'teleHook alerts', value: alerts.slice(0, 1024) },
    );
    await interaction.reply({ embeds: [e], flags: MessageFlags.Ephemeral });
  },
};
