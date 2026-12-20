import { isCanonicalUuid } from './canonical-uuid';

export type IdempotencyKeyResult =
  | { ok: true; key: string }
  | { ok: false; reason: 'missing' | 'not_a_string' | 'invalid_format' };

/** The key must be a canonical UUID (see isCanonicalUuid). Never throws. */
export function validateIdempotencyKey(value: unknown): IdempotencyKeyResult {
  if (value === undefined || value === null || value === '') {
    return { ok: false, reason: 'missing' };
  }
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  if (!isCanonicalUuid(value)) return { ok: false, reason: 'invalid_format' };
  return { ok: true, key: value };
}
