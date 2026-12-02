import type { TeleHookConfig } from '../config.js';
import { silentLogger, type Logger } from '../logger.js';

/**
 * Client for teleHook (https://github.com/JustCLE4R/teleHook).
 *
 * Contract (docs/api-reference.md):
 *   POST {base}/api/send
 *   Content-Type: application/json
 *   X-Request-Id: optional, must match ^[\w.-]{1,64}$
 *   Body: { "chat_ids": ["123", "-100..."], "message": "plain text, <= 4096 UTF-16 units" }
 *   Unknown body properties are rejected, so only these two fields are sent.
 *   200 = every chat got it, 207 = some/all chats failed (check data.results).
 *   teleHook has no auth of its own; an optional header covers an auth proxy in front of it.
 */

export const TELEHOOK_MAX_MESSAGE_LENGTH = 4096;

export type AlertKind = 'outage' | 'recovered' | 'manual-disconnect' | 'fatal' | 'gateway-error' | 'info';

interface SendResult {
  chat_id: string;
  success: boolean;
  error?: string;
  warnings?: string[];
}

interface SendResponse {
  success?: boolean;
  message?: unknown;
  data?: { total?: number; sent?: number; failed?: number; results?: SendResult[] };
}

export interface AlertOptions {
  /** Dedup key; alerts sharing a key are throttled by the cooldown. Defaults to the kind. */
  key?: string;
  /** Skip the cooldown (still never throws). */
  force?: boolean;
}

type FetchLike = typeof fetch;

export interface TeleHookStatus {
  enabled: boolean;
  detail: string;
  lastResult: { at: number; ok: boolean; info: string } | null;
}

const ICONS: Record<AlertKind, string> = {
  outage: '🔴',
  recovered: '🟢',
  'manual-disconnect': '🟠',
  fatal: '💥',
  'gateway-error': '⚠️',
  info: 'ℹ️',
};

export function truncateMessage(message: string, max = TELEHOOK_MAX_MESSAGE_LENGTH): string {
  if (message.length <= max) return message;
  const suffix = '… [truncated]';
  return message.slice(0, max - suffix.length) + suffix;
}

export function buildRequestId(kind: string, now = Date.now()): string {
  return `charon-${kind}-${now}`.replace(/[^\w.-]/g, '_').slice(0, 64);
}

export class TeleHookClient {
  private readonly lastSent = new Map<string, number>();
  private lastResult: TeleHookStatus['lastResult'] = null;

  constructor(
    private readonly config: TeleHookConfig,
    private readonly botName: string,
    private readonly log: Logger = silentLogger,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {
    if (!config.url) log.warn(`teleHook alerts disabled: ${config.disabledReason ?? 'not configured'}`);
  }

  get enabled(): boolean {
    return this.config.url !== null;
  }

  status(): TeleHookStatus {
    return {
      enabled: this.enabled,
      detail: this.enabled
        ? `${this.config.chatIds.length} chat(s), cooldown ${Math.round(this.config.cooldownMs / 1000)}s`
        : `disabled (${this.config.disabledReason ?? 'not configured'})`,
      lastResult: this.lastResult,
    };
  }

  /**
   * Sends an alert. Never throws. Resolves to true if teleHook accepted it for at least one chat,
   * false if disabled, throttled, or failed.
   */
  async alert(kind: AlertKind, text: string, options: AlertOptions = {}): Promise<boolean> {
    if (!this.config.url) {
      this.log.debug(`(disabled) would send ${kind} alert: ${text}`);
      return false;
    }
    const key = options.key ?? kind;
    const now = this.now();
    const last = this.lastSent.get(key);
    if (!options.force && last !== undefined && now - last < this.config.cooldownMs) {
      this.log.info(`Suppressed ${kind} alert (key "${key}" is in cooldown)`);
      return false;
    }
    // Reserve the slot before awaiting, so concurrent callers don't double-send.
    this.lastSent.set(key, now);

    const message = truncateMessage(`${ICONS[kind]} [${this.botName}] ${text}`);
    const ok = await this.post(kind, message);
    if (!ok) {
      // Let a retry through sooner after a failed delivery.
      if (last === undefined) this.lastSent.delete(key);
      else this.lastSent.set(key, last);
    }
    return ok;
  }

  private async post(kind: AlertKind, message: string): Promise<boolean> {
    const url = this.config.url!;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Request-Id': buildRequestId(kind, this.now()),
    };
    if (this.config.authHeader) headers[this.config.authHeader.name] = this.config.authHeader.value;

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ chat_ids: this.config.chatIds, message }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      const body = (await res.json().catch(() => null)) as SendResponse | null;

      if (res.status === 200 || res.status === 207) {
        const data = body?.data;
        const sent = data?.sent ?? (res.status === 200 ? this.config.chatIds.length : 0);
        const failures = (data?.results ?? []).filter((r) => !r.success);
        for (const f of failures) this.log.warn(`teleHook could not deliver to ${f.chat_id}: ${f.error ?? 'unknown error'}`);
        for (const r of data?.results ?? []) {
          for (const w of r.warnings ?? []) this.log.debug(`teleHook warning for ${r.chat_id}: ${w}`);
        }
        const ok = sent > 0;
        this.record(ok, `HTTP ${res.status}: sent ${sent}/${this.config.chatIds.length}`);
        if (ok) this.log.info(`Sent ${kind} alert via teleHook (${sent}/${this.config.chatIds.length} chats)`);
        return ok;
      }

      const detail = Array.isArray(body?.message) ? body.message.join('; ') : String(body?.message ?? res.statusText);
      const retryAfter = res.headers.get('retry-after');
      this.record(false, `HTTP ${res.status}: ${detail}`);
      this.log.error(
        `teleHook rejected ${kind} alert: HTTP ${res.status} ${detail}${retryAfter ? ` (retry after ${retryAfter}s)` : ''}`,
      );
      return false;
    } catch (err) {
      const info = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      this.record(false, info);
      this.log.error(`teleHook request failed for ${kind} alert: ${info}`);
      return false;
    }
  }

  private record(ok: boolean, info: string): void {
    this.lastResult = { at: this.now(), ok, info };
  }
}
