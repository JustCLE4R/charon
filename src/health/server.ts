import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { silentLogger, type Logger } from '../logger.js';
import type { HealthEvaluationResult } from './evaluate.js';

export interface HealthServerHandle {
  server: Server;
  port: number;
  close(): Promise<void>;
}

/**
 * Tiny built-in HTTP server serving only `GET /health` for Docker healthchecks and Atlas.
 * All other paths return 404.
 */
export async function startHealthServer(options: {
  host: string;
  port: number;
  evaluate: () => HealthEvaluationResult;
  log?: Logger;
}): Promise<HealthServerHandle> {
  const log = options.log ?? silentLogger;

  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' || pathname !== '/health') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    let httpStatus: number;
    let body: object;
    try {
      const result = options.evaluate();
      httpStatus = result.httpStatus;
      body = result.payload;
    } catch (err) {
      // Never let a health-check bug crash the bot, and never leak error details to callers.
      log.error(`Health evaluation failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      httpStatus = 503;
      body = { status: 'down', service: 'charon', timestamp: new Date().toISOString() };
    }
    res.writeHead(httpStatus, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(body));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;
  log.info(`Health server listening on http://${options.host}:${boundPort}/health`);

  return {
    server,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
