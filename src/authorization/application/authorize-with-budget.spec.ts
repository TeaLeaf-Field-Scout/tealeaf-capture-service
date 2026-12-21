/**
 * "test N" is the acceptance test id of the Capture API proposal (rev 7.3). Fake clock,
 * fake delay and the synthetic evaluator only: no real time, HTTP, database or lock.
 */
import type { ArgumentsHost } from '@nestjs/common';
import { CaptureExceptionFilter } from '../../common/errors/capture-exception.filter';
import { getErrorStatus } from '../../common/errors/error-body';
import {
  EvaluatorDeviceRevokedError,
  type EvaluatorRequest,
  EvaluatorSessionInvalidError,
  EvaluatorTransportError,
  EvaluatorUnauthorizedError,
} from '../domain/evaluator.types';
import { SyntheticAuthorizationEvaluator } from '../infrastructure/synthetic-evaluator';
import {
  type AuthorizationBudgetConfig,
  authorizeWithBudget,
  type BudgetedAuthorization,
  createAuthorizationSession,
  PROVISIONAL_DEFAULTS,
} from './authorize-with-budget';

const START = Date.parse('2026-01-15T10:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();

const request: EvaluatorRequest = {
  subject: 'USR-000001',
  permission: 'capture.observation.submit',
  estateId: 'EST-000001',
  divisionId: 'DIV-000001',
  correlationId: '3f2504e0-4f89-4d3a-9a0c-0305e82c3301',
};

/** One scripted evaluator answer; `takes` moves the fake clock during the call. */
interface Step {
  takes?: number;
  error?: Error;
  version?: number | string;
  /** How old the answer is when it arrives. */
  age?: number;
  change?: Record<string, unknown>;
}

const allow = (version = 1): Step => ({ version });
const down = (takes = 0): Step => ({
  takes,
  error: new EvaluatorTransportError(),
});
const stale = (version = 1): Step => ({ version, age: 3001 });
const deny = (denyReason?: string): Step => ({
  change: {
    decision: 'DENY',
    scopes: [],
    ...(denyReason && { denyReason }),
  },
});

/** The timers of every harness of the current test: none may be left. */
const pendingTimers: Set<() => void>[] = [];
afterEach(() => {
  const left = pendingTimers
    .splice(0)
    .reduce((n, timers) => n + timers.size, 0);
  expect(left).toBe(0);
});

function harness(
  steps: Step[],
  config: AuthorizationBudgetConfig = PROVISIONAL_DEFAULTS,
  delayTakes = 0,
) {
  let now = START;
  const delays: number[] = [];
  const timers = new Set<() => void>();
  pendingTimers.push(timers);
  const evaluator = new SyntheticAuthorizationEvaluator((input, call) => {
    const step = steps[call - 1];
    if (!step) throw new Error('no step scripted');
    now += step.takes ?? 0;
    if (step.error) return step.error;
    return {
      subject: input.subject,
      scopes: [{ estateId: input.estateId, divisionId: input.divisionId }],
      permission: input.permission,
      decision: 'ALLOW',
      authorizationVersion: step.version ?? 1,
      evaluatedAt: iso(now - (step.age ?? 0)),
      correlationId: input.correlationId,
      sessionExpiresAt: iso(START + 3_600_000),
      validUntil: iso(START + 600_000),
      ...step.change,
    };
  });
  const dependencies = {
    evaluator,
    clock: () => now,
    monotonicClock: () => now - START,
    // Never fires here: authorize-with-budget.deadline.spec.ts drives the timers.
    scheduler: {
      schedule: (callback: () => void) => {
        timers.add(callback);
        return () => void timers.delete(callback);
      },
    },
    delay: (retryNumber: number) => {
      delays.push(retryNumber);
      now += delayTakes;
      return Promise.resolve();
    },
    config,
  };
  return {
    evaluator,
    delays,
    dependencies,
    advance: (ms: number) => (now += ms),
    once: () => authorizeWithBudget(request, dependencies),
    session: () => createAuthorizationSession(request, dependencies),
  };
}

function expectRefused(
  result: BudgetedAuthorization,
  code: string,
  status: number,
  calls: number,
) {
  expect(result).toMatchObject({ error: { code }, evaluatorCalls: calls });
  expect(result.outcome).not.toBe('allow');
  if (result.outcome !== 'allow') {
    expect(getErrorStatus(result.error.code)).toBe(status);
  }
}

const expectUnavailable = (result: BudgetedAuthorization, calls: number) =>
  expectRefused(result, 'auth.unavailable', 503, calls);

/** Status and headers the (unregistered) exception filter would send. */
function sent(result: BudgetedAuthorization) {
  if (result.outcome === 'allow') throw new Error('expected a refusal');
  const headers: Record<string, unknown> = {};
  let status: number | undefined;
  const response = {
    setHeader: (name: string, value: unknown) => (headers[name] = value),
    status: (value: number) => {
      status = value;
      return { json: () => undefined };
    },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ correlationId: request.correlationId }),
      getResponse: () => response,
    }),
  } as unknown as ArgumentsHost;
  new CaptureExceptionFilter().catch(result.error, host);
  return { status, headers };
}

