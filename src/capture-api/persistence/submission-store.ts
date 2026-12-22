import { DEFAULT_STORE_CONFIG, type CaptureStoreConfig } from './store.config';
import type { DbInstant, TransactionContext } from './transaction/transaction-context';
import { PgFenceRepository } from './repositories/pg-fence.repository';
import { PgPendingSubmissionRepository } from './repositories/pg-pending.repository';
import {
  PgObjectKeyClaimRepository,
  PgPendingImageRepository,
} from './repositories/pg-image-claim.repositories';
import type {
  ClaimState,
  FenceRepository,
  FenceState,
  FinalizeSnapshot,
  ManifestImage,
  ObjectKeyClaimRepository,
  PendingImageRepository,
  PendingImageState,
  PendingState,
  PendingSubmissionRepository,
  ScopePair,
  SubmissionKey,
  SubmissionMetadata,
  SubmissionState,
} from './repositories/ports';

/**
 * A state the lock order and the conditional statements say cannot happen (for example a conditional update that
 * loses while every lock is held). The transaction rolls back; the pipeline answers 500 internal_error.
 */
export class InconsistentStateError extends Error {
  constructor(message: string) {
    super(`inconsistent capture state: ${message}`);
    this.name = 'InconsistentStateError';
  }
}

/** The caller sent two photos with one clientImageId: the handler must refuse it (422) before it gets here. */
export class DuplicateManifestImageError extends Error {
  constructor() {
    super('duplicate clientImageId in a manifest');
    this.name = 'DuplicateManifestImageError';
  }
}

export interface ExistingSubmission {
  fence: FenceState;
  /** The pending row, if one still exists, with the expiry decided by the database clock after the locks. */
  pending: (PendingState & { timedOut: boolean }) | null;
}

export type CreateInitialResult =
  | { outcome: 'created'; generation: 1; submissionVersion: 1; manifestVersion: 1; expiresAt: Date }
  /** The fence exists: the handler decides the answer by the precedence list (idempotent replay is B2.3/B2.5). */
  | { outcome: 'exists'; existing: ExistingSubmission };

/** The business rules (rule 12) a caller may refuse a replace for, after the record and state rules held. */
export type ManifestRefusal = 'photo_count_out_of_range' | 'submission_quarantined';

/** What a replace shows to `refuse`: the locked rows and the database instant (nothing has been written yet). */
export interface ReplaceRefusalContext {
  ctx: TransactionContext;
  instant: DbInstant;
  state: SubmissionState;
  /** True when the requested manifest differs from the stored one. */
  manifestChanged: boolean;
  existing: readonly PendingImageState[];
}

export interface ReplaceInput {
  key: SubmissionKey;
  expectedGeneration: number;
  expectedSubmissionVersion: number;
  /** The pair of the request; it must equal the stored pair (otherwise capture_context_immutable). */
  pair: ScopePair;
  metadata: SubmissionMetadata;
  images: readonly ManifestImage[];
  /**
   * Optional (B2.5). Called only when the expiry, generation, submission version and pair rules all hold, so rule 12
   * never outranks rules 6 to 10. A returned code ends the operation before any write: `{ outcome: 'refused' }`.
   */
  refuse?: (info: ReplaceRefusalContext) => Promise<ManifestRefusal | null>;
}

export interface ReceiptImage {
  clientImageId: string;
  status: PendingImageState['status'];
}

export type ReplaceResult =
  | { outcome: 'replaced'; generation: number; submissionVersion: number; manifestVersion: number; state: SubmissionState; expiresAt: Date; manifestChanged: boolean; invalidatedClaims: number; images: ReceiptImage[] }
  | { outcome: 'refused'; code: ManifestRefusal }
  | { outcome: 'not_found' }
  | { outcome: 'finalized' }
  | { outcome: 'expired' }
  | { outcome: 'generation_stale'; currentGeneration: number }
  | { outcome: 'version_conflict'; currentSubmissionVersion: number }
  | { outcome: 'context_immutable' };

export interface RestartInput {
  key: SubmissionKey;
  expectedExpiredGeneration: number;
  pair: ScopePair;
  metadata: SubmissionMetadata;
  images: readonly ManifestImage[];
}

