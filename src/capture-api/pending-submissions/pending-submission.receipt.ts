import { CaptureHttpError } from '../../common/errors/error-body';
import type { CurrentSubmission } from '../persistence/pg-submission-state-reader';
import type { ScopePair, SubmissionState } from '../persistence/repositories/ports';
import type { ReceiptImage } from '../persistence/submission-store';

/** `PendingSubmissionResponse` (DTOs draft 6). A nullable field is always present, never omitted. */
export interface PendingSubmissionReceipt {
  clientId: string;
  state: SubmissionState;
  generation: number;
  submissionVersion: number;
  manifestVersion: number;
  estateId: string;
  divisionId: string;
  images: Array<{ clientImageId: string; status: ReceiptImage['status']; imageId: null }>;
  /** UTC ISO 8601 with a Z suffix. */
  expiresAt: string;
  restartAllowed: boolean;
  observationId: null;
  revisionId: null;
}

export function buildReceipt(input: {
  clientId: string;
  state: SubmissionState;
  generation: number;
  submissionVersion: number;
  manifestVersion: number;
  pair: ScopePair;
  images: readonly ReceiptImage[];
  expiresAt: Date;
}): PendingSubmissionReceipt {
  return {
    clientId: input.clientId,
    state: input.state,
    generation: input.generation,
    submissionVersion: input.submissionVersion,
    manifestVersion: input.manifestVersion,
    estateId: input.pair.estateId,
    divisionId: input.pair.divisionId,
    images: input.images.map((image) => ({ clientImageId: image.clientImageId, status: image.status, imageId: null })),
    expiresAt: input.expiresAt.toISOString(),
    restartAllowed: input.state === 'expired',
    observationId: null,
    revisionId: null,
  };
}

/**
 * The stored-answer rule for a replay candidate of route 1 (state design, "Stored-answer rule" and the precedence
 * rules 6 to 10): the stored success is returned only while the submission still has the generation, submission
 * version and manifest version that answer was produced for. Otherwise the matching 409 or 410 answers and the
 * stored body is never sent, so an obsolete answer can never hand out stale upload targets.
 *
 * Returns undefined when the stored answer is still current. Authorization was already checked by the pipeline
 * (step 5 runs before step 7), with the stored pair.
 */
export function replayRefusal(
  clientId: string,
  operation: 'create' | 'replace',
  resulting: { generation: number | null; submissionVersion: number | null; manifestVersion: number | null },
  current: CurrentSubmission | null,
): CaptureHttpError | undefined {
  if (!current) return new CaptureHttpError('not_found'); // cannot happen (the fence is permanent); fail closed
  // Rule 6: finalized.
  if (current.state === 'finalized') return new CaptureHttpError('submission_already_finalized', { clientId });
  // Rule 7: expired. The stored create of an earlier generation is stale; the stored answer of this generation is gone.
  if (current.state === 'expired') {
    if (operation === 'create' && resulting.generation !== current.generation) {
      return new CaptureHttpError('submission_generation_stale', {
        clientId,
        currentGeneration: current.generation,
        state: 'expired',
        restartAllowed: true,
      });
    }
    return new CaptureHttpError('submission_expired', { restartAllowed: true });
  }
  // Rule 8: generation, rule 9: manifest version, rule 10: submission version. A null counter did not matter.
  if (resulting.generation !== null && resulting.generation !== current.generation) {
    return new CaptureHttpError('submission_generation_stale', { clientId, currentGeneration: current.generation });
  }
  if (resulting.manifestVersion !== null && resulting.manifestVersion !== current.manifestVersion) {
    return new CaptureHttpError('manifest_changed');
  }
  if (resulting.submissionVersion !== null && resulting.submissionVersion !== current.submissionVersion) {
    return new CaptureHttpError('submission_version_conflict', { currentSubmissionVersion: current.submissionVersion });
  }
  return undefined;
}
