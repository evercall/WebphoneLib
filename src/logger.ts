import { IncomingMessage } from 'sip.js/lib/core';

interface ILoggerConnector {
  level: string;
  message: string | IncomingMessage | unknown;
  context: unknown;
}

type LoggerConnector = (connector: ILoggerConnector) => void;
export type LogLevel = 'error' | 'warn' | 'info' | 'verbose' | 'debug';

class Logger {
  private static readonly levels: Record<LogLevel, number> = {
    error: 4,
    warn: 3,
    info: 2,
    verbose: 1,
    debug: 0
  } as const;

  private static getLevelIdx(level: LogLevel) {
    const idx = Logger.levels[level];
    return idx === undefined ? 0 : idx;
  }

  public level: LogLevel = 'info';
  public connector?: LoggerConnector;

  constructor(level: LogLevel, connector?: LoggerConnector) {
    this.level = level;

    if (connector) {
      this.connector = connector;
    }
  }

  public error(message: string | IncomingMessage | unknown, context: unknown) {
    this.log('error', message, context);
  }

  public warn(message: string | IncomingMessage | unknown, context: unknown) {
    this.log('warn', message, context);
  }

  public info(message: string | IncomingMessage | unknown, context: unknown) {
    this.log('info', message, context);
  }

  public debug(message: string | IncomingMessage | unknown, context: unknown) {
    this.log('debug', message, context);
  }

  public verbose(message: string | IncomingMessage | unknown, context: unknown) {
    this.log('verbose', message, context);
  }

  public log(level: LogLevel, message: string | IncomingMessage | unknown, context: unknown) {
    const levelIdx = Logger.getLevelIdx(level);
    const thresholdIdx = Logger.getLevelIdx(this.level);
    if (this.connector && levelIdx >= thresholdIdx) {
      this.connector({ level, message, context });
    }
  }
}

export const log = new Logger('info');