export type RestartResult =
  | { outcome: 'restarted'; case: 'A' | 'B'; generation: number; submissionVersion: 1; manifestVersion: 1; expiresAt: Date }
  | { outcome: 'not_found' }
  | { outcome: 'finalized' }
  | { outcome: 'generation_stale'; currentGeneration: number }
  | { outcome: 'not_expired' }
  | { outcome: 'context_immutable' };

export type SweepResult =
  | { outcome: 'swept'; generation: number; expiredAt: Date; invalidatedClaims: number }
  | { outcome: 'skipped_locked' }
  | { outcome: 'not_expired' }
  | { outcome: 'nothing' };

export type InvalidateClaimResult =
  | { outcome: 'invalidated' }
  | { outcome: 'already_deletion' }
  | { outcome: 'finalized' }
  | { outcome: 'unknown' };

export interface SubmissionRepositories {
  fences: FenceRepository;
  pendings: PendingSubmissionRepository;
  images: PendingImageRepository;
  claims: ObjectKeyClaimRepository;
}

export const createPgRepositories = (): SubmissionRepositories => ({
  fences: new PgFenceRepository(),
  pendings: new PgPendingSubmissionRepository(),
  images: new PgPendingImageRepository(),
  claims: new PgObjectKeyClaimRepository(),
});

const sameImage = (a: ManifestImage, b: ManifestImage) =>
  a.contentType === b.contentType && a.sizeBytes === b.sizeBytes && a.sha256 === b.sha256;

const samePair = (a: ScopePair, b: ScopePair) =>
  a.estateId.toLowerCase() === b.estateId.toLowerCase() && a.divisionId.toLowerCase() === b.divisionId.toLowerCase();

/**
 * The state-changing operations of Capture over the B1 schema. Each takes a TransactionContext (so a later slice
 * can add the idempotency completion in the same transaction), takes the locks in the single order, samples the
 * database clock once after the decisive locks and lets a conditional statement decide with its row count.
 * No handler touches SQL; no Identity or storage call is possible here.
 */
export class SubmissionStore {
  constructor(
    private readonly repos: SubmissionRepositories = createPgRepositories(),
    private readonly config: Pick<CaptureStoreConfig, 'pendingExpiryMs'> = DEFAULT_STORE_CONFIG,
  ) {}

  /** Initial create (no generation in the request). */
  async createInitial(
    ctx: TransactionContext,
    input: {
      key: SubmissionKey;
      pair: ScopePair;
      metadata: SubmissionMetadata;
      images: readonly ManifestImage[];
      /**
       * Optional (B2.5): runs only when this transaction created the fence row, before the pending row is written
       * (a business rule of rule 12, which never outranks the record rules of an existing submission). A throw
       * rolls the whole transaction back.
       */
      validate?: () => void;
    },
  ): Promise<CreateInitialResult> {
    const { fences, pendings, images } = this.repos;
    ctx.reserveIdempotencyStep();
    const inserted = await fences.insertInitial(ctx, input.key, input.pair);
    if (inserted) {
      assertNoDuplicates(input.images);
      input.validate?.();
      const instant = await ctx.instant();
      const expiresAt = await pendings.insert(ctx, input.key, 1, input.metadata, instant, this.config.pendingExpiryMs);
      await images.insertDeclared(ctx, input.key, 1, 1, input.images);
      return { outcome: 'created', generation: 1, submissionVersion: 1, manifestVersion: 1, expiresAt };
    }
    // The fence exists (possibly created by a transaction that just committed): lock it and report the state.
    const fence = await fences.lock(ctx, input.key);
    if (!fence) throw new InconsistentStateError('fence conflict without a fence row');
    const pending = fence.observationId ? null : await pendings.lock(ctx, input.key);
    const instant = await ctx.instant();
    const timedOut = pending ? await pendings.isExpired(ctx, input.key, instant) : false;
    return { outcome: 'exists', existing: { fence, pending: pending ? { ...pending, timedOut } : null } };
  }

