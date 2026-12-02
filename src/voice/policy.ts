import type { ReconnectMode } from '../state/store.js';

/** Delay before rejoining after a manual move/disconnect in auto-rejoin mode. */
export const MANUAL_REJOIN_COOLDOWN_MS = 3_000;

/** Exponential-ish backoff for network-level reconnects: 3s → 6s → 15s → 30s (cap). */
export const BACKOFF_STEPS_MS = [3_000, 6_000, 15_000, 30_000] as const;

export function backoffDelay(attempt: number): number {
  const step = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const idx = Math.min(step, BACKOFF_STEPS_MS.length - 1);
  return BACKOFF_STEPS_MS[idx]!;
}

export interface VoiceStateChangeInput {
  standbyActive: boolean;
  mode: ReconnectMode;
  targetChannelId: string | null;
  /** The bot's channel before the update (null = not in voice). */
  oldChannelId: string | null;
  /** The bot's channel after the update (null = not in voice). */
  newChannelId: string | null;
  /** True while the bot itself is tearing down its connection (e.g. a reconnect or shutdown). */
  selfInitiated: boolean;
}

export type VoiceStateDecision =
  | { action: 'ignore'; reason: string }
  | { action: 'rejoin'; delayMs: number; event: 'moved' | 'disconnected' }
  | { action: 'stand-down'; event: 'moved' | 'disconnected' };

/**
 * Decides what to do when Discord reports a change to the bot's own voice state.
 *
 * - Standby off → ignore.
 * - Now in the target channel, or never was in it → ignore (normal join/reconnect flow).
 * - Left the target (moved elsewhere or disconnected by someone):
 *     auto-rejoin       → rejoin after a short cooldown
 *     stay-disconnected → stand down (standbyActive = false) and alert
 */
export function decideOnVoiceStateChange(input: VoiceStateChangeInput): VoiceStateDecision {
  const { standbyActive, mode, targetChannelId, oldChannelId, newChannelId, selfInitiated } = input;

  if (!standbyActive) return { action: 'ignore', reason: 'standby inactive' };
  if (!targetChannelId) return { action: 'ignore', reason: 'no target channel' };
  if (newChannelId === targetChannelId) return { action: 'ignore', reason: 'in target channel' };
  if (oldChannelId !== targetChannelId) return { action: 'ignore', reason: 'was not in target channel' };
  if (selfInitiated && newChannelId === null) return { action: 'ignore', reason: 'self-initiated leave' };

  const event = newChannelId === null ? 'disconnected' : 'moved';
  if (mode === 'stay-disconnected') return { action: 'stand-down', event };
  return { action: 'rejoin', delayMs: MANUAL_REJOIN_COOLDOWN_MS, event };
}

/** Formats a duration like "2d 3h 4m 5s" (zero units omitted, seconds always shown if nothing else). */
export function formatDuration(ms: number): string {
  let s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86_400);
  s -= d * 86_400;
  const h = Math.floor(s / 3_600);
  s -= h * 3_600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || parts.length === 0) parts.push(`${s}s`);
  return parts.join(' ');
}
