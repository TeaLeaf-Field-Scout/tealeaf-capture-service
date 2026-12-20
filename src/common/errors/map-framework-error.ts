import { BadRequestException, HttpException } from '@nestjs/common';
import { CaptureHttpError, getErrorStatus } from './error-body';
import type { ErrorCode } from './error-registry';

/**
 * Code of the generic 500 body. Deliberately NOT one of the registry codes: the registry
 * is the set of errors a client can act on, and this one only says "server fault".
 */
export const INTERNAL_ERROR_CODE = 'internal_error';

export type MappedError =
  | { code: ErrorCode; status: number }
  | { code: typeof INTERNAL_ERROR_CODE; status: 500 };

const INTERNAL: MappedError = { code: INTERNAL_ERROR_CODE, status: 500 };

function mapped(code: ErrorCode): MappedError {
  return { code, status: getErrorStatus(code) };
}

/** Any BadRequestException with a message array counts, including one thrown by hand. */
function isValidationError(error: HttpException): boolean {
  if (!(error instanceof BadRequestException)) return false;
  const response = error.getResponse();
  return (
    typeof response === 'object' &&
    Array.isArray((response as { message?: unknown }).message)
  );
}

function mapHttpException(error: HttpException): MappedError {
  const status = error.getStatus();
  if (status >= 500) return INTERNAL;
  switch (status) {
    // Fail-closed fallback only: real guards are expected to throw CaptureHttpError
    // with the exact registry code.
    case 401:
      return mapped('auth.token_invalid');
    case 403:
      return mapped('auth.forbidden');
    case 404:
      return mapped('not_found');
    case 413:
      return mapped('payload_too_large');
    case 415:
      return mapped('unsupported_media_type');
    case 429:
      return mapped('rate_limited');
    default:
      return mapped(
        isValidationError(error) ? 'validation_failed' : 'request_malformed',
      );
  }
}

/**
 * Picks the code and status for any thrown value. Only those two come out, so nothing
 * from the original error (message, stack, reason) can reach a response.
 *
 * The Express adapter usually wraps body-parser errors in an HttpException before a filter
 * sees them; the raw forms are handled too.
 */
export function mapFrameworkError(error: unknown): MappedError {
  if (error instanceof CaptureHttpError) return mapped(error.code);
  if (error instanceof HttpException) return mapHttpException(error);
  if (typeof error !== 'object' || error === null) return INTERNAL;

  const { type, status } = error as { type?: unknown; status?: unknown };
  if (type === 'entity.too.large') return mapped('payload_too_large');
  if (
    type === 'entity.parse.failed' ||
    (error instanceof SyntaxError && status === 400)
  ) {
    return mapped('request_malformed');
  }
  return INTERNAL;
}