  /** Replace (generation and expected submission version in the request). */
  async replace(ctx: TransactionContext, input: ReplaceInput): Promise<ReplaceResult> {
    const { fences, pendings, images, claims } = this.repos;
    assertNoDuplicates(input.images);
    ctx.reserveIdempotencyStep();
    const fence = await fences.lock(ctx, input.key);
    if (!fence) return { outcome: 'not_found' };
    if (fence.observationId || fence.lastState === 'finalized') return { outcome: 'finalized' };
    const pending = await pendings.lock(ctx, input.key);
    if (!pending) {
      if (fence.lastState === 'expired') return { outcome: 'expired' };
      throw new InconsistentStateError('live fence without a pending row');
    }
    const existing = await images.lockAll(ctx, input.key);
    const existingKeys = existing.map((i) => i.objectKey).filter((k): k is string => k !== null);
    const claimRows = existingKeys.length > 0 ? await claims.lockByKeys(ctx, existingKeys) : [];
    const instant = await ctx.instant(); // after every lock of the operation

    const plan = planManifest(existing, input.images);
    if (input.refuse) {
      const decidable =
        pending.state !== 'expired' &&
        !(await pendings.isExpired(ctx, input.key, instant)) &&
        fence.generation === input.expectedGeneration &&
        pending.submissionVersion === input.expectedSubmissionVersion &&
        samePair(fence.pair, input.pair);
      if (decidable) {
        const code = await input.refuse({ ctx, instant, state: pending.state, manifestChanged: plan.changed, existing });
        if (code) return { outcome: 'refused', code };
      }
    }
    const nextManifest = pending.manifestVersion + (plan.changed ? 1 : 0);
    const targetState: SubmissionState = pending.state === 'quarantined' && !plan.changed ? 'quarantined' : 'evidence_pending';
    const expiresAt = await pendings.conditionalReplace(
      ctx,
      input.key,
      {
        generation: input.expectedGeneration,
        submissionVersion: input.expectedSubmissionVersion,
        manifestVersion: pending.manifestVersion,
        state: pending.state,
      },
      input.pair,
      { metadata: input.metadata, manifestVersion: nextManifest, state: targetState, extendExpiry: targetState === 'evidence_pending' },
      instant,
      this.config.pendingExpiryMs,
    );
    if (expiresAt === null) {
      // Zero rows: decide why, in the order of the precedence list (all rows are locked, so this cannot change).
      if (pending.state === 'expired' || (await pendings.isExpired(ctx, input.key, instant))) return { outcome: 'expired' };
      if (fence.generation !== input.expectedGeneration) return { outcome: 'generation_stale', currentGeneration: fence.generation };
      if (pending.submissionVersion !== input.expectedSubmissionVersion) {
        return { outcome: 'version_conflict', currentSubmissionVersion: pending.submissionVersion };
      }
      if (!samePair(fence.pair, input.pair)) return { outcome: 'context_immutable' };
      throw new InconsistentStateError('replace lost while every lock was held');
    }

    const submissionVersion = pending.submissionVersion + 1;
    if ((await fences.advanceVersions(ctx, input.key, fence.generation, submissionVersion, nextManifest)) !== 1) {
      throw new InconsistentStateError('replace could not advance the fence versions');
    }
    // Rewrite the manifest: removed and changed photos go, their unfinalized evidence turns into deletion claims.
    const dropped = [...plan.removed, ...plan.changedImages];
    const invalidatedClaims = await this.invalidateDropped(ctx, input.key, dropped, claimRows);
    if (dropped.length > 0) {
      if ((await images.deleteByIds(ctx, input.key, dropped.map((i) => i.clientImageId))) !== dropped.length) {
        throw new InconsistentStateError('replace could not remove the dropped images');
      }
    }
    await images.insertDeclared(ctx, input.key, fence.generation, nextManifest, [...plan.added, ...plan.changedNew]);
    return {
      outcome: 'replaced',
      generation: fence.generation,
      submissionVersion,
      manifestVersion: nextManifest,
      state: targetState,
      expiresAt,
      manifestChanged: plan.changed,
      invalidatedClaims,
      images: receiptImages(existing, input.images),
    };
  }

