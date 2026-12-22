import type { DbInstant, TransactionContext } from '../transaction/transaction-context';

/** The key of one submission: the fence key and the pending row key. */
export interface SubmissionKey {
  userId: string;
  resourceType: string;
  clientId: string;
}

export interface ScopePair {
  estateId: string;
  divisionId: string;
}

export type SubmissionState = 'evidence_pending' | 'quarantined' | 'expired' | 'finalized';

export interface FenceState {
  generation: number;
  lastState: SubmissionState;
  pair: ScopePair;
  lastSubmissionVersion: number;
  lastManifestVersion: number;
  observationId: string | null;
  /** The pending row's expiry time at the moment it expired; null unless expired. */
  expiredAt: Date | null;
}

export interface PendingState {
  generation: number;
  state: SubmissionState;
  submissionVersion: number;
  manifestVersion: number;
  expiresAt: Date;
}

/** The typed metadata columns of the P0 DTOs (one definition for create, replace and restart). */
export interface SubmissionMetadata {
  /** ISO 8601 with offset. */
  capturedAt: string;
  capturedAtUtcOffsetMinutes: number;
  latitude: number;
  longitude: number;
  locationAccuracyMeters: number;
  locationSource: 'device';
  catalogVersion: string;
  suspectedDiseaseId: string;
  severity: string;
  symptomIds: string[];
  details: Record<string, unknown> | null;
  notes: string | null;
}

export interface ManifestImage {
  clientImageId: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

export interface PendingImageState extends ManifestImage {
  generation: number;
  manifestVersion: number;
  status: 'declared' | 'validated' | 'rejected' | 'deleted';
  objectKey: string | null;
}

export interface ClaimState {
  objectKey: string;
  kind: 'evidence' | 'deletion';
  finalized: boolean;
}

/** Fence repository. Every method runs inside a transaction context and declares its lock step. */
export interface FenceRepository {
  /** INSERT ... ON CONFLICT DO NOTHING RETURNING: true when this transaction created the fence row (lock 1). */
  insertInitial(ctx: TransactionContext, key: SubmissionKey, pair: ScopePair): Promise<boolean>;
  lock(ctx: TransactionContext, key: SubmissionKey): Promise<FenceState | null>;
  /** FOR UPDATE SKIP LOCKED over the states a sweep may expire. 'locked': somebody holds it. */
  lockForSweep(ctx: TransactionContext, key: SubmissionKey): Promise<FenceState | 'locked' | null>;
  /** Conditional: rows changed (0 or 1). Versions only move up (GREATEST). */
  advanceVersions(
    ctx: TransactionContext,
    key: SubmissionKey,
    generation: number,
    submissionVersion: number,
    manifestVersion: number,
  ): Promise<number>;
  /**
   * Conditional restart bump: generation + 1, only where the expected generation holds, nothing is finalized, the
   * pair equals the stored pair and an expired situation exists (case A: an expired pending row; case B: no
   * pending row and last_state expired). Returns rows changed.
   */
  restartBump(
    ctx: TransactionContext,
    key: SubmissionKey,
    expectedGeneration: number,
    pair: ScopePair,
    instant: DbInstant,
  ): Promise<number>;
  /** Conditional: last_state expired with expired_at = the pending row's expires_at, in one statement. */
  markExpired(ctx: TransactionContext, key: SubmissionKey, generation: number, instant: DbInstant): Promise<number>;
}

export interface PendingSubmissionRepository {
  lock(ctx: TransactionContext, key: SubmissionKey): Promise<PendingState | null>;
  /** The pending row's expiry decided by the database clock: expires_at <= instant (or state expired). */
  isExpired(ctx: TransactionContext, key: SubmissionKey, instant: DbInstant): Promise<boolean>;
  insert(
    ctx: TransactionContext,
    key: SubmissionKey,
    generation: number,
    metadata: SubmissionMetadata,
    instant: DbInstant,
    expiryMs: number,
  ): Promise<Date>;
  /** Conditional replace: the expected state is in WHERE. Returns the new expiry, or null when no row matched. */
  conditionalReplace(
    ctx: TransactionContext,
    key: SubmissionKey,
    expected: { generation: number; submissionVersion: number; manifestVersion: number; state: SubmissionState },
    pair: ScopePair,
    next: { metadata: SubmissionMetadata; manifestVersion: number; state: SubmissionState; extendExpiry: boolean },
    instant: DbInstant,
    expiryMs: number,
  ): Promise<Date | null>;
  /** Conditional delete of the pending row of one generation (images cascade). Rows deleted. */
  deleteGeneration(ctx: TransactionContext, key: SubmissionKey, generation: number): Promise<number>;
}

export interface PendingImageRepository {
  /** All images of the submission, locked in client_image_id order. */
  lockAll(ctx: TransactionContext, key: SubmissionKey): Promise<PendingImageState[]>;
  insertDeclared(
    ctx: TransactionContext,
    key: SubmissionKey,
    generation: number,
    manifestVersion: number,
    images: readonly ManifestImage[],
  ): Promise<void>;
  deleteByIds(ctx: TransactionContext, key: SubmissionKey, clientImageIds: readonly string[]): Promise<number>;
}

export interface ObjectKeyClaimRepository {
  /** The claims of the keys, locked in object_key order. */
  lockByKeys(ctx: TransactionContext, objectKeys: readonly string[]): Promise<ClaimState[]>;
  /** Conditional: evidence to deletion only where not finalized. Rows changed. */
  invalidateEvidence(ctx: TransactionContext, key: SubmissionKey, objectKeys: readonly string[]): Promise<number>;
}

/** What the finalize repository (B2.8) will take and give. Definition only in B2.2. */
export interface FinalizeSnapshot {
  fence: FenceState;
  pending: PendingState | null;
  images: PendingImageState[];
  claims: ClaimState[];
}

export interface ObservationFinalizeRepository {
  finalize(
    ctx: TransactionContext,
    key: SubmissionKey,
    snapshot: FinalizeSnapshot,
    instant: DbInstant,
  ): Promise<{ observationId: string }>;
}
