import { TokenVerificationError } from './token-verifier';

const BEARER = /^Bearer +(\S.*)$/i;

/** Takes the raw Authorization header value. Anything without a bearer token is "missing". */
export function extractBearerToken(header: unknown): string {
  const match = typeof header === 'string' ? BEARER.exec(header) : null;
  if (!match) {
    throw new TokenVerificationError('auth.token_missing', 'missing');
  }
  return match[1];
}
