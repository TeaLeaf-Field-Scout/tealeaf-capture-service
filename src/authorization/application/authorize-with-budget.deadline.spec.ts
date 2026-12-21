/**
 * Overall deadline of the authorization orchestrator. Fake clocks, fake scheduler and
 * hand-settled evaluator calls only: no real time passes.
 */
import {
  EvaluatorSessionInvalidError,
  EvaluatorTransportError,
  type EvaluatorRequest,
} from '../domain/evaluator.types';
import {
  type AuthorizationBudgetConfig,
  type AuthorizationBudgetDependencies,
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

const answerAt = (time: number, change: object = {}) => ({
  subject: request.subject,
  scopes: [{ estateId: request.estateId, divisionId: request.divisionId }],
  permission: request.permission,
  decision: 'ALLOW',
  authorizationVersion: 1,
  evaluatedAt: iso(time),
  correlationId: request.correlationId,
  sessionExpiresAt: iso(START + 3_600_000),
  validUntil: iso(START + 600_000),
  ...change,
});

/** Lets every pending promise reaction run, and lets Node report unhandled rejections. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Call {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  signal?: AbortSignal;
}

function harness(config: Partial<AuthorizationBudgetConfig> = {}) {
  let elapsed = 0;
  /** What the monotonic clock reads instead of the true elapsed time. */
  let reading: (() => number) | undefined;
  let wallOffset = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  const scheduled: number[] = [];
  const calls: Call[] = [];
  const delays: Call[] = [];
  const held = (into: Call[], signal?: AbortSignal) =>
    new Promise<any>((resolve, reject) => {
      into.push({ resolve, reject, signal });
    });

  const dependencies: AuthorizationBudgetDependencies = {
    evaluator: { evaluate: (_request, signal) => held(calls, signal) },
    clock: () => START + elapsed + wallOffset,
    monotonicClock: () => (reading ? reading() : elapsed),
    scheduler: {
      schedule: (run, delayMs) => {
        const timer = { at: elapsed + delayMs, run };
        timers.add(timer);
        scheduled.push(delayMs);
        return () => void timers.delete(timer);
      },
    },
    delay: (_retryNumber, signal) => held(delays, signal),
    config: { ...PROVISIONAL_DEFAULTS, ...config },
  };

  /** Moves time without running timers, like a busy event loop. */
  const move = (ms: number) => {
    elapsed += ms;
  };

  return {
    dependencies,
    calls,
    delays,
    scheduled,
    move,
    pending: () => timers.size,
    advance: async (ms: number) => {
      move(ms);
      for (const timer of Array.from(timers)) {
        if (timer.at <= elapsed && timers.delete(timer)) timer.run();
      }
      await flush();
    },
    setReading: (next: () => number) => (reading = next),
    shiftWall: (ms: number) => (wallOffset += ms),
    answer: (change?: object) => answerAt(START + elapsed + wallOffset, change),
    session: () => createAuthorizationSession(request, dependencies),
  };
}

/** The result once there is one; `undefined` while still waiting. */
function track(promise: Promise<BudgetedAuthorization>) {
  const state: { result?: BudgetedAuthorization } = {};
  void promise.then((result) => (state.result = result));
  return state;
}

const UNAVAILABLE = {
  outcome: 'unavailable',
  error: { code: 'auth.unavailable' },
};

describe('a call that never settles', () => {
  it('fails closed at the deadline, aborts the call and leaves no timer', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    await h.advance(4999);
    expect(state.result).toBeUndefined();
    expect(h.calls[0].signal?.aborted).toBe(false);

    await h.advance(1);
    expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 1 });
    expect(h.calls[0].signal?.aborted).toBe(true);
    expect(h.scheduled).toStrictEqual([5000]);
    expect(h.pending()).toBe(0);

    await h.advance(3_600_000);
    expect(h.calls).toHaveLength(1);
    expect(h.delays).toHaveLength(0);
  });

  it('ends every overlapping authorization at the same deadline', async () => {
    const h = harness();
    const session = h.session();
    const states = [1, 2, 3].map(() => track(session.authorize()));
    await h.advance(5000);
    for (const state of states) {
      expect(state.result).toMatchObject(UNAVAILABLE);
    }
    expect(h.pending()).toBe(0);
  });
});

