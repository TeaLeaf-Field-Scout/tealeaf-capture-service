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
 *
 * Idempotent: when the middleware is applied more than once (main.ts applies it globally and the Capture module
 * applies it again on its routes), a later run reuses the id an earlier run already set on the request object, so a
 * request gets ONE id. Only the server-side request property is reused (never a client header), and its format is
 * checked again, so a stray or invalid value is replaced as before.
 */
export function correlationIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const existing = (req as Partial<CorrelationIdRequest>).correlationId;
  if (isValidCorrelationId(existing)) {
    res.setHeader(CORRELATION_ID_HEADER, existing);
    next();
    return;
  }
  const incoming = req.headers[CORRELATION_ID_HEADER.toLowerCase()];
  const correlationId = isValidCorrelationId(incoming) ? incoming : randomUUID();
  (req as CorrelationIdRequest).correlationId = correlationId;
  res.setHeader(CORRELATION_ID_HEADER, correlationId);
  next();
}
