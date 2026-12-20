import type { ErrorCode } from '../../common/errors/error-registry';
import {
  EvaluatorDeviceRevokedError,
  type EvaluatorRequest,
  EvaluatorSessionInvalidError,
  EvaluatorTransportError,
  EvaluatorUnauthorizedError,
} from '../domain/evaluator.types';
import { SyntheticAuthorizationEvaluator } from '../infrastructure/synthetic-evaluator';
import {
  type AuthorizationDecision,
  decide,
  DEFAULT_AUTHORIZATION_DECISION_CONFIG,
  mapEvaluatorError,
} from './map-authorization-decision';
import { parseEvaluatorResponse } from './parse-evaluator-response';

const EVALUATED = Date.parse('2026-01-15T10:00:00.000Z');
const at = (offsetMs: number) => new Date(EVALUATED + offsetMs).toISOString();

const request: EvaluatorRequest = {
  subject: 'USR-000001',
  permission: 'capture.observation.submit',
  estateId: 'EST-000001',
  divisionId: 'DIV-000001',
  correlationId: '3f2504e0-4f89-4d3a-9a0c-0305e82c3301',
};

const allow = {
  subject: request.subject,
  scopes: [{ estateId: request.estateId, divisionId: request.divisionId }],
  permission: request.permission,
  decision: 'ALLOW',
  authorizationVersion: 7,
  evaluatedAt: at(0),
  correlationId: request.correlationId,
  sessionExpiresAt: at(3_600_000),
  validUntil: at(60_000),
};

const denied = { ...allow, decision: 'DENY', scopes: [] };

const run = (raw: unknown, offsetMs = 1000, maxAgeMs?: number) =>
  decide(
    request,
    raw,
    () => EVALUATED + offsetMs,
    maxAgeMs === undefined ? undefined : { maxAuthorizationAgeMs: maxAgeMs },
  );

function expectError(
  result: AuthorizationDecision,
  outcome: 'deny' | 'unavailable',
  code: ErrorCode,
) {
  expect(result).toMatchObject({ outcome, error: { code } });
}

describe('decide: allow and stale', () => {
  it('allows a valid ALLOW', () => {
    expect(run(allow)).toStrictEqual({
      outcome: 'allow',
      authorizationVersion: 7,
      evaluatedAt: allow.evaluatedAt,
      validUntil: allow.validUntil,
    });
  });

  it('accepts a string version and one matching pair among several', () => {
    const raw = {
      ...allow,
      authorizationVersion: 'v7',
      scopes: [
        { estateId: 'EST-000002', divisionId: 'DIV-000002' },
        ...allow.scopes,
      ],
    };
    expect(run(raw)).toMatchObject({
      outcome: 'allow',
      authorizationVersion: 'v7',
    });
  });

  it('allows at the age limit and is stale just after it', () => {
    expect(DEFAULT_AUTHORIZATION_DECISION_CONFIG.maxAuthorizationAgeMs).toBe(
      3000,
    );
    expect(run(allow, 3000).outcome).toBe('allow');
    expect(run(allow, 3001)).toStrictEqual({
      outcome: 'stale',
      reason: 'max_age',
    });
  });

  it('uses the configured age limit', () => {
    expect(run(allow, 5000, 10_000).outcome).toBe('allow');
    expect(run(allow, 501, 500).outcome).toBe('stale');
  });

  it('is stale after validUntil, not at it', () => {
    const raw = { ...allow, validUntil: at(1000) };
    expect(run(raw, 1000).outcome).toBe('allow');
    expect(run(raw, 1001)).toStrictEqual({
      outcome: 'stale',
      reason: 'valid_until_passed',
    });
  });

  it('is stale when evaluatedAt is too far in the future', () => {
    expect(run(allow, -3000).outcome).toBe('allow');
    expect(run(allow, -3001)).toStrictEqual({
      outcome: 'stale',
      reason: 'evaluated_in_future',
    });
  });

  it('never allows an expired session, whatever validUntil says', () => {
    const raw = { ...allow, sessionExpiresAt: at(999) };
    expectError(run(raw, 1000), 'unavailable', 'auth.unavailable');
  });

  it('does not let a long session extend validUntil', () => {
    const raw = { ...allow, validUntil: at(500) };
    expect(run(raw, 1000).outcome).toBe('stale');
  });

  it('never allows with an invalid clock or age limit', () => {
    expect(decide(request, allow, () => NaN).outcome).not.toBe('allow');
    expect(run(allow, 1000, NaN).outcome).not.toBe('allow');
  });
});

describe('decide: deny', () => {
  it.each<[string | undefined, ErrorCode]>([
    [undefined, 'auth.forbidden'],
    ['role', 'auth.forbidden_role'],
    ['scope', 'auth.forbidden_scope'],
  ])('maps denyReason %p to %s', (denyReason, code) => {
    const result = run({ ...denied, ...(denyReason && { denyReason }) });
    expectError(result, 'deny', code);
  });

  it('stays a deny however old the answer is', () => {
    expectError(run(denied, 9_000_000), 'deny', 'auth.forbidden');
  });
});