describe('late results', () => {
  async function timedOut() {
    const h = harness();
    const session = h.session();
    const state = track(session.authorize());
    await h.advance(5000);
    return { h, session, state, first: state.result };
  }

  async function expectUnchanged({
    h,
    session,
    state,
    first,
  }: Awaited<ReturnType<typeof timedOut>>) {
    await flush();
    expect(state.result).toBe(first);
    expect(first).toMatchObject(UNAVAILABLE);
    await expect(session.authorize()).resolves.toMatchObject({
      ...UNAVAILABLE,
      evaluatorCalls: 1,
    });
    expect(h.calls).toHaveLength(1);
    expect(h.delays).toHaveLength(0);
    expect(h.pending()).toBe(0);
  }

  it('ignores an ALLOW that arrives after the deadline', async () => {
    const run = await timedOut();
    run.h.calls[0].resolve(run.h.answer());
    await expectUnchanged(run);
  });

  it('ignores a DENY that arrives after the deadline', async () => {
    const run = await timedOut();
    run.h.calls[0].resolve(
      run.h.answer({ decision: 'DENY', scopes: [], denyReason: 'role' }),
    );
    await expectUnchanged(run);
  });

  it.each([
    new EvaluatorTransportError(),
    new EvaluatorSessionInvalidError(),
    new Error('synthetic'),
  ])('handles and ignores a late rejection with %p', async (error) => {
    const run = await timedOut();
    run.h.calls[0].reject(error);
    await expectUnchanged(run);
  });
});

describe('the deadline boundary: exactly at the deadline is too late', () => {
  it('uses an ALLOW one millisecond before the deadline', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    await h.advance(4999);
    h.calls[0].resolve(h.answer());
    await flush();
    expect(state.result).toMatchObject({ outcome: 'allow' });
    expect(h.calls[0].signal?.aborted).toBe(false);
    expect(h.pending()).toBe(0);
  });

  it.each<[string, (call: Call, answer: object) => void]>([
    ['an ALLOW', (call, answer) => call.resolve(answer)],
    ['a refusal', (call) => call.reject(new EvaluatorSessionInvalidError())],
  ])(
    'ignores %s handled before the due timer has run',
    async (_label, settle) => {
      const h = harness();
      const state = track(h.session().authorize());
      h.move(5000);
      settle(h.calls[0], h.answer());
      await flush();
      expect(state.result).toMatchObject(UNAVAILABLE);
      expect(h.pending()).toBe(0);
    },
  );
});

describe('retries and the remaining budget', () => {
  const fail = async (h: ReturnType<typeof harness>, index: number) => {
    h.calls[index].reject(new EvaluatorTransportError());
    await flush();
  };

  it('bounds a delay that never settles, and aborts it', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    await h.advance(1000);
    await fail(h, 0);
    expect(h.delays).toHaveLength(1);

    await h.advance(4000);
    expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 1 });
    expect(h.delays[0].signal?.aborted).toBe(true);
    h.delays[0].resolve(undefined);
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.pending()).toBe(0);
  });

  it('gives each wait only what is left', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    await h.advance(1000);
    await fail(h, 0);
    await h.advance(500);
    h.delays[0].resolve(undefined);
    await flush();
    expect(h.scheduled).toStrictEqual([5000, 4000, 3500]);

    await h.advance(3500);
    expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 2 });
    expect(h.calls[1].signal?.aborted).toBe(true);
    expect(h.pending()).toBe(0);
  });

  it('starts no delay once the budget is used up', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    h.move(5000);
    await fail(h, 0);
    expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 1 });
    expect(h.delays).toHaveLength(0);
    expect(h.pending()).toBe(0);
  });

  it('starts no call when the delay ends at the deadline', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    await fail(h, 0);
    h.move(5000);
    h.delays[0].resolve(undefined);
    await flush();
    expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 1 });
    expect(h.calls).toHaveLength(1);
    expect(h.pending()).toBe(0);
  });

  it('keeps the call limit while time is left', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    for (const index of [0, 1]) {
      await fail(h, index);
      h.delays[index].resolve(undefined);
      await flush();
    }
    await fail(h, 2);
    expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 3 });
    expect(h.delays).toHaveLength(2);
    expect(h.pending()).toBe(0);
  });

  it('shares the deadline with a later authorization, with no timer between them', async () => {
    const h = harness();
    const session = h.session();
    const first = track(session.authorize());
    h.calls[0].resolve(h.answer());
    await flush();
    expect(first.result).toMatchObject({ outcome: 'allow' });
    expect(h.pending()).toBe(0);

    await h.advance(3000);
    const second = track(session.authorize());
    expect(h.scheduled).toStrictEqual([5000, 2000]);
    await h.advance(2000);
    expect(second.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 2 });
    expect(h.pending()).toBe(0);
  });
});

