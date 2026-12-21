/**
 * Retry budget, maximum authorization age and evaluator call counting for one client
 * request. Pure logic: the evaluator, both clocks, the scheduler and the delay are
 * injected. Not wired into the app, and it knows nothing about HTTP, the database or storage.
 *
 * LOCK RULE: never call authorize() or authorizeWithBudget() while holding a database row
 * lock. This module holds no lock and cannot check that for the caller (test 63 needs the
 * database). The age check after a lock is taken also belongs to the caller, which can use
 * `answeredAt` for it.
 *
 * DEADLINE RULE: the deadline is retryBudgetMs after the first evaluator call, measured
 * on the monotonic clock. A call starts, and an answer counts, only while less than
 * retryBudgetMs has passed: exactly at the deadline is too late. Every wait on the
 * evaluator or the delay is raced against a timer, so a promise that never settles cannot
 * hold the request. Whatever settles late is ignored, ALLOW, DENY or error.
 *
 * Any timing anomaly fails closed: an unusable configuration, a clock that throws, is not
 * finite or (monotonic only) goes backwards, or a scheduler that throws.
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
  /** The overall deadline, counted from the first evaluator call of the request. */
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

/** A one-shot timer. */
export interface DeadlineScheduler {
  /** Runs `callback` once after `delayMs`. The returned function cancels the timer. */
  schedule(callback: () => void, delayMs: number): () => void;
}

export interface AuthorizationBudgetDependencies {
  evaluator: AuthorizationEvaluator;
  /** Epoch milliseconds. Only for the age of an answer, never for a duration. */
  clock: Clock;
  /** Milliseconds from an arbitrary origin, never going backwards. For all durations. */
  monotonicClock: Clock;
  scheduler: DeadlineScheduler;
  /**
   * Waits before retry number 1, 2, ... of a failed call. The back-off and jitter policy
   * belongs to the implementation. `signal` aborts when the deadline ends the wait, so
   * that the implementation can clear its own timer.
   */
  delay: (retryNumber: number, signal?: AbortSignal) => Promise<void>;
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

/** The longest delay a JavaScript timer can hold. */
const MAX_TIMER_MS = 2_147_483_647;

function isUsableConfig({
  maxAuthorizationAgeMs,
  retryBudgetMs,
  maxEvaluatorCalls,
}: AuthorizationBudgetConfig): boolean {
  return (
    Number.isFinite(maxAuthorizationAgeMs) &&
    maxAuthorizationAgeMs >= 0 &&
    Number.isFinite(retryBudgetMs) &&
    retryBudgetMs > 0 &&
    retryBudgetMs <= MAX_TIMER_MS &&
    Number.isSafeInteger(maxEvaluatorCalls) &&
    maxEvaluatorCalls >= 1
  );
}

/** NaN when the clock throws. */
function read(clock: Clock): number {
  try {
    return clock();
  } catch {
    return Number.NaN;
  }
}

type Settled<T> =
  | { kind: 'value'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'expired' };

/**
 * Runs `start` for at most `remainingMs`. The first of answer and timer wins and the other
 * is dropped; a late rejection is still handled here. The timer is cancelled on every path.
 * Rejects only if the scheduler throws.
 */
function settleWithin<T>(
  scheduler: DeadlineScheduler,
  remainingMs: number,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<Settled<T>> {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let done = false;
    let cancel: (() => void) | undefined;
    const finish = (settled: Settled<T>) => {
      if (done) return;
      done = true;
      try {
        cancel?.();
        resolve(settled);
      } catch (error) {
        reject(error as Error);
      }
    };

    cancel = scheduler.schedule(() => {
      if (done) return;
      finish({ kind: 'expired' });
      controller.abort();
    }, remainingMs);
    // A scheduler that fired at once: nothing may be started.
    if (done) return cancel();

    const failed = (error: unknown) => finish({ kind: 'error', error });
    try {
      start(controller.signal).then(
        (value) => finish({ kind: 'value', value }),
        failed,
      );
    } catch (error) {
      failed(error);
    }
  });
}

/**
 * One session per client request. Every authorize() on it (finalize makes two) shares one
 * call count, one deadline, one allowed version change and one allowed stale answer. A
 * refusal is final: later calls return it without asking the evaluator again.
 */
export function createAuthorizationSession(
  request: EvaluatorRequest,
  {
    evaluator,
    clock,
    monotonicClock,
    scheduler,
    delay,
    config,
  }: AuthorizationBudgetDependencies,
): AuthorizationSession {
  const limits = { ...config };
  const usable = isUsableConfig(limits);
  let calls = 0;
  let startedAt: number | undefined;
  let lastTick: number | undefined;
  let clockBroken = false;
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

  /** The monotonic clock. NaN from the first anomaly on, for the whole session. */
  const tick = (): number => {
    const now = read(monotonicClock);
    if (!Number.isFinite(now) || now < (lastTick ?? now)) clockBroken = true;
    if (clockBroken) return Number.NaN;
    lastTick = now;
    return now;
  };

  /** Time left until the deadline at `now`; 0 when none is left or `now` is NaN. */
  const remainingAt = (now: number): number => {
    const left = limits.retryBudgetMs - (now - (startedAt ?? now));
    return left > 0 ? left : 0;
  };

  /** False when no further call is allowed, or the delay failed or did not finish. */
  async function waitForRetry(): Promise<boolean> {
    const remaining = remainingAt(tick());
    if (calls >= limits.maxEvaluatorCalls || remaining === 0) return false;
    retries += 1;
    const waited = await settleWithin(scheduler, remaining, (signal) =>
      delay(retries, signal),
    );
    return waited.kind === 'value';
  }

  async function evaluateUntilFinal(): Promise<BudgetedAuthorization> {
    for (;;) {
      if (refusal) return answer(refusal);
      const before = tick();
      const remaining = remainingAt(before);
      if (
        !usable ||
        calls >= limits.maxEvaluatorCalls ||
        !Number.isFinite(before) ||
        remaining === 0
      ) {
        return unavailable();
      }
      startedAt ??= before;

      const settled = await settleWithin(scheduler, remaining, (signal) => {
        calls += 1;
        return evaluator.evaluate({ ...request }, signal);
      });
      // Too late, whatever it says. The timer may not have run yet, so ask the clock too.
      if (settled.kind === 'expired' || remainingAt(tick()) === 0) {
        return unavailable();
      }

      if (settled.kind === 'error') {
        const thrown = settled.error;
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

      const raw = settled.value;
      const answeredAt = read(clock);
      if (!Number.isFinite(answeredAt)) return unavailable();
      const decision = decide(request, raw, () => answeredAt, {
        maxAuthorizationAgeMs: limits.maxAuthorizationAgeMs,
      });
      if (decision.outcome === 'deny') return refuse(decision);
      // Another authorize() on this session may have been refused meanwhile.
      if (refusal) return answer(refusal);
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

  async function authorize(): Promise<BudgetedAuthorization> {
    try {
      return await evaluateUntilFinal();
    } catch {
      // For example a throwing scheduler. Fails closed like every other fault.
      return unavailable();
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