describe('authorization version during finalization', () => {
  it('test 14: a version change discards the first result and retries once', async () => {
    const h = harness([allow(1), allow(2), allow(2)]);
    const session = h.session();
    await expect(session.authorize()).resolves.toMatchObject({
      outcome: 'allow',
      authorizationVersion: 1,
      evaluatorCalls: 1,
    });
    await expect(session.authorize()).resolves.toMatchObject({
      outcome: 'allow',
      authorizationVersion: 2,
      evaluatorCalls: 3,
    });
    expect(h.delays).toStrictEqual([]);
  });

  it('test 14: a denial on the retry stops finalization', async () => {
    const h = harness([allow(1), allow(2), deny('scope')]);
    const session = h.session();
    await session.authorize();
    expectRefused(await session.authorize(), 'auth.forbidden_scope', 403, 3);
  });

  it('test 15: a second version change fails closed with 503', async () => {
    const h = harness([allow(1), allow(2), allow(3), allow(3)]);
    const session = h.session();
    await session.authorize();
    expectUnavailable(await session.authorize(), 3);
    expect(h.evaluator.callCount).toBe(3);
  });

  it('test 15: a second change fails closed even with calls left', async () => {
    const h = harness([allow(1), allow(2), allow(1), allow(1)], {
      ...PROVISIONAL_DEFAULTS,
      maxEvaluatorCalls: 10,
    });
    const session = h.session();
    await session.authorize();
    expectUnavailable(await session.authorize(), 3);
  });

  it('test 58: a new version discards the earlier result and evaluates again', async () => {
    const h = harness([allow(7), allow(8), allow(8)]);
    const session = h.session();
    await session.authorize();
    const result = await session.authorize();
    expect(result).toMatchObject({
      outcome: 'allow',
      authorizationVersion: 8,
      evaluatorCalls: 3,
    });
    expect(h.evaluator.callCount).toBe(3);
  });

  it('test 58: the repeat stays inside the time budget', async () => {
    const h = harness([allow(1), { version: 2, takes: 5000 }, allow(2)]);
    const session = h.session();
    await session.authorize();
    expectUnavailable(await session.authorize(), 2);
  });

  it('test 58: a stale answer with a new version counts as the change', async () => {
    const h = harness([allow(1), stale(2), allow(3)]);
    const session = h.session();
    await session.authorize();
    expectUnavailable(await session.authorize(), 3);
  });
});

