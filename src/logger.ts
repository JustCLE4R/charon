export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, ...extra: unknown[]): void;
  info(msg: string, ...extra: unknown[]): void;
  warn(msg: string, ...extra: unknown[]): void;
  error(msg: string, ...extra: unknown[]): void;
  child(scope: string): Logger;
}

let currentLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function isLogLevel(value: string): value is LogLevel {
  return value in ORDER;
}

export function createLogger(scope = 'charon'): Logger {
  const write = (level: LogLevel, msg: string, extra: unknown[]): void => {
    if (ORDER[level] < ORDER[currentLevel]) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
    const sink = level === 'error' || level === 'warn' ? console.error : console.log;
    if (extra.length > 0) sink(line, ...extra);
    else sink(line);
  };
  return {
    debug: (msg, ...extra) => write('debug', msg, extra),
    info: (msg, ...extra) => write('info', msg, extra),
    warn: (msg, ...extra) => write('warn', msg, extra),
    error: (msg, ...extra) => write('error', msg, extra),
    child: (child) => createLogger(`${scope}:${child}`),
  };
}

/** A logger that discards everything; handy for tests. */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};
