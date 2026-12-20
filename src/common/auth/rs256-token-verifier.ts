import { type KeyObject, verify as cryptoVerify } from 'node:crypto';
import { extractBearerToken } from './bearer-token';
import { isUsableRsaPublicKey, type KeyResolver } from './key-provider';
import {
  DEFAULT_CLOCK_TOLERANCE_SECONDS,
  type TokenClaims,
  type TokenErrorCode,
  type TokenFailureReason,
  TokenVerificationError,
  type TokenVerifier,
} from './token-verifier';

/** Tokens longer than this are rejected before any parsing. */
const MAX_TOKEN_LENGTH = 8192;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ALGORITHM = 'RS256';

/** Everything the verifier needs. It never reads the environment or files. */
export interface Rs256TokenVerifierConfig {
  readonly issuer: string;
  /** The token must name at least one of these. */
  readonly audience: string | readonly string[];
  readonly keyResolver: KeyResolver;
  /** Clock in milliseconds since the epoch. */
  readonly now: () => number;
  /** PROVISIONAL default. Applied to exp, nbf and iat. */
  readonly clockToleranceSeconds?: number;
  /** Fixed: it can only ever say RS256. */
  readonly allowedAlgorithms?: readonly [typeof ALGORITHM];
}

type JsonObject = Record<string, unknown>;

function fail(code: TokenErrorCode, reason: TokenFailureReason): never {
  throw new TokenVerificationError(code, reason);
}

const malformed = () => fail('auth.token_malformed', 'malformed');
const invalid = (reason: TokenFailureReason) =>
  fail('auth.token_invalid', reason);

function decodeSegment(segment: string): Buffer {
  // A length of 4n+1 cannot be base64url; Buffer would silently drop the last character.
  if (!BASE64URL.test(segment) || segment.length % 4 === 1) return malformed();
  return Buffer.from(segment, 'base64url');
}

function parseJsonObject(segment: string): JsonObject {
  const bytes = decodeSegment(segment);
  let value: unknown;
  try {
    // The parser error is dropped on purpose: it can quote parts of the input.
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return malformed();
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return malformed();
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
  private readonly issuer: string;
  private readonly audiences: readonly string[];
  private readonly keyResolver: KeyResolver;
  private readonly now: () => number;
  private readonly toleranceSeconds: number;

  constructor(config: Rs256TokenVerifierConfig) {
    const tolerance =
      config.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
    if (!Number.isFinite(tolerance) || tolerance < 0) {
      throw new RangeError('clockToleranceSeconds must be a number >= 0');
    }
    if (!isNonEmptyString(config.issuer)) {
      throw new TypeError('issuer is required');
    }
    const audiences = [config.audience].flat();
    if (audiences.length === 0 || !audiences.every(isNonEmptyString)) {
      throw new TypeError('audience is required');
    }
    const algorithms: readonly unknown[] = config.allowedAlgorithms ?? [
      ALGORITHM,
    ];
    if (algorithms.length !== 1 || algorithms[0] !== ALGORITHM) {
      throw new TypeError('allowedAlgorithms can only be ["RS256"]');
    }
    this.issuer = config.issuer;
    this.audiences = audiences;
    this.keyResolver = config.keyResolver;
    this.now = config.now;
    this.toleranceSeconds = tolerance;
  }

  /** Takes the raw Authorization header value. */
  async verifyAuthorizationHeader(header: unknown): Promise<TokenClaims> {
    return this.verify(extractBearerToken(header));
  }

  async verify(token: unknown): Promise<TokenClaims> {
    if (typeof token !== 'string' || token.length === 0) {
      return fail('auth.token_missing', 'missing');
    }
    if (token.length > MAX_TOKEN_LENGTH) return malformed();

    const parts = token.split('.');
    if (parts.length !== 3) return malformed();
    const [headerPart, payloadPart, signaturePart] = parts;
    const header = parseJsonObject(headerPart);
    const payload = parseJsonObject(payloadPart);
    // An empty signature is judged after alg, so that "none" is reported as such.
    const signature = signaturePart ? decodeSegment(signaturePart) : undefined;

    // Only RS256. "none", HS256 (algorithm confusion) and everything else stop here.
    if (header.alg !== ALGORITHM) return invalid('unsupported_algorithm');
    // No critical extension is recognized, so any "crit" (well formed or not) is refused.
    if (Object.hasOwn(header, 'crit')) return invalid('unsupported_header');
    if (!signature) return malformed();
    if (!isNonEmptyString(header.kid)) return invalid('unknown_key');
    const key = await this.resolveKey(header.kid);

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
    if (!signatureValid) return invalid('signature');

    return this.validateClaims(payload);
  }

  private async resolveKey(kid: string): Promise<KeyObject> {
    let key: KeyObject | 'unknown_key';
    try {
      key = await this.keyResolver.resolveKey(kid);
    } catch {
      // KeyResolutionError, or any other resolver fault: we could not check the token.
      return fail('auth.unavailable', 'key_resolution');
    }
    if (key === 'unknown_key') return invalid('unknown_key');
    // The resolver is a port: never let another key type verify an "RS256" token.
    if (!isUsableRsaPublicKey(key)) return invalid('unsupported_key');
    return key;
  }

  private validateClaims(payload: JsonObject): TokenClaims {
    const { iss, aud, exp, nbf, iat, sub, role, sid, did, jti } = payload;

    if (iss !== this.issuer) return invalid('issuer');
    const tokenAudiences = (Array.isArray(aud) ? aud : [aud]).filter(
      isNonEmptyString,
    );
    if (!tokenAudiences.some((value) => this.audiences.includes(value))) {
      return invalid('audience');
    }
    if (!isNumericDate(exp) || !isNonEmptyString(sub)) return invalid('claims');

    // Optional claims: not required, but rejected when present with the wrong type.
    const times = { nbf, iat };
    const texts = { role, sid, did, jti };
    if (
      !Object.values(times).every(
        (value) => value === undefined || isNumericDate(value),
      ) ||
      !Object.values(texts).every(
        (value) => value === undefined || isNonEmptyString(value),
      )
    ) {
      return invalid('claims');
    }

    // Written so that an invalid clock (NaN) can never let a token through.
    const nowSeconds = this.now() / 1000;
    if (!(nowSeconds <= exp + this.toleranceSeconds)) {
      return fail('auth.token_expired', 'expired');
    }
    const latestStart = nowSeconds + this.toleranceSeconds;
    for (const start of Object.values(times)) {
      if (start !== undefined && !((start as number) <= latestStart)) {
        return invalid('not_yet_valid');
      }
    }

    // Only known claims are returned.
    const optional = Object.fromEntries(
      Object.entries({ ...times, ...texts }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    return {
      ...(optional as Partial<TokenClaims>),
      iss: this.issuer,
      aud: typeof aud === 'string' ? aud : tokenAudiences,
      exp,
      sub,
    };
  }
}
