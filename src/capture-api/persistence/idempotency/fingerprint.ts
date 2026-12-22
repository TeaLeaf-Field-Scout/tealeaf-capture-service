import { createHash } from 'node:crypto';
import type { IdempotencyOperation } from './operations';

/**
 * Request fingerprint (Rev 7.3 and P0 DTOs draft 6): "a SHA-256 over the operation, the route parameters
 * (clientId, clientImageId), X-Generation, X-Manifest-Version and the request body in canonical form (JSON with
 * sorted keys and no insignificant whitespace; for an upload, the declared content type, size and SHA-256)".
 * The Authorization header, X-Correlation-Id and the key itself are NOT part of it.
 *
 * NOT defined by the documents (decisions of B2.3, internal only, the fingerprint is never exchanged): how the
 * inputs are combined into the hashed bytes, number formatting, Unicode handling and absent versus null.
 * Chosen here: the inputs form one object with fixed member names, serialized as canonical JSON; an absent route
 * parameter or header is `null`; strings are compared byte for byte (no Unicode normalization); a property whose
 * value is `undefined` is treated as absent while `null` is a value, so "missing" and "null" differ.
 * `fingerprintVersion` is part of the hashed object so a later change cannot collide with this one.
 */
export const FINGERPRINT_VERSION = 1;

export class FingerprintError extends Error {
  constructor(message: string) {
    super(`fingerprint: ${message}`);
    this.name = 'FingerprintError';
  }
}

/** Canonical JSON: sorted keys (UTF-16 code unit order), no whitespace, finite numbers only, no -0. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new FingerprintError('a number is not finite');
      return Object.is(value, -0) ? '0' : JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => {
          if (item === undefined) throw new FingerprintError('undefined inside an array');
          return canonicalJson(item);
        }).join(',')}]`;
      }
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) throw new FingerprintError('only plain objects are allowed');
      const record = value as Record<string, unknown>;
      const members = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new FingerprintError(`a ${typeof value} cannot be fingerprinted`);
  }
}

export interface UploadDeclaration {
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

export interface FingerprintInput {
  operation: IdempotencyOperation;
  clientId: string;
  clientImageId?: string;
  /** X-Generation as parsed, if the request carried it. */
  generation?: number;
  /** X-Manifest-Version as parsed, if the request carried it. */
  manifestVersion?: number;
  /** The JSON body of create, replace, restart and finalize. */
  body?: unknown;
  /** For an upload: the declared content type, size and SHA-256 (the bytes are checked separately). */
  upload?: UploadDeclaration;
}

/** SHA-256, 64 lowercase hexadecimal characters. */
export function computeFingerprint(input: FingerprintInput): string {
  let payload: unknown;
  if (input.operation === 'upload') {
    if (!input.upload || input.body !== undefined) throw new FingerprintError('an upload carries its declaration, not a body');
    const { contentType, sizeBytes, sha256 } = input.upload;
    payload = { upload: { contentType, sizeBytes, sha256 } };
  } else {
    if (input.body === undefined || input.upload !== undefined) throw new FingerprintError(`${input.operation} carries a JSON body`);
    payload = { body: input.body };
  }
  const preimage = canonicalJson({
    fingerprintVersion: FINGERPRINT_VERSION,
    operation: input.operation,
    clientId: input.clientId,
    clientImageId: input.clientImageId ?? null,
    generation: input.generation ?? null,
    manifestVersion: input.manifestVersion ?? null,
    payload,
  });
  return createHash('sha256').update(preimage, 'utf8').digest('hex');
}
