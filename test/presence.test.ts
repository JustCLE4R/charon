import { ActivityType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { activity } from '../src/commands/activity.js';
import { buildPresence } from '../src/presence.js';
import { sanitizeState } from '../src/state/store.js';

describe('buildPresence', () => {
  it('clears to plain online with no activity', () => {
    expect(buildPresence(null)).toEqual({ status: 'online', activities: [] });
  });

  it('maps a normal activity and puts detail in state (the only extra field bots may set)', () => {
    expect(buildPresence({ type: 'Watching', text: 'the river', status: 'idle', detail: 'Styx' })).toEqual({
      status: 'idle',
      activities: [{ type: ActivityType.Watching, name: 'the river', state: 'Styx' }],
    });
  });

  it('omits state when there is no detail', () => {
    const [act] = buildPresence({ type: 'Playing', text: 'dead', status: 'online' }).activities ?? [];
    expect(act).not.toHaveProperty('state');
  });

  it('uses state for Custom status text', () => {
    expect(buildPresence({ type: 'Custom', text: 'rowing', status: 'dnd' }).activities).toEqual([
      { type: ActivityType.Custom, name: 'Custom Status', state: 'rowing' },
    ]);
  });
});

describe('presence persistence', () => {
  it('keeps detail for normal types and drops it for Custom', () => {
    expect(sanitizeState({ presence: { type: 'Watching', text: 'x', detail: 'y' } }).presence?.detail).toBe('y');
    expect(sanitizeState({ presence: { type: 'Custom', text: 'x', detail: 'y' } }).presence).not.toHaveProperty('detail');
  });
});

describe('/activity command shape', () => {
  it('has set and clear subcommands', () => {
    const json = activity.data.toJSON();
    const subs = (json.options ?? []).map((o) => o.name);
    expect(subs).toEqual(['set', 'clear']);
  });
});
