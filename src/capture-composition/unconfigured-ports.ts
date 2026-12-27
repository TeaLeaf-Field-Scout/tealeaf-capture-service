import type { KeyObject } from 'node:crypto';
import { EvaluatorTransportError } from '../authorization/domain/evaluator.types';
import type { AuthorizationEvaluator } from '../authorization/domain/evaluator.types';
import type { ObjectStorage } from '../capture-api/storage/object-storage.port';
import { KeyResolutionError, type KeyResolver } from '../common/auth/key-provider';
import { StorageError } from '../infrastructure/storage/storage.port';
/**
 * Placeholders that fail closed. They stand where no real adapter exists yet, they never contact anything, and
 * every call is refused. Their messages carry no value.
 */

/** Every token fails with 503 auth.unavailable (the verifier maps a key resolution failure to it). */
export class UnconfiguredKeyResolver implements KeyResolver {
  resolveKey(_keyId: string): Promise<KeyObject | 'unknown_key'> {
    return Promise.reject(new KeyResolutionError('The Identity key source is not configured'));
  }
}

/** Rejects with a transport error: the request ends as 503 auth.unavailable. */
export class UnconfiguredEvaluator implements AuthorizationEvaluator {
  evaluate(): Promise<unknown> {
    return Promise.reject(new EvaluatorTransportError('The Identity evaluator is not configured'));
  }
}

/** Route 3 stays mounted; every storage call is refused as unavailable (route 3 answers it 503 storage.unavailable). */
export class UnconfiguredStorage implements ObjectStorage {
  putObject(): Promise<never> {
    return Promise.reject(new StorageError('unavailable', 'Object storage is not configured'));
  }

  deleteObject(): Promise<never> {
    return Promise.reject(new StorageError('unavailable', 'Object storage is not configured'));
  }
}
