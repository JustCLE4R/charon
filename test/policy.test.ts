import { describe, expect, it } from 'vitest';
import {
  backoffDelay,
  decideOnVoiceStateChange,
  formatDuration,
  MANUAL_REJOIN_COOLDOWN_MS,
  type VoiceStateChangeInput,
} from '../src/voice/policy.js';

const TARGET = '111111111111111111';
const OTHER = '222222222222222222';

function input(overrides: Partial<VoiceStateChangeInput>): VoiceStateChangeInput {
  return {
    standbyActive: true,
    mode: 'auto-rejoin',
    targetChannelId: TARGET,
    oldChannelId: TARGET,
    newChannelId: null,
    selfInitiated: false,
    ...overrides,
  };
}

describe('decideOnVoiceStateChange: auto-rejoin', () => {
  it('rejoins after the 3s cooldown when manually disconnected', () => {
    expect(decideOnVoiceStateChange(input({ newChannelId: null }))).toEqual({
      action: 'rejoin',
      delayMs: MANUAL_REJOIN_COOLDOWN_MS,
      event: 'disconnected',
    });
    expect(MANUAL_REJOIN_COOLDOWN_MS).toBe(3000);
  });

  it('rejoins when moved to another channel', () => {
    expect(decideOnVoiceStateChange(input({ newChannelId: OTHER }))).toMatchObject({ action: 'rejoin', event: 'moved' });
  });
});

describe('decideOnVoiceStateChange: stay-disconnected', () => {
  it('stands down when manually disconnected', () => {
    expect(decideOnVoiceStateChange(input({ mode: 'stay-disconnected', newChannelId: null }))).toEqual({
      action: 'stand-down',
      event: 'disconnected',
    });
  });

  it('stands down when moved', () => {
    expect(decideOnVoiceStateChange(input({ mode: 'stay-disconnected', newChannelId: OTHER }))).toEqual({
      action: 'stand-down',
      event: 'moved',
    });
  });
});

describe('decideOnVoiceStateChange: ignored cases (both modes)', () => {
  for (const mode of ['auto-rejoin', 'stay-disconnected'] as const) {
    it(`${mode}: ignores everything while standby is inactive`, () => {
      expect(decideOnVoiceStateChange(input({ mode, standbyActive: false })).action).toBe('ignore');
      expect(decideOnVoiceStateChange(input({ mode, standbyActive: false, newChannelId: OTHER })).action).toBe('ignore');
    });

    it(`${mode}: ignores joining or staying in the target (mute/deaf toggles, reconnects)`, () => {
      expect(decideOnVoiceStateChange(input({ mode, oldChannelId: null, newChannelId: TARGET })).action).toBe('ignore');
      expect(decideOnVoiceStateChange(input({ mode, oldChannelId: TARGET, newChannelId: TARGET })).action).toBe('ignore');
      expect(decideOnVoiceStateChange(input({ mode, oldChannelId: OTHER, newChannelId: TARGET })).action).toBe('ignore');
    });

    it(`${mode}: ignores changes when the bot was not in the target`, () => {
      expect(decideOnVoiceStateChange(input({ mode, oldChannelId: OTHER, newChannelId: null })).action).toBe('ignore');
      expect(decideOnVoiceStateChange(input({ mode, oldChannelId: null, newChannelId: OTHER })).action).toBe('ignore');
    });

    it(`${mode}: ignores the bot's own leave during a reconnect`, () => {
      expect(decideOnVoiceStateChange(input({ mode, selfInitiated: true, newChannelId: null })).action).toBe('ignore');
    });

    it(`${mode}: still reacts to a move even during a self-initiated window`, () => {
      expect(decideOnVoiceStateChange(input({ mode, selfInitiated: true, newChannelId: OTHER })).action).not.toBe('ignore');
    });

    it(`${mode}: ignores when no target channel is saved`, () => {
      expect(decideOnVoiceStateChange(input({ mode, targetChannelId: null, oldChannelId: null })).action).toBe('ignore');
    });
  }
});

describe('backoffDelay', () => {
  it('goes 3s → 6s → 15s → 30s and caps at 30s', () => {
    expect([0, 1, 2, 3, 4, 50].map(backoffDelay)).toEqual([3000, 6000, 15000, 30000, 30000, 30000]);
  });

  it('treats bad input as the first step', () => {
    expect(backoffDelay(-1)).toBe(3000);
    expect(backoffDelay(Number.NaN)).toBe(3000);
  });
});

describe('formatDuration', () => {
  it('formats compound durations', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(59_999)).toBe('59s');
    expect(formatDuration(3_600_000)).toBe('1h');
    expect(formatDuration(((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000)).toBe('2d 3h 4m 5s');
  });
});
