import { CaptureHttpError } from '../../common/errors/error-body';
import type { CurrentSubmission } from '../persistence/pg-submission-state-reader';
import { buildReceipt, replayRefusal } from './pending-submission.receipt';

const current = (over: Partial<CurrentSubmission> = {}): CurrentSubmission => ({
  state: 'evidence_pending',
  generation: 1,
  submissionVersion: 1,
  manifestVersion: 1,
  ...over,
});
const resulting = { generation: 1, submissionVersion: 1, manifestVersion: 1 };
const outcome = (error: CaptureHttpError | undefined) => (error ? { code: error.code, details: error.details } : undefined);

describe('buildReceipt', () => {
  it('has every field of PendingSubmissionResponse; nullable fields are present as null', () => {
    const receipt = buildReceipt({
      clientId: 'c',
      state: 'evidence_pending',
      generation: 1,
      submissionVersion: 2,
      manifestVersion: 3,
      pair: { estateId: 'e', divisionId: 'd' },
      images: [{ clientImageId: 'i', status: 'declared' }],
      expiresAt: new Date('2026-12-27T11:11:06.123Z'),
    });
    expect(receipt).toEqual({
      clientId: 'c', state: 'evidence_pending', generation: 1, submissionVersion: 2, manifestVersion: 3,
      estateId: 'e', divisionId: 'd', images: [{ clientImageId: 'i', status: 'declared', imageId: null }],
      expiresAt: '2026-12-27T11:11:06.123Z', restartAllowed: false, observationId: null, revisionId: null,
    });
  });
  it('restartAllowed is true only for an expired state', () => {
    const base = { clientId: 'c', generation: 1, submissionVersion: 1, manifestVersion: 1, pair: { estateId: 'e', divisionId: 'd' }, images: [], expiresAt: new Date() };
    expect(buildReceipt({ ...base, state: 'expired' }).restartAllowed).toBe(true);
    expect(buildReceipt({ ...base, state: 'quarantined' }).restartAllowed).toBe(false);
  });
});

describe('replayRefusal: the stored-answer rule (tests 19 and 34)', () => {
  it('a current answer is replayed (undefined)', () => {
    expect(replayRefusal('c', 'create', resulting, current())).toBeUndefined();
    expect(replayRefusal('c', 'replace', { generation: 1, submissionVersion: 3, manifestVersion: 2 }, current({ submissionVersion: 3, manifestVersion: 2 }))).toBeUndefined();
  });
  it('a quarantined submission whose counters match still replays (the answer was true when stored)', () => {
    expect(replayRefusal('c', 'create', resulting, current({ state: 'quarantined' }))).toBeUndefined();
  });
  it('finalized: 409 submission_already_finalized (rule 6), whatever the counters', () => {
    expect(outcome(replayRefusal('c', 'create', resulting, current({ state: 'finalized' })))).toEqual({ code: 'submission_already_finalized', details: { clientId: 'c' } });
    expect(outcome(replayRefusal('c', 'replace', resulting, current({ state: 'finalized', generation: 9 })))?.code).toBe('submission_already_finalized');
  });
  it('expired, the same generation: 410 submission_expired with restartAllowed, for create and replace (rule 7)', () => {
    for (const op of ['create', 'replace'] as const) {
      expect(outcome(replayRefusal('c', op, resulting, current({ state: 'expired' })))).toEqual({ code: 'submission_expired', details: { restartAllowed: true } });
    }
  });
  it('a create key of an earlier generation, now expired: 409 submission_generation_stale with state expired and restartAllowed (rule 7)', () => {
    expect(outcome(replayRefusal('c', 'create', resulting, current({ state: 'expired', generation: 2 })))).toEqual({
      code: 'submission_generation_stale',
      details: { clientId: 'c', currentGeneration: 2, state: 'expired', restartAllowed: true },
    });
  });
  it('another generation: 409 submission_generation_stale with clientId and currentGeneration (rule 8)', () => {
    expect(outcome(replayRefusal('c', 'create', resulting, current({ generation: 2 })))).toEqual({ code: 'submission_generation_stale', details: { clientId: 'c', currentGeneration: 2 } });
  });
  it('another manifest version: 409 manifest_changed (rule 9), ahead of the submission version (rule 10)', () => {
    expect(outcome(replayRefusal('c', 'create', resulting, current({ manifestVersion: 2, submissionVersion: 2 })))).toEqual({ code: 'manifest_changed', details: undefined });
  });
  it('another submission version: 409 submission_version_conflict with only the current version (rule 10)', () => {
    expect(outcome(replayRefusal('c', 'replace', resulting, current({ submissionVersion: 4 })))).toEqual({ code: 'submission_version_conflict', details: { currentSubmissionVersion: 4 } });
  });
  it('generation outranks versions (rule 8 before 9 and 10)', () => {
    expect(replayRefusal('c', 'create', resulting, current({ generation: 2, manifestVersion: 5, submissionVersion: 5 }))?.code).toBe('submission_generation_stale');
  });
  it('a counter the answer did not depend on (null) is ignored', () => {
    expect(replayRefusal('c', 'create', { generation: 1, submissionVersion: null, manifestVersion: null }, current({ submissionVersion: 7, manifestVersion: 7 }))).toBeUndefined();
  });
  it('no fence row (cannot happen): fails closed with 404 not_found', () => {
    expect(replayRefusal('c', 'create', resulting, null)?.code).toBe('not_found');
  });
  it('never carries the stored body or an estate or division', () => {
    const error = replayRefusal('c', 'create', resulting, current({ state: 'expired', generation: 2 }));
    expect(JSON.stringify(error?.details)).not.toMatch(/estateId|divisionId|images/);
  });
});
