import { type KeyObject, createPublicKey } from 'node:crypto';
import {
  isUsableRsaPublicKey,
  type KeyResolver,
  MIN_RSA_MODULUS_BITS,
} from '../../../src/common/auth/key-provider';

/**
 * Synthetic in-memory keys, for tests and the development harness ONLY. It lives under test/ (moved out of
 * src/common/auth/key-provider.ts) so that no production file can import it. There is deliberately no JWKS fetcher
 * and no key is read from the environment or from files.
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
