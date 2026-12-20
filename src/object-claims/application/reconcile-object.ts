import {
  type ObjectStoragePort,
  StorageError,
  type StorageErrorCode,
} from '../../infrastructure/storage/storage.port';
import type { InMemoryClaimStore } from '../infrastructure/in-memory-claim-store';

export type ReconcileResult =
  | { key: string; outcome: 'skipped_no_claim' | 'skipped_evidence' }
  | { key: string; outcome: 'already_absent' | 'deleted' }
  /** Nothing was recorded as deleted; the next sweep tries again. */
  | { key: string; outcome: 'failed'; error: StorageErrorCode };

type ReconcileStorage = Pick<
  ObjectStoragePort,
  'getObjectMetadata' | 'deleteObject'
>;

const errorCode = (error: unknown): StorageErrorCode =>
  error instanceof StorageError ? error.code : 'unknown';

/**
 * Orphan cleanup for one key. It deletes only under a deletion claim. A deletion claim
 * never changes kind, so that stays true across the awaits below.
 */
export async function reconcileObject(
  claims: InMemoryClaimStore,
  storage: ReconcileStorage,
  key: string,
): Promise<ReconcileResult> {
  const seen = claims.get(key);
  if (!seen) return { key, outcome: 'skipped_no_claim' };
  if (seen.kind !== 'deletion') return { key, outcome: 'skipped_evidence' };

  try {
    await storage.getObjectMetadata(key);
  } catch (error) {
    if (errorCode(error) !== 'not_found') {
      return { key, outcome: 'failed', error: errorCode(error) };
    }
    claims.recordNotFound(seen);
    return { key, outcome: 'already_absent' };
  }

  claims.recordFound(seen);
  try {
    await storage.deleteObject(key);
  } catch (error) {
    return { key, outcome: 'failed', error: errorCode(error) };
  }
  claims.recordDeleted(key);
  return { key, outcome: 'deleted' };
}

/**
 * Visits every deletion claim, including ones already confirmed absent, because a delayed
 * write can still arrive.
 */
export async function sweepDeletionClaims(
  claims: InMemoryClaimStore,
  storage: ReconcileStorage,
): Promise<ReconcileResult[]> {
  const results: ReconcileResult[] = [];
  for (const key of claims.deletionKeys()) {
    results.push(await reconcileObject(claims, storage, key));
  }
  return results;
}
