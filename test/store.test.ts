import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultState, sanitizeState, StateStore } from '../src/state/store.js';

const GUILD = '123456789012345678';
const CHANNEL = '234567890123456789';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'charon-store-'));
  file = path.join(dir, 'nested', 'state.json');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('StateStore', () => {
  it('starts with defaults when the file does not exist', async () => {
    const store = new StateStore(file);
    expect(await store.load()).toEqual(defaultState());
  });

  it('persists updates and reloads them in a new instance (survives restarts)', async () => {
    const a = new StateStore(file);
    await a.load();
    await a.update({ guildId: GUILD, channelId: CHANNEL, standbyActive: true, mode: 'stay-disconnected' });
    await a.update({ presence: { type: 'Watching', text: 'the uptime counter', status: 'idle' }, reconnectCount: 4 });

    const b = new StateStore(file);
    const loaded = await b.load();
    expect(loaded).toEqual({
      version: 1,
      guildId: GUILD,
      channelId: CHANNEL,
      standbyActive: true,
      mode: 'stay-disconnected',
      presence: { type: 'Watching', text: 'the uptime counter', status: 'idle' },
      reconnectCount: 4,
    });
  });

  it('writes atomically: valid JSON on disk and no temp files left behind', async () => {
    const store = new StateStore(file);
    await store.load();
    await store.update({ guildId: GUILD, channelId: CHANNEL, standbyActive: true });
    const entries = await fs.readdir(path.dirname(file));
    expect(entries).toEqual(['state.json']);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).standbyActive).toBe(true);
  });

  it('serializes concurrent updates so the last one wins on disk', async () => {
    const store = new StateStore(file);
    await store.load();
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.update({ reconnectCount: i })));
    await store.flush();
    const reloaded = await new StateStore(file).load();
    expect(reloaded.reconnectCount).toBe(24);
  });

  it('moves a corrupt file aside and falls back to defaults', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"standbyActive": tru');
    const store = new StateStore(file);
    expect(await store.load()).toEqual(defaultState());
    const entries = await fs.readdir(path.dirname(file));
    expect(entries.some((e) => e.startsWith('state.json.corrupt-'))).toBe(true);
  });

  it('returns copies, so callers cannot mutate internal state', async () => {
    const store = new StateStore(file);
    await store.load();
    const snapshot = store.get();
    snapshot.standbyActive = true;
    snapshot.mode = 'stay-disconnected';
    expect(store.get()).toEqual(defaultState());
  });
});

describe('sanitizeState', () => {
  it('drops invalid fields and keeps valid ones', () => {
    const s = sanitizeState({
      guildId: GUILD,
      channelId: 'not-a-snowflake',
      standbyActive: true,
      mode: 'yolo',
      reconnectCount: -3,
      presence: { type: 'Streaming', text: 'x' },
    });
    expect(s.guildId).toBe(GUILD);
    expect(s.channelId).toBeNull();
    expect(s.standbyActive).toBe(false); // no channel → standby can't be active
    expect(s.mode).toBe('auto-rejoin');
    expect(s.reconnectCount).toBe(0);
    expect(s.presence).toBeNull();
  });

  it('defaults presence status to online', () => {
    const s = sanitizeState({ presence: { type: 'Custom', text: 'brb' } });
    expect(s.presence).toEqual({ type: 'Custom', text: 'brb', status: 'online' });
  });

  it('handles non-object input', () => {
    expect(sanitizeState(null)).toEqual(defaultState());
    expect(sanitizeState([1, 2])).toEqual(defaultState());
    expect(sanitizeState('hello')).toEqual(defaultState());
  });
});