  /** Restart, case A (an expired pending row exists) and case B (the tombstone is gone, the fence says expired). */
  async restart(ctx: TransactionContext, input: RestartInput): Promise<RestartResult> {
    const { fences, pendings, images, claims } = this.repos;
    assertNoDuplicates(input.images);
    ctx.reserveIdempotencyStep();
    const fence = await fences.lock(ctx, input.key);
    if (!fence) return { outcome: 'not_found' };
    if (fence.observationId || fence.lastState === 'finalized') return { outcome: 'finalized' };
    const pending = await pendings.lock(ctx, input.key);
    let existing: PendingImageState[] = [];
    let claimRows: ClaimState[] = [];
    if (pending) {
      existing = await images.lockAll(ctx, input.key);
      const keys = existing.map((i) => i.objectKey).filter((k): k is string => k !== null);
      claimRows = keys.length > 0 ? await claims.lockByKeys(ctx, keys) : [];
    }
    const instant = await ctx.instant();

    const bumped = await fences.restartBump(ctx, input.key, input.expectedExpiredGeneration, input.pair, instant);
    if (bumped !== 1) {
      if (fence.generation !== input.expectedExpiredGeneration) return { outcome: 'generation_stale', currentGeneration: fence.generation };
      const expired = pending ? await pendings.isExpired(ctx, input.key, instant) : fence.lastState === 'expired';
      if (!expired) return { outcome: 'not_expired' };
      if (!samePair(fence.pair, input.pair)) return { outcome: 'context_immutable' };
      throw new InconsistentStateError('restart lost while every lock was held');
    }

    if (pending) {
      await this.invalidateDropped(ctx, input.key, existing, claimRows);
      if ((await pendings.deleteGeneration(ctx, input.key, pending.generation)) !== 1) {
        throw new InconsistentStateError('restart could not delete the expired pending row');
      }
    }
    const generation = input.expectedExpiredGeneration + 1;
    const expiresAt = await pendings.insert(ctx, input.key, generation, input.metadata, instant, this.config.pendingExpiryMs);
    await images.insertDeclared(ctx, input.key, generation, 1, input.images);
    return { outcome: 'restarted', case: pending ? 'A' : 'B', generation, submissionVersion: 1, manifestVersion: 1, expiresAt };
  }

  /**
   * Expire sweep for ONE submission (unwired: no worker, no schedule). The fence is marked expired, with expired_at
   * equal to the pending row's expires_at, BEFORE the pending row is deleted; claims turn into deletion claims.
   */
  async sweepOne(ctx: TransactionContext, key: SubmissionKey): Promise<SweepResult> {
    const { fences, pendings, images, claims } = this.repos;
    ctx.reserveIdempotencyStep();
    const fence = await fences.lockForSweep(ctx, key);
    if (fence === 'locked') return { outcome: 'skipped_locked' };
    if (!fence) return { outcome: 'nothing' };
    const pending = await pendings.lock(ctx, key);
    if (!pending) return { outcome: 'nothing' };
    const existing = await images.lockAll(ctx, key);
    const keys = existing.map((i) => i.objectKey).filter((k): k is string => k !== null);
    const claimRows = keys.length > 0 ? await claims.lockByKeys(ctx, keys) : [];
    const instant = await ctx.instant();

    // 1. the fence first
    const marked = await fences.markExpired(ctx, key, fence.generation, instant);
    if (marked !== 1) return { outcome: (await pendings.isExpired(ctx, key, instant)) ? 'nothing' : 'not_expired' };
    // 2. the evidence claims, 3. only then the pending row
    const invalidatedClaims = await this.invalidateDropped(ctx, key, existing, claimRows);
    if ((await pendings.deleteGeneration(ctx, key, pending.generation)) !== 1) {
      throw new InconsistentStateError('sweep could not delete the pending row');
    }
    return { outcome: 'swept', generation: fence.generation, expiredAt: pending.expiresAt, invalidatedClaims };
  }

