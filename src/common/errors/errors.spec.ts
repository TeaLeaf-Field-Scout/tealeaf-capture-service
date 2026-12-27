import { type ArgumentsHost, Logger } from '@nestjs/common';
import {
  buildErrorBody,
  CaptureExceptionFilter,
  CaptureHttpError,
  ERROR_REGISTRY,
  type ErrorCode,
  type ErrorDetails,
  getErrorStatus,
} from './index';

const EXPECTED: [ErrorCode, number][] = [
  ['request_malformed', 400],
  ['auth.token_missing', 401],
  ['auth.token_malformed', 401],
  ['auth.token_invalid', 401],
  ['auth.token_expired', 401],
  ['auth.session_invalid', 401],
  ['auth.forbidden', 403],
  ['auth.forbidden_role', 403],
  ['auth.forbidden_scope', 403],
  ['auth.device_revoked', 403],
  ['not_found', 404],
  ['manifest_changed', 409],
  ['submission_generation_stale', 409],
  ['submission_version_conflict', 409],
  ['submission_already_finalized', 409],
  ['request_in_progress', 409],
  ['submission_expired', 410],
  ['payload_too_large', 413],
  ['unsupported_media_type', 415],
  ['validation_failed', 422],
  ['photo_count_out_of_range', 422],
  ['capture_context_immutable', 422],
  ['idempotency_key_reused', 422],
  ['image_hash_mismatch', 422],
  ['submission_incomplete', 422],
  ['submission_quarantined', 422],
  ['rate_limited', 429],
  ['auth.unavailable', 503],
  ['storage.unavailable', 503],
];

describe('error registry parity', () => {
  it('has exactly the 29 codes', () => {
    expect(EXPECTED).toHaveLength(29);
    expect(Object.keys(ERROR_REGISTRY).sort()).toEqual(
      EXPECTED.map(([code]) => code).sort(),
    );
  });

  it.each(EXPECTED)('%s -> %i', (code, status) => {
    expect(ERROR_REGISTRY[code]).toBe(status);
    expect(getErrorStatus(code)).toBe(status);
  });
});

describe('buildErrorBody', () => {
  it('omits details when there are none', () => {
    expect(buildErrorBody('not_found', 'corr-0001')).toStrictEqual({
      code: 'not_found',
      correlationId: 'corr-0001',
    });
  });

  it('keeps the whitelisted fields', () => {
    const details = {
      clientId: 'client-1',
      restartAllowed: false,
      retryAfterSeconds: 0,
    };
    expect(
      buildErrorBody('submission_expired', 'corr-0001', details).details,
    ).toStrictEqual(details);
  });

  it('drops every other field', () => {
    const details = {
      restartAllowed: true,
      stack: 'at x',
      sql: 'select 1',
      reason: 'internal',
      identityReason: 'revoked',
    } as ErrorDetails;
    expect(
      buildErrorBody('auth.forbidden', 'corr-0001', details).details,
    ).toStrictEqual({ restartAllowed: true });
  });

  it('drops whitelisted fields with unsafe values', () => {
    const details = {
      clientId: 'select * from users',
      restartAllowed: 'yes',
      retryAfterSeconds: -1,
    } as unknown as ErrorDetails;
    expect(buildErrorBody('rate_limited', 'corr-0001', details)).toStrictEqual({
      code: 'rate_limited',
      correlationId: 'corr-0001',
    });
  });
});

describe('CaptureExceptionFilter', () => {
  function run(exception: unknown, correlationId?: string) {
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ correlationId }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    new CaptureExceptionFilter().catch(exception, host);
    return response;
  }

  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  it('maps CaptureHttpError to status and body', () => {
    const res = run(
      new CaptureHttpError('submission_expired', { restartAllowed: true }),
      'corr-0001',
    );
    expect(res.status).toHaveBeenCalledWith(410);
    expect(res.json).toHaveBeenCalledWith({
      code: 'submission_expired',
      correlationId: 'corr-0001',
      details: { restartAllowed: true },
    });
    expect(res.setHeader).not.toHaveBeenCalled();
  });

  it('sets Retry-After: 5 for auth.unavailable', () => {
    const res = run(new CaptureHttpError('auth.unavailable'), 'corr-0001');
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 5);
  });

  it('sets Retry-After: 5 (PROVISIONAL) for storage.unavailable and keeps the envelope and correlation id', () => {
    const res = run(new CaptureHttpError('storage.unavailable'), 'corr-0001');
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 5);
    expect(res.json).toHaveBeenCalledWith({ code: 'storage.unavailable', correlationId: 'corr-0001' });
  });

  it('does not set Retry-After for other codes', () => {
    expect(run(new CaptureHttpError('not_found'), 'corr-0001').setHeader).not.toHaveBeenCalled();
  });

  it('returns a generic 500 and leaks nothing for unknown errors', () => {
    const res = run(new Error('password=hunter2 select 1'), 'corr-0001');
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      code: 'internal_error',
      correlationId: 'corr-0001',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('hunter2');
  });

  it('generates a correlation id when the request has none', () => {
    const res = run('boom');
    const [header, id] = res.setHeader.mock.calls[0] as [string, string];
    expect(header).toBe('X-Correlation-Id');
    expect(res.json).toHaveBeenCalledWith({
      code: 'internal_error',
      correlationId: id,
    });
  });
});

describe('buildErrorBody detail keys for submissions', () => {
  const build = (details: object) =>
    buildErrorBody('submission_generation_stale', 'corr-0001', details).details;
  const uuid = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301';

  it('keeps every safe value', () => {
    const details = {
      currentGeneration: 0,
      currentSubmissionVersion: 3,
      estateId: 'EST_000-2',
      divisionId: 'D'.repeat(64),
      clientImageId: uuid,
    };
    expect(build(details)).toStrictEqual(details);
  });

  it.each(['evidence_pending', 'quarantined', 'expired', 'finalized'])(
    'keeps the state %s',
    (state) => {
      expect(build({ state })).toStrictEqual({ state });
    },
  );

  it.each<[string, unknown]>([
    ['currentGeneration', -1],
    ['currentGeneration', 1.5],
    ['currentGeneration', '2'],
    ['currentSubmissionVersion', NaN],
    ['currentSubmissionVersion', Infinity],
    ['state', 'deleted'],
    ['state', 'EXPIRED'],
    ['state', 1],
    ['estateId', ''],
    ['estateId', 'a b'],
    ['estateId', 'E'.repeat(65)],
    ['divisionId', "x';--"],
    ['divisionId', { id: 'x' }],
    ['clientImageId', 'IMG-000001'],
    ['clientImageId', uuid.toUpperCase()],
    ['reason', 'internal'],
    ['generation', 2],
    ['stack', 'at x'],
  ])('drops %s = %p', (key, value) => {
    expect(build({ [key]: value })).toBeUndefined();
  });
});
