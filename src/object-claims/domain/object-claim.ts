/**
 * One claim per object key. PROPOSED model of what the database will enforce later.
 * Each function is pure: it takes the current claim and returns a result, plus the next
 * claim only when something changes.
 *
 *   (none) --claimForEvidence--> evidence --invalidate--> deletion   (never back)
 *                                evidence --finalize----> finalized evidence (immutable)
 */

export interface ClaimOwner {
  readonly submissionId: string;
  readonly imageId: string;
}

export interface ObjectClaim extends ClaimOwner {
  readonly key: string;
  readonly kind: 'evidence' | 'deletion';
  /** Only meaningful for evidence; always false on a deletion claim. */
  readonly finalized: boolean;
  /** How often a deleted (or confirmed missing) object showed up again. */
  readonly reappeared: number;
  /** True once the store confirmed the object gone, until it is seen again. */
  readonly confirmedAbsent: boolean;
}

export interface Transition<Result> {
  readonly result: Result;
  readonly next?: ObjectClaim;
}

export type ClaimResult = 'claimed' | 'already_claimed' | 'deletion_claimed';
export type InvalidateResult =
  'invalidated' | 'already_deletion' | 'refused_finalized' | 'no_claim';
export type FinalizeResult =
  'finalized' | 'already_finalized' | 'deletion_claimed' | 'no_claim';
export type AttachResult = 'attached' | 'deletion_claimed' | 'no_claim';

export function claimForEvidence(
  current: ObjectClaim | undefined,
  key: string,
  owner: ClaimOwner,
): Transition<ClaimResult> {
  if (current) {
    return {
      result:
        current.kind === 'deletion' ? 'deletion_claimed' : 'already_claimed',
    };
  }
  return {
    result: 'claimed',
    next: {
      key,
      kind: 'evidence',
      finalized: false,
      reappeared: 0,
      confirmedAbsent: false,
      submissionId: owner.submissionId,
      imageId: owner.imageId,
    },
  };
}

export function invalidateEvidence(
  current: ObjectClaim | undefined,
): Transition<InvalidateResult> {
  if (!current) return { result: 'no_claim' };
  if (current.kind === 'deletion') return { result: 'already_deletion' };
  if (current.finalized) return { result: 'refused_finalized' };
  return { result: 'invalidated', next: { ...current, kind: 'deletion' } };
}

export function finalizeEvidence(
  current: ObjectClaim | undefined,
): Transition<FinalizeResult> {
  if (!current) return { result: 'no_claim' };
  if (current.kind === 'deletion') return { result: 'deletion_claimed' };
  if (current.finalized) return { result: 'already_finalized' };
  return { result: 'finalized', next: { ...current, finalized: true } };
}

export function attachEvidence(
  current: ObjectClaim | undefined,
): Transition<AttachResult> {
  if (!current) return { result: 'no_claim' };
  return {
    result: current.kind === 'deletion' ? 'deletion_claimed' : 'attached',
  };
}
