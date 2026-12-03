import 'dotenv/config';
import { isLogLevel, type LogLevel } from './logger.js';

/** teleHook validates chat IDs against this exact pattern (see its api-reference.md). */
export const TELEHOOK_CHAT_ID_PATTERN = /^-?[1-9]\d{0,15}$/;

export interface TeleHookConfig {
  /** Full endpoint URL, always ending in `/api/send`; null when alerts are disabled. */
  url: string | null;
  chatIds: string[];
  /** Optional extra header for an auth proxy in front of teleHook, e.g. `Authorization: Basic ...`. */
  authHeader: { name: string; value: string } | null;
  /** Minimum gap between two alerts with the same dedup key. */
  cooldownMs: number;
  /** Per-request timeout; teleHook answers only after Telegram delivery, so this is generous. */
  timeoutMs: number;
  /** Why alerts are disabled, if they are. */
  disabledReason: string | null;
}

export interface AppConfig {
  discordToken: string;
  stateFile: string;
  logLevel: LogLevel;
  disconnectAlertMs: number;
  botName: string;
  healthHost: string;
  healthPort: number;
  telehook: TeleHookConfig;
}

export interface DeployConfig {
  discordToken: string;
  clientId: string;
  guildId: string | null;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function required(env: Env, key: string): string {
  const value = str(env, key);
  if (!value) throw new ConfigError(`Missing required environment variable ${key}`);
  return value;
}

function positiveInt(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${key} must be a positive integer (got "${raw}")`);
  }
  return value;
}

/** Accepts a base URL (`https://host`) or the full endpoint (`https://host/api/send`). */
export function normalizeTeleHookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`TELEHOOK_URL is not a valid URL: "${raw}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError('TELEHOOK_URL must use http or https');
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/api/send') ? path : `${path}/api/send`;
  return url.toString();
}

function parseAuthHeader(raw: string | undefined): TeleHookConfig['authHeader'] {
  if (!raw) return null;
  const idx = raw.indexOf(':');
  const name = idx > 0 ? raw.slice(0, idx).trim() : '';
  const value = idx > 0 ? raw.slice(idx + 1).trim() : '';
  if (!/^[A-Za-z0-9-]+$/.test(name) || !value) {
    throw new ConfigError('TELEHOOK_AUTH_HEADER must look like "Header-Name: value"');
  }
  return { name, value };
}

export function loadTeleHookConfig(env: Env = process.env): TeleHookConfig {
  const base = {
    cooldownMs: positiveInt(env, 'TELEHOOK_COOLDOWN_SECONDS', 300) * 1000,
    timeoutMs: positiveInt(env, 'TELEHOOK_TIMEOUT_SECONDS', 60) * 1000,
    authHeader: parseAuthHeader(str(env, 'TELEHOOK_AUTH_HEADER')),
  };
  const rawUrl = str(env, 'TELEHOOK_URL');
  if (!rawUrl) {
    return { ...base, url: null, chatIds: [], disabledReason: 'TELEHOOK_URL is empty' };
  }
  const chatIds = (str(env, 'TELEHOOK_CHAT_IDS') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (chatIds.length === 0) {
    return { ...base, url: null, chatIds: [], disabledReason: 'TELEHOOK_CHAT_IDS is empty' };
  }
  const invalid = chatIds.filter((id) => !TELEHOOK_CHAT_ID_PATTERN.test(id));
  if (invalid.length > 0) {
    throw new ConfigError(`TELEHOOK_CHAT_IDS contains invalid chat IDs: ${invalid.join(', ')}`);
  }
  return { ...base, url: normalizeTeleHookUrl(rawUrl), chatIds: [...new Set(chatIds)], disabledReason: null };
}

function portInt(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new ConfigError(`${key} must be an integer between 0 and 65535 (got "${raw}")`);
  }
  return value;
}

export function loadConfig(env: Env = process.env): AppConfig {
  const logLevel = (str(env, 'LOG_LEVEL') ?? 'info').toLowerCase();
  if (!isLogLevel(logLevel)) throw new ConfigError('LOG_LEVEL must be one of debug, info, warn, error');
  return {
    discordToken: required(env, 'DISCORD_TOKEN'),
    stateFile: str(env, 'STATE_FILE') ?? './data/state.json',
    logLevel,
    disconnectAlertMs: positiveInt(env, 'DISCONNECT_ALERT_SECONDS', 60) * 1000,
    botName: str(env, 'BOT_NAME') ?? 'charon',
    healthHost: str(env, 'HEALTH_HOST') ?? '0.0.0.0',
    healthPort: portInt(env, 'HEALTH_PORT', 8080),
    telehook: loadTeleHookConfig(env),
  };
}

export function loadDeployConfig(env: Env = process.env): DeployConfig {
  return {
    discordToken: required(env, 'DISCORD_TOKEN'),
    clientId: required(env, 'DISCORD_CLIENT_ID'),
    guildId: str(env, 'DISCORD_GUILD_ID') ?? null,
  };
}
