import type { KeyObject } from 'node:crypto';

/** Keys could not be obtained at all, for example because Identity is unavailable. */
export class KeyResolutionError extends Error {
  override name = 'KeyResolutionError';
}

/** Supplies the public key for a key id (kid). */
export interface KeyResolver {
  /** Rejects with KeyResolutionError when keys cannot be obtained. */
  resolveKey(keyId: string): Promise<KeyObject | 'unknown_key'>;
}

export const MIN_RSA_MODULUS_BITS = 2048;

export function isUsableRsaPublicKey(key: KeyObject): boolean {
  return (
    key.type === 'public' &&
    key.asymmetricKeyType === 'rsa' &&
    (key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_MODULUS_BITS
  );
}

// There is deliberately no JWKS fetcher here and no key is read from the environment or from files. The in-memory
// resolver used by tests lives with the test support code, outside src, so no production file can import it.
