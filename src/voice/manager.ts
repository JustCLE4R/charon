import {
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type VoiceConnection,
  type VoiceConnectionState,
} from '@discordjs/voice';
import { Events, PermissionFlagsBits, type Client, type VoiceState } from 'discord.js';
import type { Logger } from '../logger.js';
import type { TeleHookClient } from '../services/telehook.js';
import type { BotState, ReconnectMode, StateStore } from '../state/store.js';
import { backoffDelay, decideOnVoiceStateChange, formatDuration } from './policy.js';

/** How long to wait for a Disconnected connection to start recovering on its own. */
const DISCONNECT_GRACE_MS = 5_000;
/** How long a (re)join may take to reach Ready before we tear it down and back off. */
const READY_TIMEOUT_MS = 20_000;
/** Window after our own destroy() during which "left the channel" events are ours, not a human's. */
const SELF_LEAVE_WINDOW_MS = 10_000;
/** Safety net that notices a missing connection if every event-driven path somehow missed it. */
const WATCHDOG_INTERVAL_MS = 30_000;
/** Manual disconnects within this window escalate the rejoin delay (3s → 6s → 15s → 30s). */
const MANUAL_EVENT_WINDOW_MS = 120_000;

export interface VoiceManagerOptions {
  disconnectAlertMs: number;
  debug: boolean;
}

export interface VoiceStatusSnapshot {
  standbyActive: boolean;
  mode: ReconnectMode;
  guildId: string | null;
  channelId: string | null;
  connectionStatus: VoiceConnectionStatus | 'none';
  connectedToTarget: boolean;
  sessionStartedAt: number | null;
  disconnectedSince: number | null;
  nextReconnectAt: number | null;
  /** When standby was last switched on (or resumed after a restart) in this process; null while off. */
  standbyActiveSince: number | null;
  reconnectCount: number;
}

export type JoinResult = { ok: true } | { ok: false; error: string };

export class VoiceManager {
  private connection: VoiceConnection | null = null;
  private readonly instrumented = new WeakSet<VoiceConnection>();
  private connecting: Promise<void> | null = null;

  private reconnectTimer: NodeJS.Timeout | null = null;
  private nextReconnectAt: number | null = null;
  private reconnectAttempt = 0;
  private manualEvents: number[] = [];
  private selfLeaveUntil = 0;
  private lastError: string | null = null;

  private sessionStartedAt: number | null = null;
  private readyOnceForTarget = false;
  private disconnectedSince: number | null = null;
  private standbyActiveSince: number | null = null;
  private outageTimer: NodeJS.Timeout | null = null;
  private outageAlertSent = false;

