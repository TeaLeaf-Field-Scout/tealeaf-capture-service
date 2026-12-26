import type { EvaluatorRequest } from '../../authorization/domain/evaluator.types';
import { DEFAULT_PIPELINE_CONFIG } from '../capture-api.config';
import type { PipelineRuntime } from '../capture-api.tokens';
import { authorizeAtBoundary } from './authorize-request';
import { realRuntime } from './real-time';

const answer = (request: EvaluatorRequest, over: Record<string, unknown> = {}) => ({
  subject: request.subject,
  scopes: [{ estateId: request.estateId, divisionId: request.divisionId }],
  permission: request.permission,
  decision: 'ALLOW',
  authorizationVersion: 1,
  evaluatedAt: new Date().toISOString(),
  correlationId: request.correlationId,
  sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  validUntil: new Date(Date.now() + 600_000).toISOString(),
  ...over,
});
const input = { subject: 'u', permission: 'p', pair: { estateId: 'e', divisionId: 'd' }, correlationId: 'corr-0001' };

describe('authorizeAtBoundary: the monotonic stamp and reauthorize (B2.5)', () => {
  it('stamps the answer on the monotonic clock', async () => {
    const runtime: PipelineRuntime = { ...realRuntime(), monotonicClock: () => 5000 };
    const outcome = await authorizeAtBoundary({ evaluate: async (r) => answer(r) }, runtime, input);
    expect(outcome.answeredAtMonotonic).toBeLessThanOrEqual(5000);
    expect(outcome.answeredAtMonotonic).toBeGreaterThan(4000);
    expect(outcome.evaluatorCalls).toBe(1);
  });

  it('time already spent between the orchestrator stamp and the return makes the answer older, never younger', async () => {
    let reads = 0;
    // the orchestrator stamps the answer with the first reading; the boundary reads the clock again afterwards
    const clock = () => Date.now() + (reads++ > 0 ? 250 : 0);
    const runtime: PipelineRuntime = { ...realRuntime(), clock, monotonicClock: () => 5000 };
    const outcome = await authorizeAtBoundary({ evaluate: async (r) => answer(r) }, runtime, input);
    expect(outcome.answeredAtMonotonic).toBeLessThanOrEqual(5000 - 200);
  });

  it('reauthorize asks the evaluator again on the SAME session: the call count is shared and capped at three', async () => {
    const calls: EvaluatorRequest[] = [];
    // Controlled clocks: both advance together, only when the evaluator answers (10 ms per call), so the stamps are
    // exact and nothing depends on real elapsed time or on Date.now() / performance.now() rounding.
    const wallStart = Date.now();
    let elapsed = 0;
    const MONOTONIC_START = 10_000;
    const runtime: PipelineRuntime = {
      ...realRuntime(),
      clock: () => wallStart + elapsed,
      monotonicClock: () => MONOTONIC_START + elapsed,
    };
    const evaluator = {
      evaluate: async (r: EvaluatorRequest) => {
        calls.push(r);
        elapsed += 10;
        return answer(r, { evaluatedAt: new Date(wallStart + elapsed).toISOString() });
      },
    };
    const first = await authorizeAtBoundary(evaluator, runtime, input);
    const second = await first.reauthorize();
    const third = await second.reauthorize();
    expect([first.evaluatorCalls, second.evaluatorCalls, third.evaluatorCalls]).toEqual([1, 2, 3]);
    await expect(third.reauthorize()).rejects.toMatchObject({ code: 'auth.unavailable' }); // a fourth call is never made
    expect(calls).toHaveLength(3);
    // Each reauthorize is a NEW evaluation: its answer is stamped at its own (later) time, exactly 10 ms apart.
    expect(second.answeredAtMonotonic - first.answeredAtMonotonic).toBe(10);
    expect(third.answeredAtMonotonic - second.answeredAtMonotonic).toBe(10);
    expect(calls.map((c) => c.correlationId)).toEqual(['corr-0001', 'corr-0001', 'corr-0001']); // same session: same request
  });

  it('a later refusal is a registry error, and is final', async () => {
    let n = 0;
    const evaluator = {
      evaluate: async (r: EvaluatorRequest) => (++n === 1 ? answer(r) : answer(r, { decision: 'DENY', scopes: [], denyReason: 'scope' })),
    };
    const first = await authorizeAtBoundary(evaluator, realRuntime(), input);
    await expect(first.reauthorize()).rejects.toMatchObject({ code: 'auth.forbidden_scope' });
    await expect(first.reauthorize()).rejects.toMatchObject({ code: 'auth.forbidden_scope' });
    expect(n).toBe(2);
  });

  it('the retry budget is shared: once it is used up, reauthorize fails closed without asking again', async () => {
    let mono = 0;
    const runtime: PipelineRuntime = { ...realRuntime(), monotonicClock: () => mono, config: { ...DEFAULT_PIPELINE_CONFIG } };
    let calls = 0;
    const evaluator = {
      evaluate: async (r: EvaluatorRequest) => {
        calls += 1;
        return answer(r);
      },
    };
    const first = await authorizeAtBoundary(evaluator, runtime, input);
    mono = DEFAULT_PIPELINE_CONFIG.authorization.retryBudgetMs + 1;
    await expect(first.reauthorize()).rejects.toMatchObject({ code: 'auth.unavailable' });
    expect(calls).toBe(1);
  });
});
