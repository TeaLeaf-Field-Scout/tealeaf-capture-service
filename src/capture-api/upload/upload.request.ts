import { CaptureHttpError } from '../../common/errors/error-body';
import type { CurrentSubmission } from '../persistence/pg-submission-state-reader';
import type { PendingImageState } from '../persistence/repositories/ports';
import type { UploadRefusal } from '../persistence/upload-store';

/** Content-Length as the contract needs it: one canonical non-negative integer. Anything else is 400. */
export function parseContentLength(value: string | string[] | undefined): number {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) throw new CaptureHttpError('request_malformed');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new CaptureHttpError('request_malformed');
  return parsed;
}

/** The media type of the request, exactly as sent (no parameters are accepted), compared in lower case. */
export function mediaTypeOf(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value.trim().toLowerCase() : undefined;
}

/**
 * The precedence list for an upload (state design, rules 6 to 12) applied to a plain unlocked read: the fail-fast
 * check before any byte is read. The transaction decides again on the locked rows; this only spares the bytes.
 * Returns the refusal, or undefined when the upload may go on.
 */
export function failFastRefusal(
  current: CurrentSubmission | null,
  image: PendingImageState | null,
  request: { generation: number; manifestVersion: number },
): UploadRefusal | undefined {
  if (!current) return { outcome: 'not_found' };
  if (current.state === 'finalized') return { outcome: 'finalized' };
  if (current.state === 'expired') return { outcome: 'expired' };
  if (current.generation !== request.generation) return { outcome: 'generation_stale', currentGeneration: current.generation };
  if (current.manifestVersion !== request.manifestVersion) return { outcome: 'manifest_changed' };
  if (!image) return { outcome: 'image_missing' };
  if (current.state === 'quarantined' || (image.status !== 'declared' && image.status !== 'validated')) {
    return { outcome: 'already_quarantined' };
  }
  return undefined;
}

/** The documented answer of each refusal. Scope details (estate, division) are never disclosed. */
export function refusalError(refusal: UploadRefusal, clientId: string, clientImageId: string): CaptureHttpError {
  switch (refusal.outcome) {
    case 'not_found':
    case 'image_missing':
      return new CaptureHttpError('not_found');
    case 'finalized':
      return new CaptureHttpError('submission_already_finalized', { clientId });
    case 'expired':
      return new CaptureHttpError('submission_expired', { restartAllowed: true });
    case 'generation_stale':
      return new CaptureHttpError('submission_generation_stale', { clientId, currentGeneration: refusal.currentGeneration });
    case 'manifest_changed':
      return new CaptureHttpError('manifest_changed');
    case 'already_quarantined':
      return new CaptureHttpError('submission_quarantined');
    case 'declaration_changed':
      return new CaptureHttpError('image_hash_mismatch', { clientImageId });
  }
}
