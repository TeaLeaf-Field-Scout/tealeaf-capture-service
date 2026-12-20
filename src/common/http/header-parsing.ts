/**
 * Strict parsing of the request headers Capture reads. PROPOSED. Not wired to any route,
 * guard or module: nothing in the app reads these headers yet.
 *
 * Every function takes the raw header value and never throws. A header sent twice arrives
 * either as an array or as one comma separated string; both are refused.
 */
import { CaptureHttpError } from '../errors/error-body';
import { validateIdempotencyKey } from '../identifiers/idempotency-key';

export type DecimalHeaderResult =
  | { ok: true; value: number }
  | {
      ok: false;
      reason: 'missing' | 'not_a_string' | 'invalid_format' | 'out_of_range';
    };

export type HeaderValueResult =
  { ok: true; value: number } | { ok: false; error: CaptureHttpError };

export type IdempotencyKeyHeaderResult =
  { ok: true; key: string } | { ok: false; error: CaptureHttpError };

/** Canonical decimal: "0", or a digit 1 to 9 followed by digits. */
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;

/**
 * A non-negative integer in canonical decimal form, up to Number.MAX_SAFE_INTEGER. No
 * sign, leading zero, space, fraction, exponent or other base.
 */
export function parseDecimalHeaderInteger(value: unknown): DecimalHeaderResult {
  if (value === undefined || value === null || value === '') {
    return { ok: false, reason: 'missing' };
  }
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  if (!CANONICAL_DECIMAL.test(value)) {
    return { ok: false, reason: 'invalid_format' };
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed)
    ? { ok: true, value: parsed }
    : { ok: false, reason: 'out_of_range' };
}

/** 400 request_malformed. It never carries the rejected value. */
export function malformedHeaderError(): CaptureHttpError {
  return new CaptureHttpError('request_malformed');
}

/** Generations and manifest versions start at 1. */
function parseVersionHeader(value: unknown): HeaderValueResult {
  const parsed = parseDecimalHeaderInteger(value);
  return parsed.ok && parsed.value >= 1
    ? { ok: true, value: parsed.value }
    : { ok: false, error: malformedHeaderError() };
}

/** X-Generation. */
export function parseGenerationHeader(value: unknown): HeaderValueResult {
  return parseVersionHeader(value);
}

/** X-Manifest-Version. */
export function parseManifestVersionHeader(value: unknown): HeaderValueResult {
  return parseVersionHeader(value);
}

/** Idempotency-Key, by the rules of validateIdempotencyKey. */
export function parseIdempotencyKeyHeader(
  value: unknown,
): IdempotencyKeyHeaderResult {
  const checked = validateIdempotencyKey(value);
  return checked.ok
    ? { ok: true, key: checked.key }
    : { ok: false, error: malformedHeaderError() };
}
