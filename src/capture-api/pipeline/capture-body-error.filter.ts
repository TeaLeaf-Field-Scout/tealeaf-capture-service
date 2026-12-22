import { type ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';
import { correlationIdMiddleware } from '../../common/correlation-id/correlation-id.middleware';
import { CAPTURE_ROUTE_PATH } from '../capture-api.config';
import { CaptureApiExceptionFilter } from './capture-api-exception.filter';
import type { CaptureRequest } from './request-context';

/**
 * The body parser runs before the route (and before the route's own filter), so its errors (413, malformed JSON)
 * never reach the B2 error filter; Nest hands them to the global filters as HttpExceptions. This filter, registered
 * by CaptureApiModule, shapes what reaches it for a Capture path (only pre-route failures can: every exception
 * inside a route is caught by the route's own filter first) into the registry body (`code`, `correlationId`) and
 * leaves every other path to Nest's default behaviour. It adds nothing else to the application.
 */
@Catch()
export class CaptureBodyErrorFilter extends BaseExceptionFilter {
  private readonly capture = new CaptureApiExceptionFilter();

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<CaptureRequest>();
    const path = typeof request?.path === 'string' ? request.path : '';
    if (!CAPTURE_ROUTE_PATH.test(path)) {
      super.catch(exception, host);
      return;
    }
    // The correlation id middleware has not run yet for this request: run it now (a valid incoming id is kept).
    if (!request.correlationId) correlationIdMiddleware(request as Request, http.getResponse<Response>(), () => undefined);
    this.capture.catch(exception, host);
  }
}
