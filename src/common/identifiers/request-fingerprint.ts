import { createHash } from 'node:crypto';

/**
 * Only these four fields are hashed. Headers (Idempotency-Key, correlation id and any
 * other) are never part of the fingerprint, even if the object passed in carries them.
 */
export interface FingerprintInput {
  method: string;
  /** The template, e.g. /items/:itemId, not the concrete URL. */
  routeTemplate: string;
  pathParams?: Readonly<Record<string, string>>;
  body?: unknown;
}

/**
 * JSON with sorted keys and no whitespace. The text is built directly, not through a
 * sorted copy, so that a "__proto__" key cannot be lost. Values JSON cannot represent
 * faithfully throw, because they would let two different requests hash the same.
 */
function serialize(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (
    typeof value !== 'object' ||
    value instanceof Map ||
    value instanceof Set
  ) {
    throw new TypeError('Value cannot be fingerprinted');
  }
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON === 'function') return serialize(toJSON.call(value));
  if (Array.isArray(value)) {
    const items = Array.from(value, (item) =>
      item === undefined ? 'null' : serialize(item),
    );
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${serialize(record[key])}`);
  return `{${members.join(',')}}`;
}

/** SHA-256 hex. An absent body differs from null and from {}. */
export function computeRequestFingerprint(input: FingerprintInput): string {
  const { method, routeTemplate, pathParams = {}, body } = input;
  return createHash('sha256')
    .update(serialize({ method, routeTemplate, pathParams, body }))
    .digest('hex');
}