  private watchdog: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    private readonly client: Client,
    private readonly store: StateStore,
    private readonly telehook: TeleHookClient,
    private readonly options: VoiceManagerOptions,
    private readonly log: Logger,
  ) {}

  // ---------------------------------------------------------------- lifecycle

  /** Wires Discord events. Call once, before login. */
  attach(): void {
    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => this.onVoiceStateUpdate(oldState, newState));
    // A gateway reconnect destroys voice adapters; make sure we come back once the shard is up.
    const nudge = (): void => {
      // The first ShardReady fires before ClientReady; resume() handles startup.
      if (!this.client.isReady()) return;
      if (this.shouldBeConnected() && !this.connection && !this.reconnectTimer) this.scheduleReconnect(1_000, 'gateway back');
    };
    this.client.on(Events.ShardResume, nudge);
    this.client.on(Events.ShardReady, nudge);
  }

  /** Called on ClientReady: resumes standby if it was active before the restart. */
  async resume(): Promise<void> {
    this.startWatchdog();
    const st = this.store.get();
    if (!this.shouldBeConnected(st)) {
      this.log.info('Standby is inactive; waiting for /join');
      return;
    }
    this.standbyActiveSince = Date.now();
    this.log.info(`Resuming standby in channel ${st.channelId} (guild ${st.guildId})`);
    await this.connectNow();
  }

  /** Tears down the voice connection without touching persisted standby state. */
  shutdown(): void {
    this.shuttingDown = true;
    this.clearReconnectTimer();
    this.clearOutage();
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.destroyConnection();
  }

  // ---------------------------------------------------------------- commands

  async join(guildId: string, channelId: string): Promise<JoinResult> {
    const previous = this.store.get();
    if (this.connection && previous.guildId && previous.guildId !== guildId) this.destroyConnection();

    await this.store.update({ guildId, channelId, standbyActive: true });
    this.standbyActiveSince = Date.now();
    this.clearReconnectTimer();
    this.clearOutage();
    this.reconnectAttempt = 0;
    this.manualEvents = [];
    this.lastError = null;
    // A fresh /join starts a new session; only drops while standby is already on count as reconnects.
    if (!previous.standbyActive || previous.channelId !== channelId || previous.guildId !== guildId) {
      this.readyOnceForTarget = false;
      this.sessionStartedAt = null;
    }

    await this.connectNow();
    // The gateway voice state for a channel move lands slightly after the connection is Ready.
    for (let i = 0; i < 20 && !this.isConnectedToTarget() && this.connection; i++) await sleep(250);
    if (this.isConnectedToTarget()) return { ok: true };
    return { ok: false, error: this.lastError ?? 'Connection is not ready yet; retrying in the background.' };
  }

  async leave(): Promise<boolean> {
    const wasActive = this.store.get().standbyActive;
    await this.store.update({ standbyActive: false });
    this.standbyActiveSince = null;
    this.clearReconnectTimer();
    this.clearOutage();
    this.sessionStartedAt = null;
    const hadConnection = this.connection !== null;
    this.destroyConnection();
    this.log.info('Standby stopped by /leave');
    return wasActive || hadConnection;
  }

  async setMode(mode: ReconnectMode): Promise<void> {
    await this.store.update({ mode });
    this.log.info(`Reconnect mode set to ${mode}`);
  }

  status(): VoiceStatusSnapshot {
    const st = this.store.get();
    return {
      standbyActive: st.standbyActive,
      mode: st.mode,
      guildId: st.guildId,
      channelId: st.channelId,
      connectionStatus: this.connection?.state.status ?? 'none',
      connectedToTarget: this.isConnectedToTarget(),
      sessionStartedAt: this.sessionStartedAt,
      disconnectedSince: this.disconnectedSince,
      nextReconnectAt: this.nextReconnectAt,
      standbyActiveSince: this.standbyActiveSince,
      reconnectCount: st.reconnectCount,
    };
  }

  // ---------------------------------------------------------------- connecting

  private shouldBeConnected(st: BotState = this.store.get()): st is BotState & { guildId: string; channelId: string } {
    return !this.shuttingDown && st.standbyActive && st.guildId !== null && st.channelId !== null;
  }

  private isConnectedToTarget(): boolean {
    const st = this.store.get();
    const conn = this.connection;
    if (!conn || conn.state.status !== VoiceConnectionStatus.Ready || !st.channelId) return false;
    const actual = st.guildId ? this.client.guilds.cache.get(st.guildId)?.members.me?.voice.channelId : undefined;
    return (actual ?? conn.joinConfig.channelId) === st.channelId;
  }

  private connectNow(): Promise<void> {
    if (!this.connecting) {
      this.connecting = this.doConnect()
        .catch((err: unknown) => {
          this.lastError = errorText(err);
          this.log.error(`Connect attempt failed: ${this.lastError}`);
          this.scheduleReconnect(this.nextBackoff(), 'connect error');
        })
        .finally(() => {
          this.connecting = null;
        });
    }
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const st = this.store.get();
    if (!this.shouldBeConnected(st)) return;
    this.clearReconnectTimer();
    this.markDown(false);

    const fail = (error: string): void => {
      this.lastError = error;
      this.log.warn(error);
      this.scheduleReconnect(this.nextBackoff(), 'target unavailable');
    };

    if (!this.client.isReady()) return fail('Discord client is not ready yet');
    const guild = this.client.guilds.cache.get(st.guildId);
    if (!guild || !guild.available) return fail(`Guild ${st.guildId} is not available`);
    const channel = await guild.channels.fetch(st.channelId).catch(() => null);
    if (!channel || !channel.isVoiceBased()) return fail(`Channel ${st.channelId} is missing or not a voice channel`);
    const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    const perms = me ? channel.permissionsFor(me) : null;
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
      return fail(`Missing View Channel/Connect permission for #${channel.name}`);
    }
    if (channel.full && !perms.has(PermissionFlagsBits.MoveMembers)) return fail(`#${channel.name} is full`);

    let conn = this.connection;
    if (conn && conn.state.status === VoiceConnectionStatus.Disconnected) {
      // Recreate rather than reuse a connection that failed to recover by itself.
      this.destroyConnection();
      conn = null;
    }
    if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) {
      // Healthy connection in the wrong channel (e.g. it was moved): move it back.
      if (!conn.rejoin({ channelId: st.channelId, selfDeaf: true, selfMute: true })) {
        this.destroyConnection();
        conn = null;
      }
    }
    if (!conn) {
      conn = joinVoiceChannel({
        guildId: guild.id,
        channelId: channel.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: true,
        debug: this.options.debug,
      });
      this.connection = conn;
      this.instrument(conn);
    }
    this.log.info(`Joining #${channel.name} (${channel.id}) in ${guild.name}`);

    try {
      await entersState(conn, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
      // An already-Ready connection (rejoin/move) emits no stateChange, so settle state here too.
      if (conn === this.connection) await this.onReady(conn);
    } catch {
      if (conn !== this.connection || !this.shouldBeConnected()) return;
      this.lastError = `Voice connection did not become ready within ${READY_TIMEOUT_MS / 1000}s`;
      this.log.warn(this.lastError);
      this.destroyConnection();
      this.scheduleReconnect(this.nextBackoff(), 'ready timeout');
    }
  }

  private instrument(conn: VoiceConnection): void {
    if (this.instrumented.has(conn)) return;
    this.instrumented.add(conn);
    conn.on('stateChange', (oldState, newState) => this.onConnectionState(conn, oldState, newState));
    conn.on('error', (err) => this.log.error(`Voice connection error: ${errorText(err)}`));
    if (this.options.debug) conn.on('debug', (msg) => this.log.debug(`[voice] ${msg}`));
  }

  private onConnectionState(conn: VoiceConnection, oldState: VoiceConnectionState, newState: VoiceConnectionState): void {
    if (conn !== this.connection) return; // stale connection we already replaced/destroyed
    if (oldState.status !== newState.status) this.log.debug(`Voice: ${oldState.status} → ${newState.status}`);

    switch (newState.status) {
      case VoiceConnectionStatus.Ready:
        void this.onReady(conn);
        break;
      case VoiceConnectionStatus.Disconnected:
        this.markDown(true);
        void this.onDisconnected(conn);
        break;
      case VoiceConnectionStatus.Destroyed:
        // Not initiated by us (we null `this.connection` first), e.g. the gateway shard dropped.
        this.connection = null;
        this.markDown(true);
        this.scheduleReconnect(this.nextBackoff(), 'voice connection destroyed');
        break;
      default:
        // Signalling/Connecting: a renegotiation; the session is not over yet, but start the outage clock.
        if (oldState.status === VoiceConnectionStatus.Ready) this.markDown(false);
    }
  }

  private async onDisconnected(conn: VoiceConnection): Promise<void> {
    // Give the library a chance to recover on its own (channel move, voice server change, resume).
    const recovering = await Promise.any([
      entersState(conn, VoiceConnectionStatus.Signalling, DISCONNECT_GRACE_MS),
      entersState(conn, VoiceConnectionStatus.Connecting, DISCONNECT_GRACE_MS),
    ]).then(
      () => true,
      () => false,
    );
    if (recovering || conn !== this.connection || this.shuttingDown) return;
    this.destroyConnection();
    if (this.shouldBeConnected()) this.scheduleReconnect(this.nextBackoff(), 'voice connection lost');
  }

  private async onReady(conn: VoiceConnection): Promise<void> {
    const st = this.store.get();
    if (!this.shouldBeConnected(st)) return;
    if (conn.joinConfig.channelId !== st.channelId) {
      // Ready, but somewhere else (moved). voiceStateUpdate decides what to do.
      this.markDown(true);
      return;
    }
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.lastError = null;

    const now = Date.now();
    const newSession = this.sessionStartedAt === null;
    if (newSession) {
      this.sessionStartedAt = now;
      if (this.readyOnceForTarget) {
        await this.store.update({ reconnectCount: st.reconnectCount + 1 }).catch((err: unknown) => {
          this.log.error(`Could not persist reconnect count: ${errorText(err)}`);
        });
      }
    }
    this.readyOnceForTarget = true;

    const downSince = this.disconnectedSince;
    const alerted = this.outageAlertSent;
    this.clearOutage();
    if (newSession) this.log.info(`Connected to target channel ${st.channelId} (self-muted, self-deafened)`);
    if (alerted && downSince !== null) {
      await this.telehook.alert(
        'recovered',
        `Reconnected to ${this.channelLabel(st.channelId)} after ${formatDuration(now - downSince)} of downtime.`,
        { force: true },
      );
    }
  }

  // ---------------------------------------------------------------- manual moves

  private onVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    if (this.shuttingDown || newState.id !== this.client.user?.id) return;
    const st = this.store.get();
    if (newState.guild.id !== st.guildId) return;

    const decision = decideOnVoiceStateChange({
      standbyActive: st.standbyActive,
      mode: st.mode,
      targetChannelId: st.channelId,
      oldChannelId: oldState.channelId,
      newChannelId: newState.channelId,
      selfInitiated: Date.now() < this.selfLeaveUntil,
    });
    this.log.debug(`voiceStateUpdate ${oldState.channelId} → ${newState.channelId}: ${decision.action}`);

    if (decision.action === 'rejoin') {
      const now = Date.now();
      this.manualEvents = this.manualEvents.filter((t) => now - t < MANUAL_EVENT_WINDOW_MS);
      this.manualEvents.push(now);
      // Plain 3s cooldown normally; escalate if someone keeps kicking the bot, to avoid rate limits.
      const delay = Math.max(decision.delayMs, backoffDelay(this.manualEvents.length - 1));
      this.log.warn(`Bot was ${decision.event} from the target channel; rejoining in ${delay / 1000}s (auto-rejoin)`);
      this.markDown(true);
      this.scheduleReconnect(delay, `manually ${decision.event}`);
    } else if (decision.action === 'stand-down') {
      void this.standDown(decision.event, newState).catch((err: unknown) => {
        this.log.error(`Stand-down failed: ${errorText(err)}`);
      });
    }
  }

  private async standDown(event: 'moved' | 'disconnected', newState: VoiceState): Promise<void> {
    const st = this.store.get();
    await this.store.update({ standbyActive: false });
    this.standbyActiveSince = null;
    this.clearReconnectTimer();
    this.clearOutage();
    this.sessionStartedAt = null;
    this.destroyConnection();

    const what = event === 'moved' ? `moved to ${this.channelLabel(newState.channelId)}` : 'disconnected';
    const msg =
      `Bot was manually ${what} from ${this.channelLabel(st.channelId)} in ${newState.guild.name}. ` +
      'Mode is stay-disconnected, so standby is now OFF. Use /join to resume.';
    this.log.warn(msg);
    await this.telehook.alert('manual-disconnect', msg);
  }

  // ---------------------------------------------------------------- outage tracking

  /** Marks the bot as not connected to the target and starts the outage alert clock. */
  private markDown(resetSession: boolean): void {
    if (resetSession) this.sessionStartedAt = null;
    if (!this.shouldBeConnected() || this.disconnectedSince !== null) return;
    this.disconnectedSince = Date.now();
    this.armOutageTimer();
  }

  private armOutageTimer(): void {
    if (this.outageTimer) clearTimeout(this.outageTimer);
    this.outageTimer = setTimeout(() => void this.onOutageThreshold(), this.options.disconnectAlertMs);
    this.outageTimer.unref();
  }

  private async onOutageThreshold(): Promise<void> {
    this.outageTimer = null;
    const since = this.disconnectedSince;
    if (since === null || !this.shouldBeConnected() || this.outageAlertSent) return;
    const st = this.store.get();
    const msg =
      `Not connected to ${this.channelLabel(st.channelId)} for ${formatDuration(Date.now() - since)}` +
      ` (mode ${st.mode}, attempt ${this.reconnectAttempt})` +
      (this.lastError ? `. Last error: ${this.lastError}` : '.');
    this.log.warn(msg);
    const sent = await this.telehook.alert('outage', msg);
    if (!sent) {
      // Disabled, throttled, or failed: check again later instead of giving up.
      if (this.disconnectedSince !== null && this.shouldBeConnected()) this.armOutageTimer();
      return;
    }
    if (this.disconnectedSince === null) {
      // Recovered while the alert was in flight.
      await this.telehook.alert('recovered', `Reconnected to ${this.channelLabel(st.channelId)}.`, { force: true });
    } else {
      this.outageAlertSent = true;
    }
  }

  private clearOutage(): void {
    if (this.outageTimer) clearTimeout(this.outageTimer);
    this.outageTimer = null;
    this.disconnectedSince = null;
    this.outageAlertSent = false;
  }

  // ---------------------------------------------------------------- helpers

  private nextBackoff(): number {
    return backoffDelay(this.reconnectAttempt++);
  }

  private scheduleReconnect(delayMs: number, reason: string): void {
    if (!this.shouldBeConnected()) return;
    this.clearReconnectTimer();
    this.nextReconnectAt = Date.now() + delayMs;
    this.log.info(`Reconnecting in ${Math.round(delayMs / 1000)}s (${reason})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
      if (this.connecting) {
        // A connect is in flight; re-check once it settles.
        void this.connecting.then(() => {
          if (!this.isConnectedToTarget()) this.scheduleReconnect(1_000, reason);
        });
        return;
      }
      void this.connectNow();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.nextReconnectAt = null;
  }

  private destroyConnection(): void {
    const conn = this.connection;
    this.connection = null; // first, so our own stateChange handler ignores the Destroyed event
    if (!conn || conn.state.status === VoiceConnectionStatus.Destroyed) return;
    this.selfLeaveUntil = Date.now() + SELF_LEAVE_WINDOW_MS;
    try {
      conn.destroy();
    } catch (err) {
      this.log.debug(`destroy() threw: ${errorText(err)}`);
    }
  }

  private startWatchdog(): void {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      if (!this.shouldBeConnected() || this.reconnectTimer || this.connecting) return;
      const st = this.store.get();
      const status = this.connection?.state.status;
      if (!this.connection || status === VoiceConnectionStatus.Destroyed) {
        this.markDown(true);
        this.scheduleReconnect(this.nextBackoff(), 'watchdog: no connection');
      } else if (status === VoiceConnectionStatus.Ready && !this.isConnectedToTarget() && st.mode === 'auto-rejoin') {
        this.markDown(true);
        this.scheduleReconnect(this.nextBackoff(), 'watchdog: not in target channel');
      }
    }, WATCHDOG_INTERVAL_MS);
    this.watchdog.unref();
  }

  private channelLabel(channelId: string | null): string {
    if (!channelId) return 'no channel';
    const ch = this.client.channels.cache.get(channelId);
    return ch && 'name' in ch && ch.name ? `#${ch.name} (${channelId})` : `channel ${channelId}`;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
