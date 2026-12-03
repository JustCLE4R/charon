import { describe, expect, it } from 'vitest';
import { evaluateHealth, type HealthEvaluationInput } from '../src/health/evaluate.js';
import { startHealthServer } from '../src/health/server.js';
import { silentLogger } from '../src/logger.js';

function makeInput(overrides: Partial<HealthEvaluationInput> = {}): HealthEvaluationInput {
  return {
    gatewayReady: true,
    voice: {
      standbyActive: true,
      connectedToTarget: true,
      disconnectedSince: null,
      connectionStatus: 'ready' as HealthEvaluationInput['voice']['connectionStatus'],
      nextReconnectAt: null,
      standbyActiveSince: null,
    },
    disconnectAlertMs: 60_000,
    nowMs: 1_700_000_000_000,
    uptimeSeconds: 123.9,
    ...overrides,
  };
}

describe('evaluateHealth', () => {
  it('returns ok (200) when gateway is ready and connected to target', () => {
    const res = evaluateHealth(makeInput());
    expect(res.httpStatus).toBe(200);
    expect(res.payload).toEqual({
      status: 'ok',
      service: 'charon',
      timestamp: '2023-11-14T22:13:20.000Z',
      gateway: 'ready',
      standby: true,
      voice: 'connected',
      uptimeSeconds: 123,
    });
  });

  it('returns ok (200) when gateway is ready and standby is off', () => {
    const res = evaluateHealth(
      makeInput({
        voice: {
          standbyActive: false,
          connectedToTarget: false,
          disconnectedSince: null,
          connectionStatus: 'none',
          nextReconnectAt: null,
          standbyActiveSince: null,
        },
      }),
    );
    expect(res.httpStatus).toBe(200);
    expect(res.payload.status).toBe('ok');
    expect(res.payload.standby).toBe(false);
    expect(res.payload.voice).toBe('disconnected');
  });

  it('returns degraded (200) when standby is on and reconnecting within disconnectAlertMs', () => {
    const now = 1_700_000_000_000;
    const res = evaluateHealth(
      makeInput({
        nowMs: now,
        voice: {
          standbyActive: true,
          connectedToTarget: false,
          disconnectedSince: now - 20_000,
          connectionStatus: 'none',
          nextReconnectAt: now + 3_000,
          standbyActiveSince: null,
        },
      }),
    );
    expect(res.httpStatus).toBe(200);
    expect(res.payload.status).toBe('degraded');
    expect(res.payload.voice).toBe('reconnecting');
  });

  it('returns down (503) when disconnected longer than disconnectAlertMs', () => {
    const now = 1_700_000_000_000;
    const res = evaluateHealth(
      makeInput({
        nowMs: now,
        voice: {
          standbyActive: true,
          connectedToTarget: false,
          disconnectedSince: now - 65_000,
          connectionStatus: 'none',
          nextReconnectAt: null,
          standbyActiveSince: null,
        },
      }),
    );
    expect(res.httpStatus).toBe(503);
    expect(res.payload.status).toBe('down');
    expect(res.payload.voice).toBe('disconnected');
  });

  it('returns down (503) when Discord gateway is not ready', () => {
    const res = evaluateHealth(makeInput({ gatewayReady: false }));
    expect(res.httpStatus).toBe(503);
    expect(res.payload.status).toBe('down');
    expect(res.payload.gateway).toBe('not-ready');
  });

  describe('standby on, not connected, disconnectedSince unset', () => {
    const now = 1_700_000_000_000;
    const notConnected = (standbyActiveSince: number | null, uptimeSeconds: number) =>
      makeInput({
        nowMs: now,
        uptimeSeconds,
        voice: {
          standbyActive: true,
          connectedToTarget: false,
          disconnectedSince: null,
          connectionStatus: 'none',
          nextReconnectAt: null,
          standbyActiveSince,
        },
      });

    it('returns down (503) once standby has been active longer than disconnectAlertMs', () => {
      const res = evaluateHealth(notConnected(now - 65_000, 3_600));
      expect(res.httpStatus).toBe(503);
      expect(res.payload.status).toBe('down');
      expect(res.payload.voice).toBe('disconnected');
    });

    it('returns degraded (200) while standby became active within disconnectAlertMs', () => {
      const res = evaluateHealth(notConnected(now - 20_000, 3_600));
      expect(res.httpStatus).toBe(200);
      expect(res.payload.status).toBe('degraded');
      expect(res.payload.voice).toBe('reconnecting');
    });

    it('falls back to process start: down (503) after disconnectAlertMs of uptime', () => {
      const res = evaluateHealth(notConnected(null, 120));
      expect(res.httpStatus).toBe(503);
      expect(res.payload.status).toBe('down');
    });

    it('falls back to process start: degraded (200) within disconnectAlertMs of boot', () => {
      const res = evaluateHealth(notConnected(null, 10));
      expect(res.httpStatus).toBe(200);
      expect(res.payload.status).toBe('degraded');
    });
  });
});

describe('startHealthServer', () => {
  it('serves 200 and 503 on GET /health, 404 elsewhere, and closes cleanly', async () => {
    let mode: 'ok' | 'down' = 'ok';
    const handle = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      evaluate: () => evaluateHealth(makeInput({ gatewayReady: mode === 'ok' })),
    });

    try {
      const okRes = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({ status: 'ok', service: 'charon' });

      mode = 'down';
      const downRes = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(downRes.status).toBe(503);
      expect(await downRes.json()).toMatchObject({ status: 'down', service: 'charon' });

      const notFound = await fetch(`http://127.0.0.1:${handle.port}/other`);
      expect(notFound.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it('answers 503 down without details when evaluate throws, and keeps serving', async () => {
    let fail = true;
    const errors: string[] = [];
    const log = { ...silentLogger, error: (msg: string) => errors.push(msg) };
    const handle = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      evaluate: () => {
        if (fail) throw new Error('boom: guild 123456789012345678');
        return evaluateHealth(makeInput());
      },
      log,
    });

    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toContain('application/json');
      const text = await res.text();
      const body = JSON.parse(text);
      expect(body).toEqual({ status: 'down', service: 'charon', timestamp: expect.any(String) });
      expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
      expect(text).not.toContain('boom');
      expect(text).not.toContain('123456789012345678');
      expect(errors.join('\n')).toContain('boom');

      fail = false;
      const next = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(next.status).toBe(200);
      expect(await next.json()).toMatchObject({ status: 'ok' });
    } finally {
      await handle.close();
    }
  });
});
