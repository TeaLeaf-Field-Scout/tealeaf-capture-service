/**
 * Token verification contract. PROPOSED, not approved. Not wired to any route, guard or module,
 * and nothing in the app reads the Authorization header. Authorization (roles to permissions,
 * estate or division scope) is NOT decided here: it comes from Identity later.
 */
import { CaptureHttpError } from '../errors/error-body';

/** PROVISIONAL values. The verifier takes them from its config and never assumes them. */
export const TOKEN_ISSUER = 'tealeaf-identity';
export const TOKEN_AUDIENCE = 'tealeaf-api';
/** PROVISIONAL: small allowance for clock difference between services. */
export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;

/** Registry codes a verification can end in. */
export type TokenErrorCode =
  | 'auth.token_missing'
  | 'auth.token_malformed'
  | 'auth.token_invalid'
  | 'auth.token_expired'
  | 'auth.unavailable';

/** For logs and tests only. Never put this in a response. */
export type TokenFailureReason =
  | 'missing'
  | 'malformed'
  | 'unsupported_algorithm'
  | 'unsupported_header'
  | 'unknown_key'
  | 'unsupported_key'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'claims'
  | 'expired'
  | 'not_yet_valid'
  | 'key_resolution';

/**
 * A CaptureHttpError, so the message is just the code and can never contain the token.
 * The reason is held in a private field, which serialization does not see.
 */
export class TokenVerificationError extends CaptureHttpError {
  readonly #reason: TokenFailureReason;

  constructor(
    override readonly code: TokenErrorCode,
    reason: TokenFailureReason,
  ) {
    super(code);
    this.name = 'TokenVerificationError';
    this.#reason = reason;
  }

  get reason(): TokenFailureReason {
    return this.#reason;
  }
}

/** Verified claims, exactly as issued. The role is a plain string: it is not interpreted here. */
export interface TokenClaims {
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly sub: string;
  readonly nbf?: number;
  readonly iat?: number;
  readonly role?: string;
  readonly sid?: string;
  readonly did?: string;
  readonly jti?: string;
}

export interface TokenVerifier {
  /** Resolves with the claims, or rejects with TokenVerificationError. */
  verify(token: unknown): Promise<TokenClaims>;
}
