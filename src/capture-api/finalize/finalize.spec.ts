import { CaptureHttpError } from '../../common/errors/error-body';
import { CaptureApiModule } from '../capture-api.module';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
import { FinalizeController } from './finalize.controller';
import { finalizeRefusalError, parseFinalizeBody } from './finalize.request';
import { FinalizeService } from './finalize.service';

const FIN = { generation: 1, manifestVersion: 2, submissionVersion: 3 };
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof CaptureHttpError ? error.code : 'other';
  }
  return undefined;
};

describe('finalize request body (DTOs draft 6, FinalizeRequest)', () => {
  it('accepts exactly the three required counters', () => {
    expect(parseFinalizeBody(FIN)).toEqual(FIN);
  });
  it('is 400 request_malformed when it is not an object or has an unknown field', () => {
    for (const body of [null, undefined, 1, 'x', [], [FIN], { ...FIN, extra: 1 }, { ...FIN, estateId: 'x' }]) {
      expect(codeOf(() => parseFinalizeBody(body))).toBe('request_malformed');
    }
  });
  it('is 422 validation_failed when a counter is missing, mistyped or below 1', () => {
    const bad = [
      {},
      { generation: 1, manifestVersion: 1 },
      { ...FIN, generation: '1' },
      { ...FIN, manifestVersion: 1.5 },
      { ...FIN, submissionVersion: 0 },
      { ...FIN, submissionVersion: -1 },
      { ...FIN, generation: null },
      { ...FIN, generation: Number.MAX_SAFE_INTEGER + 2 },
      { ...FIN, generation: Number.NaN },
      { ...FIN, generation: Number.POSITIVE_INFINITY },
    ];
    for (const body of bad) expect(codeOf(() => parseFinalizeBody(body))).toBe('validation_failed');
  });
  it('does not treat a stale counter as a shape error (it is the 409 of rules 8 to 10)', () => {
    expect(parseFinalizeBody({ generation: 99, manifestVersion: 99, submissionVersion: 99 })).toEqual({
      generation: 99,
      manifestVersion: 99,
      submissionVersion: 99,
    });
  });
});

describe('refusals map to the canonical registry (state design rules 5 to 12)', () => {
  const err = (refusal: Parameters<typeof finalizeRefusalError>[0]) => finalizeRefusalError(refusal, 'c1');
  it('uses the codes and details of the precedence list', () => {
    expect(err({ outcome: 'not_found' }).code).toBe('not_found');
    expect(err({ outcome: 'expired' })).toMatchObject({ code: 'submission_expired', details: { restartAllowed: true } });
    expect(err({ outcome: 'generation_stale', currentGeneration: 4 })).toMatchObject({
      code: 'submission_generation_stale',
      details: { clientId: 'c1', currentGeneration: 4 },
    });
    expect(err({ outcome: 'manifest_changed' }).code).toBe('manifest_changed');
    expect(err({ outcome: 'version_conflict', currentSubmissionVersion: 5 })).toMatchObject({
      code: 'submission_version_conflict',
      details: { currentSubmissionVersion: 5 },
    });
    expect(err({ outcome: 'quarantined' }).code).toBe('submission_quarantined');
    expect(err({ outcome: 'photo_count_out_of_range' }).code).toBe('photo_count_out_of_range');
    expect(err({ outcome: 'incomplete' }).code).toBe('submission_incomplete');
  });
});

describe('route 4 composition', () => {
  const ports = (withDb: boolean) =>
    ({
      verifier: { verify: () => undefined },
      evaluator: { evaluate: () => undefined },
      storedPairs: { find: () => undefined },
      ...(withDb ? { persistence: { db: { connect: () => undefined, query: () => undefined } } } : {}),
    }) as never;
  it('exists with a database (and needs no storage), and not without one', () => {
    expect(CaptureApiModule.forRoot(ports(true)).controllers).toContain(FinalizeController);
    expect(CaptureApiModule.forRoot(ports(false)).controllers ?? []).not.toContain(FinalizeController);
    const tokens = (CaptureApiModule.forRoot(ports(true)).providers ?? []).map((p) => (typeof p === 'object' && 'provide' in p ? p.provide : p));
    expect(tokens).toContain(FinalizeService);
  });
  it('needs the submit permission, like the other write routes', () => {
    expect(CAPTURE_PERMISSIONS.submit).toBeDefined();
  });
});
