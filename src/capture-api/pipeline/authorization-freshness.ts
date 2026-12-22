import { CaptureHttpError } from '../../common/errors/error-body';
import type { PipelineRuntime } from '../capture-api.tokens';
import type { CaptureRequestContext } from './request-context';

type Authorization = CaptureRequestContext['authorization'];

/** The authorization answer is too old (or past its validUntil) at the protected commit. Aborts the transaction. */
export class AuthorizationStaleError extends Error {
  constructor(readonly reason: 'too_old' | 'expired' | 'unknown') {
    super(`authorization answer not usable at commit: ${reason}`);
    this.name = 'AuthorizationStaleError';
  }
}

/**
 * The freshness rule of the state design: after the locks are held and immediately before the protected commit, the
 * age of the authorization answer is measured on the MONOTONIC clock (it covers pool wait, lock wait, scheduling
 * delay, pauses and transaction processing) and must not exceed the configured maximum (3 s, provisional). A
 * decision is also never used after its `validUntil`. Throws AuthorizationStaleError; it never calls Identity.
 *
 * This narrows the revocation window, it does not close it: a revocation that arrives between the last evaluation
 * and the COMMIT (the age limit plus the commit round trip) is not seen.
 */
export function assertAuthorizationFresh(
  authorization: Authorization,
  runtime: Pick<PipelineRuntime, 'clock' | 'monotonicClock' | 'config'>,
): void {
  const answered = authorization.answeredAtMonotonic;
  if (answered === undefined || !Number.isFinite(answered)) throw new AuthorizationStaleError('unknown');
  const age = runtime.monotonicClock() - answered;
  if (!Number.isFinite(age) || age < 0 || age > runtime.config.authorization.maxAuthorizationAgeMs) {
    throw new AuthorizationStaleError('too_old');
  }
  const validUntil = Date.parse(authorization.validUntil);
  if (!Number.isFinite(validUntil) || runtime.clock() >= validUntil) throw new AuthorizationStaleError('expired');
}

/**
 * Runs `attempt` with the request's authorization. When the attempt aborts with AuthorizationStaleError (the
 * transaction has already rolled back and every lock is released), evaluates again OUTSIDE any lock on the same
 * session and tries once more; a second overrun answers 503 `auth.unavailable`. A refusal of the new evaluation
 * (403, 401, 503) is returned as that error. Never retries anything else.
 */
export async function withFreshAuthorization<T>(
  authorization: Authorization,
  attempt: (authorization: Authorization) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(authorization);
  } catch (error) {
    if (!(error instanceof AuthorizationStaleError)) throw error;
  }
  if (!authorization.reauthorize) throw new CaptureHttpError('auth.unavailable');
  const renewed = await authorization.reauthorize();
  try {
    return await attempt(renewed);
  } catch (error) {
    if (error instanceof AuthorizationStaleError) throw new CaptureHttpError('auth.unavailable');
    throw error;
  }
}
