/**
 * Token verification contract. PROPOSED, not approved. Not wired to any route, guard or module,
 * and nothing in the app reads the Authorization header. Authorization (roles to permissions,
 * estate or division scope) is NOT decided here: it comes from Identity later.
 */

export const TOKEN_ISSUER = 'tealeaf-identity';
export const TOKEN_AUDIENCE = 'tealeaf-api';
export const DEFAULT_CLOCK_SKEW_SECONDS = 30;

/** Stable error codes. Safe to expose and to match on. */
export type TokenErrorCode =
  | 'auth.token_missing'
  | 'auth.token_malformed'
  | 'auth.token_invalid'
  | 'auth.token_expired'
  | 'auth.unsupported_algorithm'
  | 'auth.unknown_key';

const MESSAGES: Record<TokenErrorCode, string> = {
  'auth.token_missing': 'No token was provided',
  'auth.token_malformed': 'The token is malformed',
  'auth.token_invalid': 'The token is not valid',
  'auth.token_expired': 'The token has expired',
  'auth.unsupported_algorithm': 'The token algorithm is not supported',
  'auth.unknown_key': 'The token key is not known',
};

/** The message is fixed per code, so it can never contain (part of) the token. */
export class TokenVerificationError extends Error {
  constructor(readonly code: TokenErrorCode) {
    super(MESSAGES[code]);
    this.name = 'TokenVerificationError';
  }
}

/** Verified claims, exactly as issued. The role is a plain string: it is not interpreted here. */
export interface TokenClaims {
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly iat: number;
  readonly sub: string;
  readonly role: string;
  readonly sid: string;
  readonly did: string;
  readonly jti: string;
}

export interface TokenVerifier {
  /** Resolves with the claims, or rejects with TokenVerificationError. */
  verify(token: unknown): Promise<TokenClaims>;
}
