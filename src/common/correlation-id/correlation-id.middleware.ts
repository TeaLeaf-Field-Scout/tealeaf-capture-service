import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const CORRELATION_ID_HEADER = 'X-Correlation-Id';

/** Letters, digits, hyphen and underscore only; 8 to 64 characters. */
const VALID_CORRELATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Express request with the correlation id attached by the middleware. */
export interface CorrelationIdRequest extends Request {
  correlationId: string;
}

export function isValidCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && VALID_CORRELATION_ID.test(value);
}

/**
 * Keeps a valid incoming X-Correlation-Id, otherwise generates a new one (the invalid value
 * is simply replaced and never logged). The id is stored on the request and echoed on the
 * response header, so it is present on every response, including 404 and validation errors.
 */
export function correlationIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const incoming = req.headers[CORRELATION_ID_HEADER.toLowerCase()];
  const correlationId = isValidCorrelationId(incoming) ? incoming : randomUUID();
  (req as CorrelationIdRequest).correlationId = correlationId;
  res.setHeader(CORRELATION_ID_HEADER, correlationId);
  next();
}
