import { createHash } from 'node:crypto';

/** DECIDED by Capture owner: keep idempotency records for 14 days. */
export const IDEMPOTENCY_RETENTION_DAYS = 14;

export const IDEMPOTENCY_KEY_MIN_LENGTH = 16;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

const KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Length 16 to 128, only letters, digits, hyphen and underscore. */
export function validateIdempotencyKey(key: unknown): boolean {
  return (
    typeof key === 'string' &&
    key.length >= IDEMPOTENCY_KEY_MIN_LENGTH &&
    key.length <= IDEMPOTENCY_KEY_MAX_LENGTH &&
    KEY_PATTERN.test(key)
  );
}

function canonicalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return value.toString();
    return value;
  }
  const toJson = (value as { toJSON?: () => unknown }).toJSON;
  if (typeof toJson === 'function') return canonicalize(toJson.call(value));
  if (Array.isArray(value)) return value.map(canonicalize);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item !== undefined) sorted[key] = canonicalize(item);
  }
  return sorted;
}

/** Stable JSON: object keys sorted at every level, array order kept. */
export function canonicalJson(payload: unknown): string {
  return JSON.stringify(canonicalize(payload));
}

/** sha256 hex of the canonical JSON of the payload. */
export function requestFingerprint(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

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
