import { verify as cryptoVerify } from 'node:crypto';
import type { KeyProvider } from './key-provider';
import {
  DEFAULT_CLOCK_SKEW_SECONDS,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  type TokenClaims,
  TokenVerificationError,
  type TokenVerifier,
} from './token-verifier';

/** Tokens longer than this are rejected before any parsing. */
const MAX_TOKEN_LENGTH = 8192;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface Rs256TokenVerifierOptions {
  readonly keyProvider: KeyProvider;
  /** Allowed clock difference in seconds, applied to exp and iat. Default 30. */
  readonly clockSkewSeconds?: number;
  /** Clock in milliseconds since the epoch. Tests only. */
  readonly now?: () => number;
}

type JsonObject = Record<string, unknown>;

function fail(
  code: ConstructorParameters<typeof TokenVerificationError>[0],
): never {
  throw new TokenVerificationError(code);
}

function decodeSegment(segment: string): Buffer {
  if (!BASE64URL.test(segment)) return fail('auth.token_malformed');
  return Buffer.from(segment, 'base64url');
}

function parseJsonObject(segment: string): JsonObject {
  let value: unknown;
  try {
    // The parser error is dropped on purpose: it can quote parts of the input.
    value = JSON.parse(decodeSegment(segment).toString('utf8'));
  } catch {
    return fail('auth.token_malformed');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('auth.token_malformed');
  }
  return value as JsonObject;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isNumericDate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * RS256 only, using node:crypto. Order of checks: structure, alg, kid and key, signature,
 * then claims. The token and its parts are never included in an error.
 */
export class Rs256TokenVerifier implements TokenVerifier {
  private readonly keyProvider: KeyProvider;
  private readonly clockSkewSeconds: number;
  private readonly now: () => number;

  constructor(options: Rs256TokenVerifierOptions) {
    const skew = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    if (!Number.isFinite(skew) || skew < 0) {
      throw new RangeError('clockSkewSeconds must be a number >= 0');
    }
    this.keyProvider = options.keyProvider;
    this.clockSkewSeconds = skew;
    this.now = options.now ?? Date.now;
  }

  async verify(token: unknown): Promise<TokenClaims> {
    if (typeof token !== 'string' || token.length === 0) {
      return fail('auth.token_missing');
    }
    if (token.length > MAX_TOKEN_LENGTH) return fail('auth.token_malformed');

    const parts = token.split('.');
    if (parts.length !== 3) return fail('auth.token_malformed');
    const [headerPart, payloadPart, signaturePart] = parts;
    if (!headerPart || !payloadPart) return fail('auth.token_malformed');

    const header = parseJsonObject(headerPart);
    const payload = parseJsonObject(payloadPart);

    // Only RS256. "none", HS256 (algorithm confusion) and everything else stop here.
    if (header.alg !== 'RS256') return fail('auth.unsupported_algorithm');
    if (!isNonEmptyString(header.kid)) return fail('auth.unknown_key');
    const key = await this.keyProvider.getPublicKey(header.kid);
    if (!key) return fail('auth.unknown_key');

    if (!signaturePart) return fail('auth.token_malformed');
    const signature = decodeSegment(signaturePart);
    let signatureValid = false;
    try {
      signatureValid = cryptoVerify(
        'sha256',
        Buffer.from(`${headerPart}.${payloadPart}`, 'ascii'),
        key,
        signature,
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) return fail('auth.token_invalid');

    return this.validateClaims(payload);
  }

  private validateClaims(payload: JsonObject): TokenClaims {
    const { iss, aud, exp, iat, sub, role, sid, did, jti } = payload;

    if (iss !== TOKEN_ISSUER) return fail('auth.token_invalid');
    const audiences: unknown[] = Array.isArray(aud) ? aud : [aud];
    if (!audiences.includes(TOKEN_AUDIENCE)) return fail('auth.token_invalid');
    if (!isNumericDate(exp) || !isNumericDate(iat)) {
      return fail('auth.token_invalid');
    }
    if (
      !isNonEmptyString(sub) ||
      !isNonEmptyString(role) ||
      !isNonEmptyString(sid) ||
      !isNonEmptyString(did) ||
      !isNonEmptyString(jti)
    ) {
      return fail('auth.token_invalid');
    }

    const nowSeconds = this.now() / 1000;
    if (nowSeconds > exp + this.clockSkewSeconds)
      return fail('auth.token_expired');
    if (iat > nowSeconds + this.clockSkewSeconds)
      return fail('auth.token_invalid');

    return {
      iss,
      aud:
        typeof aud === 'string'
          ? aud
          : (aud as string[]).filter((a) => typeof a === 'string'),
      exp,
      iat,
      sub,
      role,
      sid,
      did,
      jti,
    };
  }
}
