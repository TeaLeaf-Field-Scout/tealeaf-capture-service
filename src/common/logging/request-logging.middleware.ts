import type { LoggerService } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { CorrelationIdRequest } from '../correlation-id/correlation-id.middleware';

const HEALTH_PATH_PREFIX = '/api/v1/health';

/** Path only: the query string is dropped because it can hold tokens or personal data. */
export function pathWithoutQuery(url: string): string {
  const index = url.indexOf('?');
  return index === -1 ? url : url.slice(0, index);
}

function isHealthPath(path: string): boolean {
  return (
    path === HEALTH_PATH_PREFIX || path.startsWith(`${HEALTH_PATH_PREFIX}/`)
  );
}

/**
 * One log line per request, written when the response is finished:
 *   GET /api/v1/things 200 12ms correlationId=<id>
 * Only method, path (no query), status, duration and correlation id are logged. Headers,
 * cookies, authorization and request/response bodies are never read here.
 * Health routes log at debug level, everything else at log level.
 * Register it right after the correlation-id middleware.
 */
export function createRequestLoggingMiddleware(
  logger: Pick<LoggerService, 'log' | 'debug'>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const path = pathWithoutQuery(req.originalUrl ?? req.url);
      const correlationId = (req as Partial<CorrelationIdRequest>)
        .correlationId;
      const line = `${req.method} ${path} ${res.statusCode} ${Math.round(durationMs)}ms correlationId=${correlationId ?? '-'}`;
      if (isHealthPath(path)) {
        logger.debug?.(line);
      } else {
        logger.log(line);
      }
    });
    next();
  };
}
