import {
  ERROR_REGISTRY,
  type ErrorCode,
  type ErrorStatus,
} from './error-registry';

/** The only detail fields that may ever reach a client. */
export interface ErrorDetails {
  clientId?: string;
  restartAllowed?: boolean;
  retryAfterSeconds?: number;
}

export interface ErrorBody {
  code: ErrorCode;
  correlationId: string;
  details?: ErrorDetails;
}

/** Same character set as other opaque ids, so free text cannot pass through. */
const SAFE_CLIENT_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Copies whitelisted fields only, and only when the value has the expected shape.
 * Anything else (stacks, SQL, internal or Identity reasons) is dropped.
 */
function sanitizeDetails(details: object): ErrorDetails | undefined {
  const { clientId, restartAllowed, retryAfterSeconds } = details as Record<
    string,
    unknown
  >;
  const safe: ErrorDetails = {};
  if (typeof clientId === 'string' && SAFE_CLIENT_ID.test(clientId)) {
    safe.clientId = clientId;
  }
  if (typeof restartAllowed === 'boolean') {
    safe.restartAllowed = restartAllowed;
  }
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isSafeInteger(retryAfterSeconds) &&
    retryAfterSeconds >= 0
  ) {
    safe.retryAfterSeconds = retryAfterSeconds;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

export function getErrorStatus(code: ErrorCode): ErrorStatus {
  return ERROR_REGISTRY[code];
}

export function buildErrorBody(
  code: ErrorCode,
  correlationId: string,
  details?: ErrorDetails,
): ErrorBody {
  const safe = details && sanitizeDetails(details);
  return safe
    ? { code, correlationId, details: safe }
    : { code, correlationId };
}

export class CaptureHttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly details?: ErrorDetails,
  ) {
    super(code);
    this.name = 'CaptureHttpError';
  }
}
