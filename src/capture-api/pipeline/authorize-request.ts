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
  answeredAt: number;
  evaluatorCalls: number;
}

/**
 * Step 5: current authorization through the merged A8 orchestrator and decision mapping, inside the pipeline
 * deadline. Resolves with the allow data, or throws the registry error (403, 401, 503). It must be called with no
 * database row lock held (test 63): this function never touches the database.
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

  const bounded = await withDeadline<BudgetedAuthorization>(
    (abandoned) => {
      // Once the boundary gave up, no further evaluator call may start, and an in-flight one is told to stop.
      const guarded: AuthorizationEvaluator = {
        evaluate: (call, signal) => {
          if (abandoned.aborted) return Promise.reject(new Error('abandoned'));
          return evaluator.evaluate(
            call,
            signal ? AbortSignal.any([signal, abandoned]) : abandoned,
          );
        },
      };
      return createAuthorizationSession(request, {
        evaluator: guarded,
        clock: runtime.clock,
        monotonicClock: runtime.monotonicClock,
        scheduler: runtime.scheduler,
        delay: runtime.delay,
        config: config.authorization,
      }).authorize();
    },
    config.authorization.retryBudgetMs,
    runtime,
  );
  if (bounded.timedOut) throw new CaptureHttpError('auth.unavailable');

  const result = bounded.value;
  if (result.outcome !== 'allow') throw result.error;
  return {
    authorizationVersion: result.authorizationVersion,
    evaluatedAt: result.evaluatedAt,
    validUntil: result.validUntil,
    answeredAt: result.answeredAt,
    evaluatorCalls: result.evaluatorCalls,
  };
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
