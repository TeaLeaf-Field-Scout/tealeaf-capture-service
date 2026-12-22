import { CaptureHttpError } from '../../common/errors/error-body';
import {
  type BudgetedAuthorization,
  createAuthorizationSession,
} from '../../authorization/application/authorize-with-budget';
import type {
  AuthorizationEvaluator,
  EvaluatorRequest,
} from '../../authorization/domain/evaluator.types';
import type { PipelineRuntime, StoredPair } from '../capture-api.tokens';
import { withDeadline } from './deadline';

export interface AuthorizationOutcome {
  authorizationVersion: string | number;
  evaluatedAt: string;
  validUntil: string;
  /** Epoch ms when the answer arrived (the A8 orchestrator's own stamp). */
  answeredAt: number;
  evaluatorCalls: number;
  /**
   * The same answer on the monotonic clock (B2.5): the age of the answer at commit is measured with it. It is the
   * monotonic reading taken when the answer came back, moved back by the wall-clock time that had already passed
   * since the orchestrator stamped it, so it is never younger than the truth.
   */
  answeredAtMonotonic: number;
  /**
   * Asks the evaluator again on the SAME session (one shared call count and retry budget per request). Call it with
   * no database transaction open. Throws the registry error (403, 401, 503) on a refusal or an exhausted budget.
   */
  reauthorize: () => Promise<AuthorizationOutcome>;
}

/**
 * Step 5: current authorization through the merged A8 orchestrator and decision mapping, inside the pipeline
 * deadline. Resolves with the allow data, or throws the registry error (403, 401, 503). It must be called with no
 * database row lock held (test 63): this function never touches the database.
 *
 * One A8 session serves the whole request, so a later `reauthorize()` shares the call count and the overall
 * deadline (5 s from the first evaluator call, at most 3 calls) with the first evaluation.
 */
export async function authorizeAtBoundary(
  evaluator: AuthorizationEvaluator,
  runtime: PipelineRuntime,
  input: { subject: string; permission: string; pair: StoredPair; correlationId: string },
): Promise<AuthorizationOutcome> {
  const request: EvaluatorRequest = {
    subject: input.subject,
    permission: input.permission,
    estateId: input.pair.estateId,
    divisionId: input.pair.divisionId,
    correlationId: input.correlationId,
  };
  const { config } = runtime;

  // Once the boundary gave up on a call, no further evaluator call may start, and an in-flight one is told to stop.
  let abandoned: AbortSignal | undefined;
  const guarded: AuthorizationEvaluator = {
    evaluate: (call, signal) => {
      const stop = abandoned;
      if (stop?.aborted) return Promise.reject(new Error('abandoned'));
      return evaluator.evaluate(call, signal && stop ? AbortSignal.any([signal, stop]) : (stop ?? signal));
    },
  };
  const session = createAuthorizationSession(request, {
    evaluator: guarded,
    clock: runtime.clock,
    monotonicClock: runtime.monotonicClock,
    scheduler: runtime.scheduler,
    delay: runtime.delay,
    config: config.authorization,
  });
  const startedAt = runtime.monotonicClock();

  const evaluate = async (budgetMs: number): Promise<AuthorizationOutcome> => {
    if (!(budgetMs > 0)) throw new CaptureHttpError('auth.unavailable');
    const bounded = await withDeadline<BudgetedAuthorization>(
      (signal) => {
        abandoned = signal;
        return session.authorize();
      },
      budgetMs,
      runtime,
    );
    if (bounded.timedOut) throw new CaptureHttpError('auth.unavailable');
    const result = bounded.value;
    if (result.outcome !== 'allow') throw result.error;
    const sinceAnswer = Math.max(0, runtime.clock() - result.answeredAt);
    return {
      authorizationVersion: result.authorizationVersion,
      evaluatedAt: result.evaluatedAt,
      validUntil: result.validUntil,
      answeredAt: result.answeredAt,
      evaluatorCalls: result.evaluatorCalls,
      answeredAtMonotonic: runtime.monotonicClock() - sinceAnswer,
      reauthorize: () => evaluate(config.authorization.retryBudgetMs - (runtime.monotonicClock() - startedAt)),
    };
  };
  return evaluate(config.authorization.retryBudgetMs);
}

/**
 * The age check after a lock is taken and just before the protected commit (the residual window is documented,
 * never claimed as instantaneous). True when the answer is still young enough. Callers abort, evaluate again
 * OUTSIDE the lock and retry once when it is false.
 */
export function isAuthorizationFresh(
  answeredAt: number,
  runtime: Pick<PipelineRuntime, 'clock' | 'config'>,
): boolean {
  const age = runtime.clock() - answeredAt;
  return Number.isFinite(age) && age >= 0 && age <= runtime.config.authorization.maxAuthorizationAgeMs;
}
