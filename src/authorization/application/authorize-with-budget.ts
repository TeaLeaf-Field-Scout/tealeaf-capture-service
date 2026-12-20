/**
 * Retry budget, maximum authorization age and evaluator call counting for one client
 * request. Pure logic: the evaluator, the clock and the delay are injected. Not wired into
 * the app, and it knows nothing about HTTP, the database or storage.
 *
 * LOCK RULE: never call authorize() or authorizeWithBudget() while holding a database row
 * lock. This module holds no lock and cannot check that for the caller (test 63 needs the
 * database). The age check after a lock is taken also belongs to the caller, which can use
 * `answeredAt` for it.
 *
 * The time budget is checked before each call and when each answer arrives. It cannot
 * interrupt a call that never settles: the evaluator adapter must apply its own timeout
 * and reject with EvaluatorTransportError.
 */
import { CaptureHttpError } from '../../common/errors/error-body';
import {
  type AuthorizationEvaluator,
  type EvaluatorRequest,
  EvaluatorTransportError,
} from '../domain/evaluator.types';
import {
  type Clock,
  decide,
  mapEvaluatorError,
} from './map-authorization-decision';
import { parseEvaluatorResponse } from './parse-evaluator-response';

export interface AuthorizationBudgetConfig {
  maxAuthorizationAgeMs: number;
  /** Counted from the first evaluator call of the request. */
  retryBudgetMs: number;
  maxEvaluatorCalls: number;
}

/** PROVISIONAL values of the specification. The caller passes them in explicitly. */
export const PROVISIONAL_DEFAULTS: Readonly<AuthorizationBudgetConfig> =
  Object.freeze({
    maxAuthorizationAgeMs: 3000,
    retryBudgetMs: 5000,
    maxEvaluatorCalls: 3,
  });

export interface AuthorizationBudgetDependencies {
  evaluator: AuthorizationEvaluator;
  /** Epoch milliseconds. */
  clock: Clock;
  /**
   * Waits before retry number 1, 2, ... of a failed call. The back-off and jitter policy
   * belongs to the implementation.
   */
  delay: (retryNumber: number) => Promise<void>;
  config: AuthorizationBudgetConfig;
}

type Refusal =
  | {
      /** A final answer of Identity (403 or 401). Never retried. */
      outcome: 'deny';
      error: CaptureHttpError;
    }
  | { outcome: 'unavailable'; error: CaptureHttpError };

export type BudgetedAuthorization = (
  | {
      outcome: 'allow';
      authorizationVersion: string | number;
      evaluatedAt: string;
      validUntil: string;
      /** Clock value when the answer arrived. */
      answeredAt: number;
    }
  | Refusal
) & {
  /** All calls made for this request so far. */
  evaluatorCalls: number;
};

export interface AuthorizationSession {
  authorize(): Promise<BudgetedAuthorization>;
}

/** Whether an unusable answer says ALLOW. Only such an answer is worth asking again. */
function claimsAllow(raw: unknown): boolean {
  try {
    return (raw as { decision?: unknown } | null)?.decision === 'ALLOW';
  } catch {
    return false;
  }
}

/**
 * One session per client request. Every authorize() on it (finalize makes two) shares one
 * call count, one deadline, one allowed version change and one allowed stale answer. A
 * refusal is final: later calls return it without asking the evaluator again.
 */
export function createAuthorizationSession(
  request: EvaluatorRequest,
  { evaluator, clock, delay, config }: AuthorizationBudgetDependencies,
): AuthorizationSession {
  let calls = 0;
  let startedAt: number | undefined;
  let retries = 0;
  let staleAnswers = 0;
  let versionChanges = 0;
  let lastVersion: string | number | undefined;
  let refusal: Refusal | undefined;

  const answer = (result: Refusal): BudgetedAuthorization => ({
    ...result,
    evaluatorCalls: calls,
  });
  const refuse = (result: Refusal): BudgetedAuthorization => {
    refusal ??= result;
    return answer(refusal);
  };
  const unavailable = () =>
    refuse({
      outcome: 'unavailable',
      error: new CaptureHttpError('auth.unavailable'),
    });

  // Written so that a NaN clock or limit can never permit a call.
  const mayCall = (now: number) =>
    calls < config.maxEvaluatorCalls &&
    now - (startedAt ?? now) < config.retryBudgetMs;

  /** False when no further call is allowed or the delay itself failed. */
  async function waitForRetry(): Promise<boolean> {
    if (!mayCall(clock())) return false;
    retries += 1;
    try {
      await delay(retries);
    } catch {
      return false;
    }
    return true;
  }

  async function authorize(): Promise<BudgetedAuthorization> {
    for (;;) {
      if (refusal) return answer(refusal);
      const before = clock();
      if (!mayCall(before)) return unavailable();
      startedAt ??= before;
      calls += 1;

      let raw: unknown;
      try {
        raw = await evaluator.evaluate({ ...request });
      } catch (thrown) {
        const error = mapEvaluatorError(thrown);
        if (error.code !== 'auth.unavailable') {
          return refuse({ outcome: 'deny', error });
        }
        // Only a failure of transport or a timeout is known to be transient.
        if (
          thrown instanceof EvaluatorTransportError &&
          (await waitForRetry())
        ) {
          continue;
        }
        return unavailable();
      }

      const answeredAt = clock();
      const decision = decide(request, raw, () => answeredAt, {
        maxAuthorizationAgeMs: config.maxAuthorizationAgeMs,
      });
      if (decision.outcome === 'deny') return refuse(decision);
      // Another authorize() on this session may have been refused meanwhile.
      if (refusal) return answer(refusal);
      // An answer that arrives after the deadline is not used.
      if (!(answeredAt - startedAt <= config.retryBudgetMs)) {
        return unavailable();
      }
      if (decision.outcome === 'unavailable') {
        if (claimsAllow(raw) && (await waitForRetry())) continue;
        return unavailable();
      }

      // A usable or merely stale ALLOW: both state an authorization version.
      const parsed = parseEvaluatorResponse(raw);
      if (!parsed.ok) return unavailable();
      const version = parsed.response.authorizationVersion;
      const changed = lastVersion !== undefined && version !== lastVersion;
      lastVersion = version;
      if (changed) {
        // The earlier result is discarded. Ask again, once.
        versionChanges += 1;
        if (versionChanges > 1) return unavailable();
        continue;
      }
      if (decision.outcome === 'stale') {
        staleAnswers += 1;
        if (staleAnswers > 1) return unavailable();
        continue;
      }
      return { ...decision, answeredAt, evaluatorCalls: calls };
    }
  }

  return { authorize };
}

/** A request that needs a single authorization. */
export function authorizeWithBudget(
  request: EvaluatorRequest,
  dependencies: AuthorizationBudgetDependencies,
): Promise<BudgetedAuthorization> {
  return createAuthorizationSession(request, dependencies).authorize();
}
