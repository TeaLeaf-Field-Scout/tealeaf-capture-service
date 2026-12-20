/**
 * DESIGN MODEL FOR ISOLATED TESTS ONLY. Nothing is persisted, registered or approved.
 * It models a conditional contract design, not an implementation.
 */

export type InMemorySubmissionState =
  'evidence_pending' | 'quarantined' | 'expired' | 'finalized';

export type InMemoryImageStatus =
  'declared' | 'validated' | 'rejected' | 'deleted';

export interface CapturePair {
  readonly estateId: string;
  readonly divisionId: string;
}

export interface DeclaredImage {
  readonly clientImageId: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface InMemoryImageRow extends DeclaredImage {
  readonly status: InMemoryImageStatus;
  /** Set while an object is referenced; its claim lives in the object-claim store. */
  readonly objectKey?: string;
  /** Null until finalize. */
  readonly imageId: string | null;
}

/**
 * The permanent generation fence, one per (user, resource type, clientId). It is never
 * deleted or reset, and its generation is never lowered.
 */
export interface InMemoryFence extends CapturePair {
  readonly state: InMemorySubmissionState;
  readonly generation: number;
  readonly submissionVersion: number;
  readonly manifestVersion: number;
  /** Epoch ms. */
  readonly expiresAt: number;
  readonly observationId: string | null;
}

/** The pending row. Once expired it is the tombstone, which may later be deleted. */
export interface InMemoryPendingSubmission extends InMemoryFence {
  readonly images: readonly InMemoryImageRow[];
}

/** What is kept of a quarantined photo (no file). Outlives the submission generation. */
export interface InMemoryQuarantineRecord {
  readonly clientImageId: string;
  readonly sha256: string;
  /** Epoch ms. */
  readonly quarantinedAt: number;
}

export interface InMemoryModel {
  readonly fence?: InMemoryFence;
  readonly pending?: InMemoryPendingSubmission;
  /** Only records still inside their retention. */
  readonly quarantined?: readonly InMemoryQuarantineRecord[];
}

/**
 * A live record past its expiry counts as expired even before the sweep has stored that.
 * Written so that an invalid clock (NaN) counts as expired.
 */
export function isLapsed(record: InMemoryFence, now: number): boolean {
  return (
    (record.state === 'evidence_pending' || record.state === 'quarantined') &&
    !(now < record.expiresAt)
  );
}
