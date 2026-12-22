import { type ArgumentsHost, Catch, type ExceptionFilter } from '@nestjs/common';
import { CaptureExceptionFilter } from '../../common/errors/capture-exception.filter';
import { CaptureHttpError } from '../../common/errors/error-body';

/**
 * The B2 error filter. Attached to B2 routes (never global). Body: code, correlationId, safe details. It reuses the
 * merged CaptureExceptionFilter (whitelist, 500 internal_error without internals, Retry-After on 503) and adds one
 * rule: an authentication or authorization error NEVER carries details, so a scope denial discloses no estate or
 * division (corrected ruling 3 of Revision 7.4).
 */
@Catch()
export class CaptureApiExceptionFilter implements ExceptionFilter {
  private readonly inner = new CaptureExceptionFilter();

  catch(exception: unknown, host: ArgumentsHost): void {
    const scrubbed =
      exception instanceof CaptureHttpError &&
      exception.code.startsWith('auth.') &&
      exception.details
        ? new CaptureHttpError(exception.code)
        : exception;
    this.inner.catch(scrubbed, host);
  }
}
