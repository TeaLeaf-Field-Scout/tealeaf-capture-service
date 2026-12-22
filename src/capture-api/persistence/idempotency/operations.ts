/** The five idempotency operations (lowercase words, the values the B1 CHECK accepts), in one place. */
export const IDEMPOTENCY_OPERATIONS = ['create', 'replace', 'restart', 'finalize', 'upload'] as const;
export type IdempotencyOperation = (typeof IDEMPOTENCY_OPERATIONS)[number];

export const isIdempotencyOperation = (value: unknown): value is IdempotencyOperation =>
  typeof value === 'string' && (IDEMPOTENCY_OPERATIONS as readonly string[]).includes(value);
