import { StorageError, type StorageErrorOptions } from '../storage.port';
import { ObjectStorageClientError } from './object-storage-client';

export type StorageOperationKind = 'put' | 'head' | 'delete';

/** Fixed messages: nothing from a provider, an endpoint or a credential can reach them. */
export const STORAGE_MESSAGES = {
  unavailable: 'Object storage unavailable',
  access_denied: 'Object storage access denied',
  not_found: 'Object not found',
  invalid_key: 'Invalid object key',
  invalid_request: 'Upload does not match the declared length',
  unknown: 'Object storage failed',
  not_implemented: 'Operation not available in this adapter',
} as const;

/**
 * Maps a failure of the CLIENT onto the port's `StorageError`. The provider error is NOT kept as a cause: the fixed
 * message and the fixed `reason` are all that survive.
 *
 * - transport trouble (timeout, network, throttling, 5xx, missing bucket) -> `unavailable`
 * - the service's own credentials or permission refused -> `access_denied` (never an end-user authorization failure)
 * - a provider 400-class answer or anything unrecognised -> `unknown`. Client input is validated before the call, so a
 *   provider "bad request" is a bug or a misconfiguration (500), not something the caller can fix.
 * - a failure that is NOT an `ObjectStorageClientError` (a programming error such as a TypeError) is returned
 *   UNCHANGED, so it stays a 500 and is never disguised as an outage.
 *
 * `outcomeUnknown` is true for a PUT or DELETE that may have reached the provider: a failed or timed-out PUT does not
 * prove that no object exists.
 */
export function mapClientError(error: unknown, operation: StorageOperationKind): unknown {
  if (error instanceof StorageError) return error;
  if (!(error instanceof ObjectStorageClientError)) return error;
  const mayHaveWritten = operation !== 'head';
  const unavailable = (reason: NonNullable<StorageErrorOptions['reason']>): StorageError =>
    new StorageError('unavailable', STORAGE_MESSAGES.unavailable, { reason, outcomeUnknown: mayHaveWritten });
  switch (error.kind) {
    case 'timeout':
      return unavailable('timeout');
    case 'network':
      return unavailable('network');
    case 'throttled':
      return unavailable('throttled');
    case 'server':
      return unavailable('server');
    case 'bucket_missing':
      return unavailable('bucket_missing');
    case 'credentials':
      return new StorageError('access_denied', STORAGE_MESSAGES.access_denied, { reason: 'credentials' });
    case 'permission':
      return new StorageError('access_denied', STORAGE_MESSAGES.access_denied, { reason: 'permission' });
    case 'not_found':
      // A missing object is meaningful for HEAD and DELETE (the adapter treats it as success); for a PUT it can
      // only be a misconfiguration.
      return operation !== 'put'
        ? new StorageError('not_found', STORAGE_MESSAGES.not_found)
        : new StorageError('unknown', STORAGE_MESSAGES.unknown, { outcomeUnknown: mayHaveWritten });
    default:
      return new StorageError('unknown', STORAGE_MESSAGES.unknown, { outcomeUnknown: mayHaveWritten });
  }
}
