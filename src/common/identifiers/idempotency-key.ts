export type IdempotencyKeyResult =
  | { ok: true; key: string }
  | { ok: false; reason: 'missing' | 'not_a_string' | 'invalid_format' };

const KEY_FORMAT = /^[A-Za-z0-9._-]{16,128}$/;

/**
 * 16 to 128 characters from A-Z a-z 0-9 . _ - (DTO spec). The key is opaque and compared
 * exactly, so case matters. Never throws.
 */
export function validateIdempotencyKey(value: unknown): IdempotencyKeyResult {
  if (value === undefined || value === null || value === '') {
    return { ok: false, reason: 'missing' };
  }
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  if (!KEY_FORMAT.test(value)) return { ok: false, reason: 'invalid_format' };
  return { ok: true, key: value };
}
