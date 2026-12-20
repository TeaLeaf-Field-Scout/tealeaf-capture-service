/** DECIDED by Capture owner: keep idempotency records for 14 days. */
export const IDEMPOTENCY_RETENTION_DAYS = 14;

// Key validation and request fingerprints live in ../identifiers.

export type IdempotencyRecord = {
  fingerprint: string;
  status: 'in_progress' | 'completed';
};

export type IdempotencyDecision =
  | { action: 'execute' }
  | { action: 'replay' }
  | {
      action: 'reject_key_reused';
      httpStatus: 422;
      code: 'idempotency_key_reused';
    }
  | {
      action: 'reject_in_progress';
      httpStatus: 409;
      code: 'request_in_progress';
    };

/**
 * Pure decision only. The caller turns it into an HTTP response.
 * Same key + different payload is rejected even while in progress.
 */
export function decideIdempotency(
  existing: IdempotencyRecord | undefined,
  incomingFingerprint: string,
): IdempotencyDecision {
  if (!existing) return { action: 'execute' };
  if (existing.fingerprint !== incomingFingerprint) {
    return {
      action: 'reject_key_reused',
      httpStatus: 422,
      code: 'idempotency_key_reused',
    };
  }
  if (existing.status === 'in_progress') {
    return {
      action: 'reject_in_progress',
      httpStatus: 409,
      code: 'request_in_progress',
    };
  }
  return { action: 'replay' };
}
