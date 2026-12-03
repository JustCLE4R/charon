import type { VoiceStatusSnapshot } from '../voice/manager.js';

export type HealthStatus = 'ok' | 'degraded' | 'down';
export type GatewayHealth = 'ready' | 'not-ready';
export type VoiceHealth = 'connected' | 'reconnecting' | 'disconnected';

export interface HealthEvaluationInput {
  gatewayReady: boolean;
  voice: Pick<VoiceStatusSnapshot, 'standbyActive' | 'connectedToTarget' | 'disconnectedSince' | 'connectionStatus' | 'nextReconnectAt' | 'standbyActiveSince'>;
  disconnectAlertMs: number;
  nowMs: number;
  uptimeSeconds: number;
}

export interface HealthPayload {
  status: HealthStatus;
  service: 'charon';
  timestamp: string;
  gateway: GatewayHealth;
  standby: boolean;
  voice: VoiceHealth;
  uptimeSeconds: number;
}

export interface HealthEvaluationResult {
  httpStatus: 200 | 503;
  payload: HealthPayload;
}

/**
 * Pure health evaluation reading only gateway readiness and VoiceManager's snapshot.
 * Never includes guild IDs, channel IDs, user IDs, tokens, or stack traces.
 */
export function evaluateHealth(input: HealthEvaluationInput): HealthEvaluationResult {
  const gateway: GatewayHealth = input.gatewayReady ? 'ready' : 'not-ready';
  const standby = input.voice.standbyActive;
  const timestamp = new Date(input.nowMs).toISOString();
  const uptimeSeconds = Math.max(0, Math.floor(input.uptimeSeconds));

  // When the bot should be connected but is not, measure the outage from disconnectedSince.
  // If no code path set it, fall back to the later of process start and standby activation,
  // so "should be connected, isn't, for longer than disconnectAlertMs" always reads as down.
  const processStartMs = input.nowMs - Math.max(0, input.uptimeSeconds) * 1000;
  const notConnectedSince =
    input.voice.disconnectedSince ?? Math.max(processStartMs, input.voice.standbyActiveSince ?? processStartMs);
  const outageExceeded = input.nowMs - notConnectedSince > input.disconnectAlertMs;

  let voice: VoiceHealth;
  if (input.voice.connectedToTarget) {
    voice = 'connected';
  } else if (
    standby &&
    input.gatewayReady &&
    (input.voice.nextReconnectAt !== null ||
      input.voice.connectionStatus === 'signalling' ||
      input.voice.connectionStatus === 'connecting' ||
      !outageExceeded)
  ) {
    voice = 'reconnecting';
  } else {
    voice = 'disconnected';
  }

  let status: HealthStatus;
  if (!input.gatewayReady) {
    status = 'down';
  } else if (!standby || input.voice.connectedToTarget) {
    status = 'ok';
  } else if (outageExceeded) {
    status = 'down';
  } else {
    status = 'degraded';
  }

  return {
    httpStatus: status === 'down' ? 503 : 200,
    payload: {
      status,
      service: 'charon',
      timestamp,
      gateway,
      standby,
      voice,
      uptimeSeconds,
    },
  };
}
