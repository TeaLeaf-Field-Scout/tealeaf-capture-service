import { CaptureHttpError } from '../../common/errors/error-body';
import {
  EvaluatorDeviceRevokedError,
  type EvaluatorRequest,
  type EvaluatorResponse,
  EvaluatorSessionInvalidError,
  EvaluatorUnauthorizedError,
} from '../domain/evaluator.types';
import { parseEvaluatorResponse } from './parse-evaluator-response';

/** Epoch milliseconds. */
export type Clock = () => number;

export interface AuthorizationDecisionConfig {
  /** How old, measured from evaluatedAt, an ALLOW may be. */
  maxAuthorizationAgeMs: number;
}

/** PROVISIONAL value. */
export const DEFAULT_AUTHORIZATION_DECISION_CONFIG: AuthorizationDecisionConfig =
  { maxAuthorizationAgeMs: 3000 };

export type StaleReason =
  'max_age' | 'valid_until_passed' | 'evaluated_in_future';

export type AuthorizationDecision =
  | {
      outcome: 'allow';
      authorizationVersion: string | number;
      evaluatedAt: string;
      validUntil: string;
    }
  /** Not an error: the caller evaluates again (and must limit how often). */
  | { outcome: 'stale'; reason: StaleReason }
  | { outcome: 'deny'; error: CaptureHttpError }
  | { outcome: 'unavailable'; error: CaptureHttpError };

function unavailable(): AuthorizationDecision {
  return {
    outcome: 'unavailable',
    error: new CaptureHttpError('auth.unavailable'),
  };
}

/** Only the reason Identity supplied is used; none is ever inferred. */
function deny(reason: EvaluatorResponse['denyReason']): AuthorizationDecision {
  const code =
    reason === 'role'
      ? 'auth.forbidden_role'
      : reason === 'scope'
        ? 'auth.forbidden_scope'
        : 'auth.forbidden';
  return { outcome: 'deny', error: new CaptureHttpError(code) };
}

/**
 * Pure decision. Never throws on a bad answer. Every time comparison is written so that
 * an invalid clock or age limit (NaN) cannot produce an allow.
 */
export function decide(
  request: EvaluatorRequest,
  rawResponse: unknown,
  now: Clock,
  config: AuthorizationDecisionConfig = DEFAULT_AUTHORIZATION_DECISION_CONFIG,
): AuthorizationDecision {
  const parsed = parseEvaluatorResponse(rawResponse);
  if (!parsed.ok) return unavailable();
  const { response } = parsed;

  // An answer to some other question is no answer, whether it says ALLOW or DENY.
  if (
    response.correlationId !== request.correlationId ||
    response.subject !== request.subject ||
    response.permission !== request.permission
  ) {
    return unavailable();
  }
  if (response.decision === 'DENY') return deny(response.denyReason);

  const inScope = response.scopes.some(
    (scope) =>
      scope.estateId === request.estateId &&
      scope.divisionId === request.divisionId,
  );
  if (!inScope) return unavailable();

  const time = now();
  // An ALLOW for an ended session contradicts itself.
  if (!(time <= Date.parse(response.sessionExpiresAt))) return unavailable();
  if (!(time <= Date.parse(response.validUntil))) {
    return { outcome: 'stale', reason: 'valid_until_passed' };
  }
  const age = time - Date.parse(response.evaluatedAt);
  if (!(age <= config.maxAuthorizationAgeMs)) {
    return { outcome: 'stale', reason: 'max_age' };
  }
  // The same limit bounds clock skew, so a future evaluatedAt cannot dodge the age check.
  if (!(-age <= config.maxAuthorizationAgeMs)) {
    return { outcome: 'stale', reason: 'evaluated_in_future' };
  }

  return {
    outcome: 'allow',
    authorizationVersion: response.authorizationVersion,
    evaluatedAt: response.evaluatedAt,
    validUntil: response.validUntil,
  };
}

/**
 * Maps a rejection from AuthorizationEvaluator.evaluate. Anything unrecognised, including
 * EvaluatorTransportError, fails closed as auth.unavailable. A stale bearer is an
 * authentication failure (401), never a version conflict to retry.
 */
export function mapEvaluatorError(error: unknown): CaptureHttpError {
  if (error instanceof EvaluatorSessionInvalidError) {
    return new CaptureHttpError('auth.session_invalid');
  }
  if (error instanceof EvaluatorDeviceRevokedError) {
    return new CaptureHttpError('auth.device_revoked');
  }
  if (error instanceof EvaluatorUnauthorizedError) {
    return new CaptureHttpError('auth.token_invalid');
  }
  return new CaptureHttpError('auth.unavailable');
}
