import type { ObjectStoragePort } from '../../infrastructure/storage/storage.port';

/**
 * The object-storage PORT of the Capture module: the two operations route 3 needs, taken from the foundation's
 * product-neutral `ObjectStoragePort` (src/infrastructure/storage/storage.port.ts), so any adapter of that port fits.
 * The product, put-if-absent semantics and signed links are B3 and are NOT decided here. `STORAGE_ENABLED` stays
 * false; the module has no default storage (a production composition cannot resolve one), and it wraps whatever it
 * is given with the transaction guard, so a call while a database transaction (and its row locks) is open throws.
 *
 * What the caller relies on (and nothing more):
 * - `putObject` stores the stream under a key the CALLER chose (random per attempt, carrying no ids; ownership lives
 *   only in `object_key_claims`). The caller guarantees the key is fresh; the port is not asked to be put-if-absent.
 *   A stream that fails (size cap, dropped connection) makes the call reject and leaves nothing under the key.
 * - `deleteObject` is idempotent: deleting an absent key succeeds.
 */
export const CAPTURE_OBJECT_STORAGE = Symbol('CAPTURE_OBJECT_STORAGE');

export type ObjectStorage = Pick<ObjectStoragePort, 'putObject' | 'deleteObject'>;
