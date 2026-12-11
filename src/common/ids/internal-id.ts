import { randomUUID } from 'node:crypto';

/**
 * DECIDED by Capture owner: internal IDs are UUID v4.
 * Internal only, never shown to the phone. It can change later because the
 * phone only sees business IDs.
 */
export function newInternalId(): string {
  return randomUUID();
}

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Local ID: the id the phone makes for an item before it syncs. UUID v4 only.
 * "Unique per user" is enforced later by the database, not here.
 */
export function isLocalId(value: unknown): boolean {
  return typeof value === 'string' && UUID_V4_PATTERN.test(value);
}
