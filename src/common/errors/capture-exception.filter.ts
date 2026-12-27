import { randomUUID } from 'node:crypto';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  CORRELATION_ID_HEADER,
  type CorrelationIdRequest,
} from '../correlation-id/correlation-id.middleware';
import { buildErrorBody, CaptureHttpError } from './error-body';
import { INTERNAL_ERROR_CODE, mapFrameworkError } from './map-framework-error';

export const AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;
/** PROVISIONAL. Retrying with the same Idempotency-Key can be 409 request_in_progress until the 120 s lease ends. */
export const STORAGE_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/**
 * NOT registered yet. Registering it changes existing responses: the body shape for every
 * error, and ValidationPipe failures from 400 to 422. 4xx without a rule of their own
 * become 400.
 */
@Catch()
export class CaptureExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(CaptureExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Partial<CorrelationIdRequest>>();
    const response = http.getResponse<Response>();

    let correlationId = request.correlationId;
    if (!correlationId) {
      correlationId = randomUUID();
      response.setHeader(CORRELATION_ID_HEADER, correlationId);
    }

    const { code, status } = mapFrameworkError(exception);

    if (code === INTERNAL_ERROR_CODE) {
      // Class name only: messages and stacks can carry SQL or request data.
      const kind =
        exception instanceof Error
          ? exception.constructor.name
          : typeof exception;
      this.logger.error(`Unhandled ${kind} correlationId=${correlationId}`);
      response.status(status).json({ code, correlationId });
      return;
    }

    if (code === 'auth.unavailable') {
      response.setHeader('Retry-After', AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS);
    }
    if (code === 'storage.unavailable') {
      response.setHeader('Retry-After', STORAGE_UNAVAILABLE_RETRY_AFTER_SECONDS);
    }
    const details =
      exception instanceof CaptureHttpError ? exception.details : undefined;
    response.status(status).json(buildErrorBody(code, correlationId, details));
  }
}