describe('timing anomalies', () => {
  const anomalies: [string, () => number][] = [
    ['goes backwards', () => -1],
    ['is NaN', () => Number.NaN],
    ['is infinite', () => Number.POSITIVE_INFINITY],
    [
      'throws',
      () => {
        throw new Error('synthetic');
      },
    ],
  ];

  it.each(anomalies)(
    'fails closed when the monotonic clock %s during a call',
    async (_label, broken) => {
      const h = harness();
      const state = track(h.session().authorize());
      h.setReading(broken);
      h.calls[0].resolve(h.answer());
      await flush();
      expect(state.result).toMatchObject(UNAVAILABLE);
      expect(h.pending()).toBe(0);
    },
  );

  it.each(anomalies.slice(1))(
    'makes no call when the monotonic clock %s from the start',
    async (_label, broken) => {
      const h = harness();
      h.setReading(broken);
      await expect(h.session().authorize()).resolves.toMatchObject({
        ...UNAVAILABLE,
        evaluatorCalls: 0,
      });
      expect(h.calls).toHaveLength(0);
    },
  );

  it('notices a step backwards between two authorizations', async () => {
    const h = harness();
    const session = h.session();
    await h.advance(100);
    const first = session.authorize();
    h.calls[0].resolve(h.answer());
    await first;
    h.setReading(() => 99);
    await expect(session.authorize()).resolves.toMatchObject(UNAVAILABLE);
    expect(h.calls).toHaveLength(1);
  });

  it('keeps the deadline when the wall clock is set back', async () => {
    const h = harness();
    const state = track(h.session().authorize());
    h.shiftWall(-3_600_000);
    await h.advance(5000);
    expect(state.result).toMatchObject(UNAVAILABLE);
  });

  it.each<[string, () => number]>(anomalies.slice(1))(
    'fails closed when the wall clock %s',
    async (_label, clock) => {
      const h = harness();
      h.dependencies.clock = clock;
      const state = track(h.session().authorize());
      h.calls[0].resolve(h.answer());
      await flush();
      expect(state.result).toMatchObject({ ...UNAVAILABLE, evaluatorCalls: 1 });
      expect(h.pending()).toBe(0);
    },
  );

  it.each<[keyof AuthorizationBudgetConfig, number]>([
    ['retryBudgetMs', 0],
    ['retryBudgetMs', -1],
    ['retryBudgetMs', Number.POSITIVE_INFINITY],
    ['retryBudgetMs', 2_147_483_648],
    ['maxEvaluatorCalls', 0],
    ['maxEvaluatorCalls', 1.5],
    ['maxEvaluatorCalls', Number.POSITIVE_INFINITY],
    ['maxAuthorizationAgeMs', -1],
    ['maxAuthorizationAgeMs', Number.POSITIVE_INFINITY],
  ])('makes no call when %s is %p', async (field, value) => {
    const h = harness({ [field]: value });
    await expect(h.session().authorize()).resolves.toMatchObject({
      ...UNAVAILABLE,
      evaluatorCalls: 0,
    });
    expect(h.calls).toHaveLength(0);
    expect(h.pending()).toBe(0);
  });
});

describe('faults around the timer', () => {
  it('makes no call when the scheduler throws', async () => {
    const h = harness();
    h.dependencies.scheduler = {
      schedule: () => {
        throw new Error('synthetic');
      },
    };
    await expect(h.session().authorize()).resolves.toMatchObject({
      ...UNAVAILABLE,
      evaluatorCalls: 0,
    });
    expect(h.calls).toHaveLength(0);
  });

  it('fails closed when cancelling a timer throws', async () => {
    const h = harness();
    h.dependencies.scheduler = {
      schedule: () => () => {
        throw new Error('synthetic');
      },
    };
    const state = track(h.session().authorize());
    h.calls[0].resolve(h.answer());
    await flush();
    expect(state.result).toMatchObject(UNAVAILABLE);
  });

  it('makes no call when the timer fires at once', async () => {
    const h = harness();
    h.dependencies.scheduler = {
      schedule: (run) => {
        run();
        return () => undefined;
      },
    };
    await expect(h.session().authorize()).resolves.toMatchObject({
      ...UNAVAILABLE,
      evaluatorCalls: 0,
    });
    expect(h.calls).toHaveLength(0);
  });

  it('clears the timer when the evaluator throws at once', async () => {
    const h = harness();
    h.dependencies.evaluator = {
      evaluate: () => {
        throw new EvaluatorSessionInvalidError();
      },
    };
    await expect(h.session().authorize()).resolves.toMatchObject({
      outcome: 'deny',
      error: { code: 'auth.session_invalid' },
      evaluatorCalls: 1,
    });
    expect(h.pending()).toBe(0);
  });
});