describe('retry budget', () => {
  it('test 59: network retries exhaust it: 503 with Retry-After 5', async () => {
    const h = harness([down(), down(), down(), allow()]);
    const result = await h.once();
    expectUnavailable(result, 3);
    expect(sent(result)).toStrictEqual({
      status: 503,
      headers: { 'Retry-After': 5 },
    });
    expect(h.evaluator.callCount).toBe(3);
    expect(h.delays).toStrictEqual([1, 2]);
  });

  it('test 59: retries, version changes and age overruns share it', async () => {
    const h = harness([stale(1), allow(1), allow(2), allow(2)]);
    const session = h.session();
    await expect(session.authorize()).resolves.toMatchObject({
      outcome: 'allow',
      evaluatorCalls: 2,
    });
    const result = await session.authorize();
    expectUnavailable(result, 3);
    expect(sent(result).headers).toStrictEqual({ 'Retry-After': 5 });
  });

  it('test 59: a second age overrun fails closed', async () => {
    const h = harness([stale(), stale(), allow()]);
    expectUnavailable(await h.once(), 2);
  });

  it('test 59: the time budget ends before the third call', async () => {
    const h = harness([down(2000), down(2000), allow()], undefined, 500);
    expectUnavailable(await h.once(), 2);
    expect(h.evaluator.callCount).toBe(2);
  });

  it('test 59: a slow delay cannot buy another call', async () => {
    const h = harness([down(), allow()], undefined, 5000);
    expectUnavailable(await h.once(), 1);
  });

  it('does not use an ALLOW that arrives after the deadline', async () => {
    const h = harness([{ takes: 5001 }]);
    expectUnavailable(await h.once(), 1);
  });

  it('does not use an ALLOW that arrives exactly at the deadline', async () => {
    const h = harness([{ takes: 5000 }]);
    expectUnavailable(await h.once(), 1);
  });

  it('uses an ALLOW that arrives just before the deadline', async () => {
    const h = harness([{ takes: 4999 }]);
    await expect(h.once()).resolves.toMatchObject({ outcome: 'allow' });
  });

  it('counts the deadline from the first call across authorizations', async () => {
    const h = harness([allow(), allow()]);
    const session = h.session();
    await session.authorize();
    h.advance(5000);
    expectUnavailable(await session.authorize(), 1);
  });

  it('keeps a refusal: no further call is made', async () => {
    const h = harness([down(), down(), down(), allow()]);
    const session = h.session();
    await session.authorize();
    expectUnavailable(await session.authorize(), 3);
    expect(h.evaluator.callCount).toBe(3);
  });

  it('cannot exceed the call limit with overlapping authorizations', async () => {
    const h = harness([allow(), allow(), allow(), allow()]);
    const session = h.session();
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => session.authorize()),
    );
    expect(h.evaluator.callCount).toBe(3);
    expect(results.map((result) => result.outcome)).not.toContain('allow');
  });

  it('fails closed when the delay function fails', async () => {
    const h = harness([down(), allow()]);
    expectUnavailable(
      await authorizeWithBudget(request, {
        ...h.dependencies,
        delay: () => Promise.reject(new Error('synthetic')),
      }),
      1,
    );
  });
});

