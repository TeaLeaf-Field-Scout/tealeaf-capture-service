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
import { buildErrorBody, CaptureHttpError, getErrorStatus } from './error-body';

export const AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/** Code of the generic 500 body. Deliberately not a registry code. */
export const INTERNAL_ERROR_CODE = 'internal_error';

/**
 * NOT registered yet. It catches everything, so Nest's own HttpExceptions (unknown route,
 * ValidationPipe, body too large) would become 500: map those before registering it.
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

    if (exception instanceof CaptureHttpError) {
      if (exception.code === 'auth.unavailable') {
        response.setHeader('Retry-After', AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS);
      }
      response
        .status(getErrorStatus(exception.code))
        .json(buildErrorBody(exception.code, correlationId, exception.details));
      return;
    }

    // Class name only: messages and stacks can carry SQL or request data.
    const kind =
      exception instanceof Error
        ? exception.constructor.name
        : typeof exception;
    this.logger.error(`Unhandled ${kind} correlationId=${correlationId}`);
    response.status(500).json({ code: INTERNAL_ERROR_CODE, correlationId });
  }
}
