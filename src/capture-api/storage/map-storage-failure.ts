import { CaptureHttpError } from '../../common/errors/error-body';
import {
  STORAGE_FAILURE_REASONS,
  StorageError,
  type StorageFailureReason,
} from '../../infrastructure/storage/storage.port';

/** What the route does with a failed `putObject` after its own checks (oversize 413, dropped connection 400). */
export interface StoragePutFailure {
  /** The value to throw: a CaptureHttpError for a mapped storage failure, otherwise the ORIGINAL error. */
  readonly thrown: unknown;
  /**
   * The request may have reached the provider, so an object may exist or appear later. CLASSIFICATION ONLY: nothing
   * acts on it yet (the claim-first discard is an OPEN DECISION, see docs/STORAGE_DECISION_RECORD.md).
   */
  readonly outcomeUnknown: boolean;
  /** Fixed enum value for the operational log (never a provider message). Set only for a mapped storage failure. */
  readonly reason?: StorageFailureReason;
}

const isReason = (value: unknown): value is StorageFailureReason =>
  (STORAGE_FAILURE_REASONS as readonly unknown[]).includes(value);

/**
 * Maps a failure of the storage PUT to what the route throws. Pure: no logging, no I/O.
 *
 * - `unavailable` (outage, network, timeout, 5xx, throttling) -> 503 `storage.unavailable`.
 * - `access_denied` (the service's own credentials or permission refused by the provider; NEVER an end-user
 *   authorization failure) -> 503 `storage.unavailable`, with a distinct log reason. PROPOSAL pending the Team
 *   Leader's contract confirmation.
 * - `invalid_request` (the adapter found the body does not match the declared length) -> 422 `image_hash_mismatch`,
 *   the same answer as a declaration mismatch found after the write.
 * - everything else (`invalid_key`, `unknown`, `not_found`, a non-storage error such as a programming error or a
 *   transaction-boundary violation, and any source-stream error) is returned UNCHANGED, so it stays a 500 or keeps
 *   the answer the route already gives it.
 */
export function classifyStoragePutFailure(
  error: unknown,
  context: { clientImageId: string },
): StoragePutFailure {
  if (!(error instanceof StorageError)) return { thrown: error, outcomeUnknown: false };
  const outcomeUnknown = error.outcomeUnknown;
  switch (error.code) {
    case 'unavailable':
      return {
        thrown: new CaptureHttpError('storage.unavailable'),
        outcomeUnknown,
        reason: isReason(error.reason) ? error.reason : 'network',
      };
    case 'access_denied':
      return {
        thrown: new CaptureHttpError('storage.unavailable'),
        outcomeUnknown,
        reason: isReason(error.reason) ? error.reason : 'credentials',
      };
    case 'invalid_request':
      return {
        thrown: new CaptureHttpError('image_hash_mismatch', { clientImageId: context.clientImageId }),
        outcomeUnknown,
      };
    default:
      return { thrown: error, outcomeUnknown };
  }
}
