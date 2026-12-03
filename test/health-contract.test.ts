/**
 * Contract test: fetch /health exactly the way Atlas does (backend/src/checker/http.ts) and
 * assert the response maps to the intended Atlas state:
 *   2xx + status "ok" → up, 2xx + status "degraded" → degraded, anything else → down.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateHealth } from '../src/health/evaluate.js';
import { startHealthServer, type HealthServerHandle } from '../src/health/server.js';
import type { VoiceStatusSnapshot } from '../src/voice/manager.js';

const ATLAS_HEADERS = {
  'user-agent': 'Atlas/1.0 (+https://status.yudistira.dev)',
  accept: 'application/json, text/plain, */*',
};

// Fixture secrets that live in the bot's state/config and must never appear in the body.
const GUILD_ID = '111111111111111111';
const CHANNEL_ID = '222222222222222222';
const USER_ID = '333333333333333333';
const BOT_TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.fixture.token-do-not-leak';

const NOW = 1_700_000_000_000;
const ALERT_MS = 60_000;

type Scenario = 'ok' | 'degraded' | 'down';

function snapshot(scenario: Scenario): VoiceStatusSnapshot {
  const base: VoiceStatusSnapshot = {
    standbyActive: true,
    mode: 'auto-rejoin',
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    connectionStatus: 'none',
    connectedToTarget: false,
    sessionStartedAt: null,
    disconnectedSince: null,
    nextReconnectAt: null,
    standbyActiveSince: NOW - 3_600_000,
    reconnectCount: 4,
  };
  switch (scenario) {
    case 'ok':
      return { ...base, connectionStatus: 'ready' as VoiceStatusSnapshot['connectionStatus'], connectedToTarget: true, sessionStartedAt: NOW - 1_000 };
    case 'degraded':
      return { ...base, disconnectedSince: NOW - 20_000, nextReconnectAt: NOW + 3_000 };
    case 'down':
      return { ...base, disconnectedSince: NOW - 65_000 };
  }
}

describe('health endpoint contract with Atlas', () => {
  let scenario: Scenario = 'ok';
  let handle: HealthServerHandle;

  beforeAll(async () => {
    handle = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      // Mirrors src/index.ts: the full VoiceStatusSnapshot (with IDs) is handed to evaluateHealth.
      evaluate: () =>
        evaluateHealth({
          gatewayReady: true,
          voice: { ...snapshot(scenario), userId: USER_ID, token: BOT_TOKEN } as VoiceStatusSnapshot,
          disconnectAlertMs: ALERT_MS,
          nowMs: NOW,
          uptimeSeconds: 7_200,
        }),
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  async function atlasCheck(): Promise<{ status: number; contentType: string; body: string; elapsedMs: number }> {
    const started = performance.now();
    const res = await fetch(`http://127.0.0.1:${handle.port}/health`, {
      method: 'GET',
      headers: ATLAS_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', body, elapsedMs: performance.now() - started };
  }

  const cases: Array<{ scenario: Scenario; httpStatus: number }> = [
    { scenario: 'ok', httpStatus: 200 },
    { scenario: 'degraded', httpStatus: 200 },
    { scenario: 'down', httpStatus: 503 },
  ];

  it.each(cases)('$scenario → HTTP $httpStatus', async ({ scenario: s, httpStatus }) => {
    scenario = s;
    const res = await atlasCheck();

    expect(res.status).toBe(httpStatus);
    expect(res.contentType).toContain('application/json');
    const parsed = JSON.parse(res.body) as Record<string, unknown>;
    expect(typeof parsed.status).toBe('string');
    expect(parsed.status).toBe(s);
    expect(res.elapsedMs).toBeLessThan(1_000);

    for (const secret of [GUILD_ID, CHANNEL_ID, USER_ID, BOT_TOKEN]) expect(res.body).not.toContain(secret);
    expect(res.body).not.toMatch(/Error/);
    expect(res.body).not.toMatch(/\bat .+:\d+:\d+/); // stack frames
  });
});
