import { type KeyObject, createPublicKey } from 'node:crypto';

/** Supplies the public key for a key id (kid). Returns undefined when the kid is unknown. */
export interface KeyProvider {
  getPublicKey(kid: string): Promise<KeyObject | undefined>;
}

const MIN_RSA_MODULUS_BITS = 2048;

/**
 * In-memory keys, for tests. There is deliberately no JWKS fetcher and no key is read from the
 * environment or from files in this PR.
 */
export class InMemoryKeyProvider implements KeyProvider {
  private readonly keys = new Map<string, KeyObject>();

  constructor(keys: Readonly<Record<string, KeyObject>> = {}) {
    for (const [kid, key] of Object.entries(keys)) {
      this.set(kid, key);
    }
  }

  /** Accepts a public or private KeyObject; only the public part is kept. RSA, 2048 bits or more. */
  set(kid: string, key: KeyObject): void {
    const publicKey = key.type === 'private' ? createPublicKey(key) : key;
    if (publicKey.asymmetricKeyType !== 'rsa') {
      throw new TypeError('Only RSA public keys are supported');
    }
    const bits = publicKey.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < MIN_RSA_MODULUS_BITS) {
      throw new TypeError(
        `RSA keys must be at least ${MIN_RSA_MODULUS_BITS} bits`,
      );
    }
    this.keys.set(kid, publicKey);
  }

  getPublicKey(kid: string): Promise<KeyObject | undefined> {
    return Promise.resolve(this.keys.get(kid));
  }
}