describe('answers', () => {
  it('allows on the first call', async () => {
    const h = harness([allow(4)]);
    await expect(h.once()).resolves.toStrictEqual({
      outcome: 'allow',
      authorizationVersion: 4,
      evaluatedAt: iso(START),
      validUntil: iso(START + 600_000),
      answeredAt: START,
      evaluatorCalls: 1,
    });
    expect(h.delays).toStrictEqual([]);
  });

  it('evaluates a stale result again', async () => {
    const h = harness([stale(), allow()]);
    await expect(h.once()).resolves.toMatchObject({
      outcome: 'allow',
      evaluatedAt: iso(START),
      evaluatorCalls: 2,
    });
  });

  it('allows after a transient failure', async () => {
    const h = harness([down(), allow()]);
    await expect(h.once()).resolves.toMatchObject({
      outcome: 'allow',
      evaluatorCalls: 2,
    });
    expect(h.delays).toStrictEqual([1]);
  });

  it.each<[string | undefined, string]>([
    [undefined, 'auth.forbidden'],
    ['role', 'auth.forbidden_role'],
    ['scope', 'auth.forbidden_scope'],
  ])('never retries a DENY with reason %p', async (reason, code) => {
    const h = harness([deny(reason), allow()]);
    const result = await h.once();
    expect(result.outcome).toBe('deny');
    expectRefused(result, code, 403, 1);
  });

  it.each<[Error, string, number]>([
    [new EvaluatorDeviceRevokedError(), 'auth.device_revoked', 403],
    [new EvaluatorSessionInvalidError(), 'auth.session_invalid', 401],
  ])('never retries %p', async (error, code, status) => {
    const h = harness([{ error }, allow()]);
    const result = await h.once();
    expect(result.outcome).toBe('deny');
    expectRefused(result, code, status, 1);
  });

  it('test 57: a stale bearer is 401, not retried as a version conflict', async () => {
    const h = harness([
      allow(1),
      { error: new EvaluatorUnauthorizedError() },
      allow(2),
    ]);
    const session = h.session();
    await session.authorize();
    expectRefused(await session.authorize(), 'auth.token_invalid', 401, 2);
    expect(h.evaluator.callCount).toBe(2);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing field', { authorizationVersion: undefined }],
    ['another subject', { subject: 'USR-000002' }],
    ['another pair', { scopes: [] }],
    ['a deny reason', { denyReason: 'role' }],
    ['an ended session', { sessionExpiresAt: iso(START - 1) }],
  ])('fails closed on a malformed ALLOW with %s', async (_label, change) => {
    const h = harness([{ change }, { change }, { change }]);
    expectUnavailable(await h.once(), 3);
  });

  it('retries a malformed ALLOW within the budget', async () => {
    const h = harness([{ change: { scopes: [] } }, allow()]);
    await expect(h.once()).resolves.toMatchObject({
      outcome: 'allow',
      evaluatorCalls: 2,
    });
  });

  it.each<[string, Step]>([
    ['an unknown decision', { change: { decision: 'MAYBE' } }],
    [
      'a DENY for another subject',
      { change: { decision: 'DENY', subject: 'USR-000002' } },
    ],
    ['an unrecognised error', { error: new Error('synthetic') }],
  ])('does not retry %s', async (_label, step) => {
    const h = harness([step, allow()]);
    expectUnavailable(await h.once(), 1);
  });
});

describe('injected configuration', () => {
  it('names the provisional values', () => {
    expect(PROVISIONAL_DEFAULTS).toStrictEqual({
      maxAuthorizationAgeMs: 3000,
      retryBudgetMs: 5000,
      maxEvaluatorCalls: 3,
    });
  });

  it.each([1, 2, 5])('respects a call limit of %p', async (limit) => {
    const h = harness(
      Array.from({ length: 6 }, () => down()),
      { ...PROVISIONAL_DEFAULTS, maxEvaluatorCalls: limit },
    );
    expectUnavailable(await h.once(), limit);
    expect(h.evaluator.callCount).toBe(limit);
  });

  it('respects the time budget', async () => {
    const h = harness([down(100), allow()], {
      ...PROVISIONAL_DEFAULTS,
      retryBudgetMs: 100,
    });
    expectUnavailable(await h.once(), 1);
  });

  it('respects the maximum age', async () => {
    const older = harness([{ age: 8000 }], {
      ...PROVISIONAL_DEFAULTS,
      maxAuthorizationAgeMs: 10_000,
    });
    await expect(older.once()).resolves.toMatchObject({ outcome: 'allow' });
    const strict = harness([{ age: 501 }, { age: 501 }], {
      ...PROVISIONAL_DEFAULTS,
      maxAuthorizationAgeMs: 500,
    });
    expectUnavailable(await strict.once(), 2);
  });

  it.each<keyof AuthorizationBudgetConfig>([
    'maxAuthorizationAgeMs',
    'retryBudgetMs',
    'maxEvaluatorCalls',
  ])('never allows when %s is not a number', async (field) => {
    const h = harness([allow(), allow(), allow()], {
      ...PROVISIONAL_DEFAULTS,
      [field]: Number.NaN,
    });
    expect((await h.once()).outcome).toBe('unavailable');
  });
});
