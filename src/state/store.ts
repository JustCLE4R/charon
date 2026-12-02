import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { silentLogger, type Logger } from '../logger.js';

export const RECONNECT_MODES = ['auto-rejoin', 'stay-disconnected'] as const;
export type ReconnectMode = (typeof RECONNECT_MODES)[number];

export const ACTIVITY_TYPES = ['Playing', 'Listening', 'Watching', 'Competing', 'Custom'] as const;
export type ActivityKind = (typeof ACTIVITY_TYPES)[number];

export const PRESENCE_STATUSES = ['online', 'idle', 'dnd'] as const;
export type PresenceStatusKind = (typeof PRESENCE_STATUSES)[number];

export interface SavedPresence {
  type: ActivityKind;
  text: string;
  status: PresenceStatusKind;
  /** Optional second line shown under the activity (ignored for Custom, whose text already uses it). */
  detail?: string;
}

export interface BotState {
  version: 1;
  guildId: string | null;
  channelId: string | null;
  standbyActive: boolean;
  mode: ReconnectMode;
  presence: SavedPresence | null;
  reconnectCount: number;
}

export function defaultState(): BotState {
  return {
    version: 1,
    guildId: null,
    channelId: null,
    standbyActive: false,
    mode: 'auto-rejoin',
    presence: null,
    reconnectCount: 0,
  };
}

const SNOWFLAKE = /^\d{15,25}$/;

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

/**
 * Turns whatever was on disk into a valid BotState. Unknown or malformed fields fall back to
 * defaults, so a hand-edited or older file never crashes the bot.
 */
export function sanitizeState(raw: unknown): BotState {
  const state = defaultState();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return state;
  const r = raw as Record<string, unknown>;

  if (typeof r.guildId === 'string' && SNOWFLAKE.test(r.guildId)) state.guildId = r.guildId;
  if (typeof r.channelId === 'string' && SNOWFLAKE.test(r.channelId)) state.channelId = r.channelId;
  if (typeof r.standbyActive === 'boolean') state.standbyActive = r.standbyActive;
  if (isOneOf(RECONNECT_MODES, r.mode)) state.mode = r.mode;
  if (typeof r.reconnectCount === 'number' && Number.isInteger(r.reconnectCount) && r.reconnectCount >= 0) {
    state.reconnectCount = r.reconnectCount;
  }
  const p = r.presence as Record<string, unknown> | null | undefined;
  if (
    p &&
    typeof p === 'object' &&
    isOneOf(ACTIVITY_TYPES, p.type) &&
    typeof p.text === 'string' &&
    p.text.trim() !== ''
  ) {
    state.presence = {
      type: p.type,
      text: p.text.slice(0, 128),
      status: isOneOf(PRESENCE_STATUSES, p.status) ? p.status : 'online',
    };
    if (typeof p.detail === 'string' && p.detail.trim() !== '' && p.type !== 'Custom') {
      state.presence.detail = p.detail.slice(0, 128);
    }
  }
  // Standby without a target is meaningless.
  if (!state.guildId || !state.channelId) state.standbyActive = false;
  return state;
}

/**
 * Typed JSON persistence with atomic writes: each save goes to a unique temp file in the same
 * directory, is fsynced, then renamed over the target, so a crash mid-write never leaves a
 * truncated state.json. Saves are serialized so the last update always wins on disk.
 */
export class StateStore {
  private state: BotState = defaultState();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly log: Logger = silentLogger,
  ) {}

  /** Loads state from disk. A missing file yields defaults; a corrupt one is moved aside. */
  async load(): Promise<BotState> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.log.info(`No state file at ${this.filePath}; starting with defaults`);
        this.state = defaultState();
        return this.get();
      }
      throw err;
    }
    try {
      this.state = sanitizeState(JSON.parse(text));
    } catch {
      const aside = `${this.filePath}.corrupt-${Date.now()}`;
      this.log.warn(`State file is not valid JSON; moving it to ${aside} and using defaults`);
      await fs.rename(this.filePath, aside).catch(() => undefined);
      this.state = defaultState();
    }
    return this.get();
  }

  /** Returns a copy of the current state. */
  get(): BotState {
    return structuredClone(this.state);
  }

  /** Applies a partial update in memory immediately and persists it. */
  async update(patch: Partial<Omit<BotState, 'version'>>): Promise<BotState> {
    this.state = sanitizeState({ ...this.state, ...patch });
    const snapshot = this.get();
    const write = this.writeChain.then(() => this.writeAtomic(snapshot));
    // Keep the chain alive even if one write fails; the caller still sees the error.
    this.writeChain = write.catch(() => undefined);
    await write;
    return snapshot;
  }

  /** Resolves once every queued write has finished. */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async writeAtomic(snapshot: BotState): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    const handle = await fs.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }
}
