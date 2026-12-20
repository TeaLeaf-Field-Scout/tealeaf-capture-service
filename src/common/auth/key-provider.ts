import { type KeyObject, createPublicKey } from 'node:crypto';

/** Keys could not be obtained at all, for example because Identity is unavailable. */
export class KeyResolutionError extends Error {
  override name = 'KeyResolutionError';
}

/** Supplies the public key for a key id (kid). */
export interface KeyResolver {
  /** Rejects with KeyResolutionError when keys cannot be obtained. */
  resolveKey(keyId: string): Promise<KeyObject | 'unknown_key'>;
}

const MIN_RSA_MODULUS_BITS = 2048;

export function isUsableRsaPublicKey(key: KeyObject): boolean {
  return (
    key.type === 'public' &&
    key.asymmetricKeyType === 'rsa' &&
    (key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_MODULUS_BITS
  );
}

/**
 * Synthetic in-memory keys, for tests. There is deliberately no JWKS fetcher and no key is
 * read from the environment or from files.
 */
export class InMemoryKeyResolver implements KeyResolver {
  private readonly keys = new Map<string, KeyObject>();

  constructor(keys: Readonly<Record<string, KeyObject>> = {}) {
    for (const [kid, key] of Object.entries(keys)) {
      this.set(kid, key);
    }
  }

  /** Accepts a public or private KeyObject; only the public part is kept. RSA, 2048 bits or more. */
  set(kid: string, key: KeyObject): void {
    const publicKey = key.type === 'private' ? createPublicKey(key) : key;
    if (!isUsableRsaPublicKey(publicKey)) {
      throw new TypeError(
        `Only RSA keys of at least ${MIN_RSA_MODULUS_BITS} bits are supported`,
      );
    }
    this.keys.set(kid, publicKey);
  }

  resolveKey(keyId: string): Promise<KeyObject | 'unknown_key'> {
    return Promise.resolve(this.keys.get(keyId) ?? 'unknown_key');
  }
}
