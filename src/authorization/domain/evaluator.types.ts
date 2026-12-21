/**
 * ILLUSTRATIVE DTOs based on the PROPOSED Identity OpenAPI v1.5.0. NOT final: field
 * names, types and optionality may change. Nothing here enables or grants a permission.
 */

export interface EvaluatorRequest {
  subject: string;
  permission: string;
  estateId: string;
  divisionId: string;
  correlationId: string;
}

export interface EvaluatorScope {
  estateId: string;
  divisionId: string;
}

export type EvaluatorDenyReason = 'role' | 'scope';

export interface EvaluatorResponse {
  subject: string;
  scopes: EvaluatorScope[];
  permission: string;
  decision: 'ALLOW' | 'DENY';
  denyReason?: EvaluatorDenyReason;
  authorizationVersion: string | number;
  /** ISO 8601 timestamps with a time zone. */
  evaluatedAt: string;
  correlationId: string;
  sessionExpiresAt: string;
  validUntil: string;
}

export interface AuthorizationEvaluator {
  /**
   * Resolves with the raw, unvalidated answer, or rejects with one of the errors below.
   * `signal` aborts when the caller stops waiting; an adapter may use it to cancel.
   */
  evaluate(request: EvaluatorRequest, signal?: AbortSignal): Promise<unknown>;
}

/** The evaluator could not be reached or did not answer. */
export class EvaluatorTransportError extends Error {
  override name = 'EvaluatorTransportError';
}

/** The bearer token sent to the evaluator was rejected (stale). */
export class EvaluatorUnauthorizedError extends Error {
  override name = 'EvaluatorUnauthorizedError';
}

export class EvaluatorSessionInvalidError extends Error {
  override name = 'EvaluatorSessionInvalidError';
}

export class EvaluatorDeviceRevokedError extends Error {
  override name = 'EvaluatorDeviceRevokedError';
}
