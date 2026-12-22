import { CaptureHttpError } from '../../common/errors/error-body';
import type { FinalizeRequest, FinalizeRefusal } from '../persistence/finalize-store';

/**
 * Body shape of POST /pending-submissions/{clientId}/finalize (DTOs draft 6, "Finalize"): `generation`,
 * `manifestVersion` and `submissionVersion`, all integers, all required. Classification follows route 1: 400
 * `request_malformed` for what is not the contract at all (not an object, an unknown field); 422 `validation_failed`
 * for a field that is missing, has the wrong type or is below 1. The counters of a stale request are NOT a shape
 * error: they are the 409 of rules 8 to 10 and are decided on the locked rows.
 */
const FIELDS = ['generation', 'manifestVersion', 'submissionVersion'] as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseFinalizeBody(raw: unknown): FinalizeRequest {
  if (!isPlainObject(raw)) throw new CaptureHttpError('request_malformed');
  for (const key of Object.keys(raw)) {
    if (!(FIELDS as readonly string[]).includes(key)) throw new CaptureHttpError('request_malformed');
  }
  const out: Partial<FinalizeRequest> = {};
  for (const field of FIELDS) {
    const value = raw[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new CaptureHttpError('validation_failed');
    out[field] = value;
  }
  return out as FinalizeRequest;
}

/** The registry answer of a transaction that finalized nothing (state design, rules 5 to 12). */
export function finalizeRefusalError(refusal: FinalizeRefusal, clientId: string): CaptureHttpError {
  switch (refusal.outcome) {
    case 'not_found':
      return new CaptureHttpError('not_found');
    case 'expired':
      return new CaptureHttpError('submission_expired', { restartAllowed: true });
    case 'generation_stale':
      return new CaptureHttpError('submission_generation_stale', { clientId, currentGeneration: refusal.currentGeneration });
    case 'manifest_changed':
      return new CaptureHttpError('manifest_changed');
    case 'version_conflict':
      return new CaptureHttpError('submission_version_conflict', { currentSubmissionVersion: refusal.currentSubmissionVersion });
    case 'quarantined':
      return new CaptureHttpError('submission_quarantined');
    case 'photo_count_out_of_range':
      return new CaptureHttpError('photo_count_out_of_range');
    case 'incomplete':
      return new CaptureHttpError('submission_incomplete');
  }
}