  /** Evidence to deletion only while not finalized. Lock order: fence, pending, the image, then the claim. */
  async invalidateEvidenceClaim(
    ctx: TransactionContext,
    input: { key: SubmissionKey; objectKey: string },
  ): Promise<InvalidateClaimResult> {
    const { fences, pendings, images, claims } = this.repos;
    ctx.reserveIdempotencyStep();
    const fence = await fences.lock(ctx, input.key);
    if (!fence) return { outcome: 'unknown' };
    if (await pendings.lock(ctx, input.key)) await images.lockAll(ctx, input.key);
    const [claim] = await claims.lockByKeys(ctx, [input.objectKey]);
    if (!claim) return { outcome: 'unknown' };
    const changed = await claims.invalidateEvidence(ctx, input.key, [input.objectKey]);
    if (changed === 1) return { outcome: 'invalidated' };
    if (claim.finalized) return { outcome: 'finalized' };
    return claim.kind === 'deletion' ? { outcome: 'already_deletion' } : { outcome: 'unknown' }; // not this owner's key
  }

  /**
   * Lock steps 1 to 4 of a finalize-shaped transaction: the SQL shape B2.8 builds on (the finalize repository
   * itself is B2.8). Returns what was locked. Locks only; writes nothing.
   */
  async lockForFinalize(ctx: TransactionContext, key: SubmissionKey): Promise<FinalizeSnapshot | null> {
    const { fences, pendings, images, claims } = this.repos;
    ctx.reserveIdempotencyStep();
    const fence = await fences.lock(ctx, key);
    if (!fence) return null;
    const pending = await pendings.lock(ctx, key);
    const imageRows = pending ? await images.lockAll(ctx, key) : [];
    const keys = imageRows.map((i) => i.objectKey).filter((k): k is string => k !== null);
    const claimRows = keys.length > 0 ? await claims.lockByKeys(ctx, keys) : [];
    return { fence, pending, images: imageRows, claims: claimRows };
  }

  /** Turns the unfinalized evidence claims of `images` into deletion claims (the claims are already locked). */
  private async invalidateDropped(
    ctx: TransactionContext,
    key: SubmissionKey,
    dropped: readonly { objectKey: string | null }[],
    locked: readonly ClaimState[],
  ): Promise<number> {
    const keys = dropped.map((i) => i.objectKey).filter((k): k is string => k !== null);
    if (keys.length === 0) return 0;
    const byKey = new Map(locked.map((c) => [c.objectKey, c]));
    const convertible = keys.filter((k) => {
      const claim = byKey.get(k);
      if (claim?.finalized) throw new InconsistentStateError('an unfinalized submission references a finalized claim');
      return claim?.kind === 'evidence';
    });
    if (convertible.length === 0) return 0;
    const changed = await this.repos.claims.invalidateEvidence(ctx, key, convertible);
    if (changed !== convertible.length) throw new InconsistentStateError('claim invalidation changed an unexpected number of rows');
    return changed;
  }
}

/** The photos of the receipt after a replace, in the order of the request: kept photos keep their status. */
function receiptImages(existing: readonly PendingImageState[], requested: readonly ManifestImage[]): ReceiptImage[] {
  const have = new Map(existing.map((i) => [i.clientImageId, i]));
  return requested.map((image) => {
    const prev = have.get(image.clientImageId);
    return { clientImageId: image.clientImageId, status: prev && sameImage(prev, image) ? prev.status : 'declared' };
  });
}

function assertNoDuplicates(images: readonly ManifestImage[]): void {
  if (new Set(images.map((i) => i.clientImageId)).size !== images.length) throw new DuplicateManifestImageError();
}

/** Compares the stored (locked) photos with the requested manifest. */
function planManifest(existing: readonly PendingImageState[], requested: readonly ManifestImage[]) {
  const have = new Map(existing.map((i) => [i.clientImageId, i]));
  const want = new Map(requested.map((i) => [i.clientImageId, i]));
  const removed = existing.filter((i) => !want.has(i.clientImageId));
  const changedImages = existing.filter((i) => {
    const next = want.get(i.clientImageId);
    return next !== undefined && !sameImage(i, next);
  });
  const changedNew = requested.filter((i) => {
    const prev = have.get(i.clientImageId);
    return prev !== undefined && !sameImage(prev, i);
  });
  const added = requested.filter((i) => !have.has(i.clientImageId));
  return { removed, changedImages, changedNew, added, changed: removed.length + changedImages.length + added.length > 0 };
}