describe('decide: unavailable', () => {
  it.each<[string, object]>([
    ['unknown decision', { decision: 'MAYBE' }],
    ['lowercase decision', { decision: 'allow' }],
    ['unknown denyReason', { decision: 'DENY', denyReason: 'other' }],
    ['null denyReason', { decision: 'DENY', denyReason: null }],
    ['ALLOW with a denyReason', { denyReason: 'role' }],
    ['another permission', { permission: 'synthetic.other' }],
    ['another subject', { subject: 'USR-000002' }],
    ['correlationId mismatch', { correlationId: 'corr-other' }],
    ['no scopes', { scopes: [] }],
    [
      'another estate',
      { scopes: [{ estateId: 'EST-000002', divisionId: 'DIV-000001' }] },
    ],
    [
      'another division',
      { scopes: [{ estateId: 'EST-000001', divisionId: 'DIV-000002' }] },
    ],
    [
      'pair split over two scopes',
      {
        scopes: [
          { estateId: 'EST-000001', divisionId: 'DIV-000002' },
          { estateId: 'EST-000002', divisionId: 'DIV-000001' },
        ],
      },
    ],
    ['scope without a division', { scopes: [{ estateId: 'EST-000001' }] }],
    ['null scope', { scopes: [null] }],
    ['undefined scope', { scopes: [undefined] }],
  ])('for %s', (_label, change) => {
    expectError(
      run({ ...allow, ...change }),
      'unavailable',
      'auth.unavailable',
    );
  });

  it.each(['correlationId', 'subject', 'permission'])(
    'for a DENY with a different %s',
    (field) => {
      const raw = { ...denied, [field]: 'synthetic-other' };
      expectError(run(raw), 'unavailable', 'auth.unavailable');
    },
  );

  it.each(Object.keys(allow))('when %s is missing', (field) => {
    const raw: Record<string, unknown> = { ...allow };
    delete raw[field];
    expect(parseEvaluatorResponse(raw)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expectError(run(raw), 'unavailable', 'auth.unavailable');
  });

  it.each(Object.keys(allow))('when %s has the wrong type', (field) => {
    expectError(
      run({ ...allow, [field]: true }),
      'unavailable',
      'auth.unavailable',
    );
  });

  it.each([
    '',
    'yesterday',
    '2026-01-15',
    '2026-01-15T10:00:00',
    '2026-02-30T10:00:00Z',
    '2026-13-01T10:00:00Z',
    '2026-01-15T24:00:00Z',
  ])('for the timestamp %p', (value) => {
    for (const field of ['evaluatedAt', 'sessionExpiresAt', 'validUntil']) {
      expect(parseEvaluatorResponse({ ...allow, [field]: value }).ok).toBe(
        false,
      );
    }
  });

  it('accepts a timestamp with an offset', () => {
    const raw = { ...allow, evaluatedAt: '2026-01-15T15:30:00+05:30' };
    expect(run(raw).outcome).toBe('allow');
  });

  // Rows are wrapped because Jest spreads an array row into separate arguments.
  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['string', 'ALLOW'],
    ['number', 42],
    ['boolean', true],
    ['empty array', []],
    ['array holding an ALLOW', [allow]],
    ['empty object', {}],
    [
      'throwing getter',
      {
        get subject(): string {
          throw new Error('hostile');
        },
      },
    ],
  ])('does not throw for %s', (_label, raw) => {
    expectError(run(raw), 'unavailable', 'auth.unavailable');
  });
});

describe('mapEvaluatorError', () => {
  it.each<[unknown, ErrorCode]>([
    [new EvaluatorTransportError(), 'auth.unavailable'],
    [new EvaluatorSessionInvalidError(), 'auth.session_invalid'],
    [new EvaluatorDeviceRevokedError(), 'auth.device_revoked'],
    [new EvaluatorUnauthorizedError(), 'auth.token_invalid'],
    [new Error('unexpected'), 'auth.unavailable'],
    [undefined, 'auth.unavailable'],
  ])('maps %p to %s', (error, code) => {
    expect(mapEvaluatorError(error).code).toBe(code);
  });
});

describe('SyntheticAuthorizationEvaluator', () => {
  it('plays the queue in order and counts every call', async () => {
    const evaluator = new SyntheticAuthorizationEvaluator([
      allow,
      new EvaluatorTransportError(),
    ]);
    expect(evaluator.callCount).toBe(0);
    await expect(evaluator.evaluate(request)).resolves.toBe(allow);
    await expect(evaluator.evaluate(request)).rejects.toBeInstanceOf(
      EvaluatorTransportError,
    );
    await expect(evaluator.evaluate(request)).rejects.toThrow(
      'no answer scripted',
    );
    expect(evaluator.callCount).toBe(3);
  });

  it('calls the function once per request', async () => {
    const evaluator = new SyntheticAuthorizationEvaluator((input, call) => ({
      input,
      call,
    }));
    await evaluator.evaluate(request);
    await expect(evaluator.evaluate(request)).resolves.toEqual({
      input: request,
      call: 2,
    });
    expect(evaluator.callCount).toBe(2);
  });
});
