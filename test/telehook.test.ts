import { describe, expect, it, vi } from 'vitest';
import { ConfigError, loadTeleHookConfig, normalizeTeleHookUrl, type TeleHookConfig } from '../src/config.js';
import { buildRequestId, TeleHookClient, truncateMessage } from '../src/services/telehook.js';

function config(overrides: Partial<TeleHookConfig> = {}): TeleHookConfig {
  return {
    url: 'https://telehook.example/api/send',
    chatIds: ['123456789', '-1001234567890'],
    authHeader: null,
    cooldownMs: 60_000,
    timeoutMs: 5_000,
    disabledReason: null,
    ...overrides,
  };
}

function okResponse(status = 200, sent = 2, failed = 0): Response {
  return new Response(JSON.stringify({ success: failed === 0, data: { total: sent + failed, sent, failed, results: [] } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TeleHookClient', () => {
  it('posts the exact teleHook JSON contract', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    const client = new TeleHookClient(config(), 'charon', undefined, fetchMock as unknown as typeof fetch);

    expect(await client.alert('outage', 'down for 60s')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://telehook.example/api/send');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-Request-Id']).toMatch(/^[\w.-]{1,64}$/);
    const body = JSON.parse(init.body as string);
    expect(Object.keys(body).sort()).toEqual(['chat_ids', 'message']); // teleHook rejects unknown props
    expect(body.chat_ids).toEqual(['123456789', '-1001234567890']);
    expect(body.message).toContain('[charon] down for 60s');
  });

  it('sends the optional proxy auth header', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    const client = new TeleHookClient(
      config({ authHeader: { name: 'Authorization', value: 'Basic abc' } }),
      'charon',
      undefined,
      fetchMock as unknown as typeof fetch,
    );
    await client.alert('info', 'hi');
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).Authorization).toBe('Basic abc');
  });

  it('dedupes alerts with the same key within the cooldown', async () => {
    let now = 1_000_000;
    const fetchMock = vi.fn(async () => okResponse());
    const client = new TeleHookClient(config(), 'charon', undefined, fetchMock as unknown as typeof fetch, () => now);

    expect(await client.alert('outage', 'a')).toBe(true);
    expect(await client.alert('outage', 'b')).toBe(false);
    expect(await client.alert('recovered', 'c')).toBe(true); // different key
    expect(await client.alert('outage', 'd', { force: true })).toBe(true);
    now += 60_001;
    expect(await client.alert('outage', 'e')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not burn the cooldown on a failed delivery', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(okResponse());
    const client = new TeleHookClient(config(), 'charon', undefined, fetchMock as unknown as typeof fetch);
    expect(await client.alert('outage', 'a')).toBe(false);
    expect(await client.alert('outage', 'a')).toBe(true);
  });

  it('treats 207 with partial success as sent and total failure as not sent', async () => {
    const partial = new TeleHookClient(config(), 'c', undefined, (async () => okResponse(207, 1, 1)) as typeof fetch);
    expect(await partial.alert('info', 'x')).toBe(true);
    const none = new TeleHookClient(config(), 'c', undefined, (async () => okResponse(207, 0, 2)) as typeof fetch);
    expect(await none.alert('info', 'x')).toBe(false);
  });

  it('never throws on HTTP errors', async () => {
    const res = new Response(JSON.stringify({ message: ['message must be a string'], statusCode: 400 }), { status: 400 });
    const client = new TeleHookClient(config(), 'c', undefined, (async () => res) as typeof fetch);
    expect(await client.alert('info', 'x')).toBe(false);
    expect(client.status().lastResult?.info).toContain('HTTP 400');
  });

  it('is a no-op when disabled', async () => {
    const fetchMock = vi.fn();
    const client = new TeleHookClient(
      config({ url: null, chatIds: [], disabledReason: 'TELEHOOK_URL is empty' }),
      'c',
      undefined,
      fetchMock as unknown as typeof fetch,
    );
    expect(client.enabled).toBe(false);
    expect(await client.alert('outage', 'x')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('truncates long messages to 4096 UTF-16 units and builds valid request IDs', () => {
    expect(truncateMessage('x'.repeat(5000))).toHaveLength(4096);
    expect(buildRequestId('manual-disconnect', 1700000000000)).toBe('charon-manual-disconnect-1700000000000');
  });
});

describe('teleHook config', () => {
  it('appends /api/send to a base URL and keeps a full endpoint as-is', () => {
    expect(normalizeTeleHookUrl('https://h.example')).toBe('https://h.example/api/send');
    expect(normalizeTeleHookUrl('https://h.example/prefix/')).toBe('https://h.example/prefix/api/send');
    expect(normalizeTeleHookUrl('http://h:3000/api/send')).toBe('http://h:3000/api/send');
  });

  it('disables cleanly when the URL or chat IDs are missing', () => {
    expect(loadTeleHookConfig({}).url).toBeNull();
    expect(loadTeleHookConfig({ TELEHOOK_URL: 'https://h' }).disabledReason).toMatch(/CHAT_IDS/);
  });

  it('validates chat IDs with the teleHook pattern', () => {
    const ok = loadTeleHookConfig({ TELEHOOK_URL: 'https://h', TELEHOOK_CHAT_IDS: '123, -1001234567890,123' });
    expect(ok.chatIds).toEqual(['123', '-1001234567890']);
    expect(() => loadTeleHookConfig({ TELEHOOK_URL: 'https://h', TELEHOOK_CHAT_IDS: '@user' })).toThrow(ConfigError);
  });
});
