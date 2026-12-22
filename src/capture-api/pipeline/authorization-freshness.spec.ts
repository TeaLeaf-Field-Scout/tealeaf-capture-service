import { CaptureHttpError } from '../../common/errors/error-body';
import { PROVISIONAL_DEFAULTS } from '../../authorization/application/authorize-with-budget';
import { DEFAULT_PIPELINE_CONFIG } from '../capture-api.config';
import {
  AuthorizationStaleError,
  assertAuthorizationFresh,
  withFreshAuthorization,
} from './authorization-freshness';
import type { CaptureRequestContext } from './request-context';

type Authorization = CaptureRequestContext['authorization'];

const runtimeAt = (state: { mono: number; wall: number }, maxAgeMs = 3000) => ({
  clock: () => state.wall,
  monotonicClock: () => state.mono,
  config: { ...DEFAULT_PIPELINE_CONFIG, authorization: { ...PROVISIONAL_DEFAULTS, maxAuthorizationAgeMs: maxAgeMs } },
});
const authorization = (over: Partial<Authorization> = {}): Authorization => ({
  authorizationVersion: 1,
  evaluatedAt: '2026-12-22T10:00:00Z',
  validUntil: new Date(2_000_000).toISOString(),
  answeredAt: 1_000_000,
  evaluatorCalls: 1,
  answeredAtMonotonic: 100,
  ...over,
});

describe('assertAuthorizationFresh (age on the monotonic clock, before the commit)', () => {
  const state = { mono: 100, wall: 1_500_000 };

  it('passes at age 0 and exactly at the limit', () => {
    state.mono = 100;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).not.toThrow();
    state.mono = 3100;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).not.toThrow();
  });
  it('fails one millisecond past the limit', () => {
    state.mono = 3101;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).toThrow(AuthorizationStaleError);
  });
  it('the limit is configuration', () => {
    state.mono = 600;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state, 400))).toThrow(AuthorizationStaleError);
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state, 600))).not.toThrow();
  });
  it('the age is the monotonic clock: a wall clock that moved on does not age the answer', () => {
    state.mono = 200;
    state.wall = 1_900_000; // still before validUntil
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).not.toThrow();
  });
  it('a monotonic clock that went backwards (negative age) is not trusted', () => {
    state.mono = 50;
    state.wall = 1_500_000;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).toThrow(AuthorizationStaleError);
  });
  it('an answer without a monotonic stamp, or a NaN clock, fails closed', () => {
    state.mono = 100;
    expect(() => assertAuthorizationFresh(authorization({ answeredAtMonotonic: undefined }), runtimeAt(state))).toThrow(AuthorizationStaleError);
    state.mono = Number.NaN;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).toThrow(AuthorizationStaleError);
  });
  it('a decision is never used after its validUntil', () => {
    state.mono = 200;
    state.wall = 2_000_000;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).toThrow(AuthorizationStaleError);
    state.wall = 1_999_999;
    expect(() => assertAuthorizationFresh(authorization(), runtimeAt(state))).not.toThrow();
  });
});

describe('withFreshAuthorization (abort, evaluate again outside the lock, retry once)', () => {
  const first = authorization({ evaluatorCalls: 1 });
  const renewed = authorization({ evaluatorCalls: 2, answeredAtMonotonic: 999 });

  it('a fresh first attempt runs once and never evaluates again', async () => {
    const reauthorize = jest.fn();
    const attempt = jest.fn().mockResolvedValue('ok');
    await expect(withFreshAuthorization({ ...first, reauthorize }, attempt)).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(reauthorize).not.toHaveBeenCalled();
  });

  it('one overrun: evaluates again once and runs the second attempt with the NEW answer', async () => {
    const reauthorize = jest.fn().mockResolvedValue(renewed);
    const attempt = jest.fn().mockRejectedValueOnce(new AuthorizationStaleError('too_old')).mockResolvedValueOnce('ok');
    await expect(withFreshAuthorization({ ...first, reauthorize }, attempt)).resolves.toBe('ok');
    expect(reauthorize).toHaveBeenCalledTimes(1);
    expect(attempt.mock.calls.map((c) => (c[0] as Authorization).evaluatorCalls)).toEqual([1, 2]);
  });

  it('a second overrun is 503 auth.unavailable, with no third attempt and no third evaluation', async () => {
    const reauthorize = jest.fn().mockResolvedValue(renewed);
    const attempt = jest.fn().mockRejectedValue(new AuthorizationStaleError('too_old'));
    await expect(withFreshAuthorization({ ...first, reauthorize }, attempt)).rejects.toMatchObject({ code: 'auth.unavailable' });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(reauthorize).toHaveBeenCalledTimes(1);
  });

  it('the evaluation is awaited between the attempts (the first attempt has already ended)', async () => {
    const order: string[] = [];
    const reauthorize = jest.fn(async () => {
      order.push('evaluate');
      return renewed;
    });
    const attempt = jest.fn(async () => {
      order.push('attempt');
      if (order.length === 1) throw new AuthorizationStaleError('too_old');
      return 'ok';
    });
    await withFreshAuthorization({ ...first, reauthorize }, attempt);
    expect(order).toEqual(['attempt', 'evaluate', 'attempt']);
  });

  it('a refusal of the new evaluation is that refusal (403 stays 403), and nothing is retried', async () => {
    const reauthorize = jest.fn().mockRejectedValue(new CaptureHttpError('auth.forbidden'));
    const attempt = jest.fn().mockRejectedValue(new AuthorizationStaleError('too_old'));
    await expect(withFreshAuthorization({ ...first, reauthorize }, attempt)).rejects.toMatchObject({ code: 'auth.forbidden' });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('any other error is never retried', async () => {
    const reauthorize = jest.fn();
    const attempt = jest.fn().mockRejectedValue(new CaptureHttpError('submission_version_conflict'));
    await expect(withFreshAuthorization({ ...first, reauthorize }, attempt)).rejects.toMatchObject({ code: 'submission_version_conflict' });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(reauthorize).not.toHaveBeenCalled();
  });

  it('without a way to evaluate again, an overrun is 503 (fail closed)', async () => {
    const attempt = jest.fn().mockRejectedValue(new AuthorizationStaleError('too_old'));
    await expect(withFreshAuthorization(first, attempt)).rejects.toMatchObject({ code: 'auth.unavailable' });
  });
});
