import type { CaptureDb } from './db.port';
import { DEFAULT_STORE_CONFIG, type CaptureStoreConfig } from './store.config';
import { createPgRepositories, InconsistentStateError, type SubmissionRepositories } from './submission-store';
import { LOCK_STEP } from './transaction/lock-order';
import type { DbInstant, TransactionContext } from './transaction/transaction-context';
import type { TransactionRunner } from './transaction/transaction-runner';
import type { PendingImageState, SubmissionKey } from './repositories/ports';

/** The photo of one route-3 request: where it belongs and what was measured on the stored bytes. */
export interface UploadTarget {
  key: SubmissionKey;
  clientImageId: string;
  /** The `X-Generation` and `X-Manifest-Version` of the request. */
  generation: number;
  manifestVersion: number;
  /** The fresh random key the bytes were written under (no ids inside; ownership lives in the claim). */
  objectKey: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

/** Why the transaction did not attach: the precedence list (rules 6 to 12), decided on the locked rows. */
export type UploadRefusal =
  | { outcome: 'not_found' }
  | { outcome: 'finalized' }
  | { outcome: 'expired' }
  | { outcome: 'generation_stale'; currentGeneration: number }
  | { outcome: 'manifest_changed' }
  | { outcome: 'image_missing' }
  | { outcome: 'already_quarantined' }
  | { outcome: 'declaration_changed' };

export type AttachResult = { outcome: 'attached'; generation: number; manifestVersion: number } | UploadRefusal;
export type QuarantineResult = { outcome: 'quarantine_recorded' } | UploadRefusal;

type Locked = {
  fenceGeneration: number;
  image: PendingImageState;
  instant: DbInstant;
};

const KEY = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
const keyParams = (k: SubmissionKey): unknown[] => [k.userId, k.resourceType, k.clientId];

const CLAIM_INSERT = `INSERT INTO object_key_claims
    (object_key, user_id, resource_type, client_id, client_image_id, generation, kind, finalized)
  VALUES ($4, $1, $2, $3, $5, $6, $7, false)
  ON CONFLICT (object_key) DO NOTHING`;

/**
 * Route 3 over the B1 schema: the attach transaction and the quarantine transaction (one short transaction each,
 * in the single lock order: idempotency entry, fence, pending row, images, claims). Neither can reach storage or
 * Identity (a TransactionContext holds no port). Called inside IdempotentUnitOfWork.
 */
export class UploadStore {
  constructor(
    private readonly repos: SubmissionRepositories = createPgRepositories(),
    private readonly config: Pick<CaptureStoreConfig, 'quarantineFilesRetentionMs' | 'quarantineRecordRetentionMs'> = DEFAULT_STORE_CONFIG,
  ) {}

  /** Locks 1 to 4, samples the database clock, then applies the precedence rules to the LOCKED rows. */
  private async lockAndCheck(ctx: TransactionContext, target: UploadTarget): Promise<Locked | UploadRefusal> {
    const { fences, pendings, images, claims } = this.repos;
    ctx.reserveIdempotencyStep();
    const fence = await fences.lock(ctx, target.key);
    if (!fence) return { outcome: 'not_found' };
    if (fence.observationId || fence.lastState === 'finalized') return { outcome: 'finalized' };
    const pending = await pendings.lock(ctx, target.key);
    if (!pending) {
      if (fence.lastState === 'expired') return { outcome: 'expired' };
      throw new InconsistentStateError('live fence without a pending row');
    }
    const rows = await images.lockAll(ctx, target.key);
    const keys = rows.map((i) => i.objectKey).filter((k): k is string => k !== null);
    if (keys.length > 0) await claims.lockByKeys(ctx, keys);
    const instant = await ctx.instant(); // after every lock of the operation
    if (pending.state === 'expired' || (await pendings.isExpired(ctx, target.key, instant))) return { outcome: 'expired' };
    if (fence.generation !== target.generation) return { outcome: 'generation_stale', currentGeneration: fence.generation };
    if (pending.manifestVersion !== target.manifestVersion) return { outcome: 'manifest_changed' };
    const image = rows.find((i) => i.clientImageId === target.clientImageId);
    if (!image) return { outcome: 'image_missing' };
    if (pending.state === 'quarantined' || (image.status !== 'declared' && image.status !== 'validated')) {
      return { outcome: 'already_quarantined' };
    }
    if (image.contentType !== target.contentType || image.sizeBytes !== target.sizeBytes || image.sha256 !== target.sha256) {
      return { outcome: 'declaration_changed' };
    }
    return { fenceGeneration: fence.generation, image, instant };
  }

  /** The attach: evidence claim, evidence reference on the image, status validated. Nothing else changes. */
  async attach(ctx: TransactionContext, target: UploadTarget): Promise<AttachResult> {
    const locked = await this.lockAndCheck(ctx, target);
    if ('outcome' in locked) return locked;
    const { image, instant } = locked;
    // A re-upload replaces the evidence: the earlier unfinalized evidence claim becomes a deletion claim.
    if (image.objectKey) await this.repos.claims.invalidateEvidence(ctx, target.key, [image.objectKey]);
    const claimed = await ctx.write(LOCK_STEP.claims, CLAIM_INSERT, [
      ...keyParams(target.key),
      target.objectKey,
      target.clientImageId,
      target.generation,
      'evidence',
    ]);
    // A fresh random key that cannot be claimed is an internal failure; the server retries with a fresh key.
    if (claimed !== 1) throw new InconsistentStateError('the object key could not be claimed');
    const updated = await ctx.write(
      LOCK_STEP.images,
      `UPDATE pending_images SET object_key = $5, status = 'validated', validated_at = $6::timestamptz, updated_at = now()
        WHERE ${KEY} AND client_image_id = $4 AND generation = $7 AND status IN ('declared', 'validated')`,
      [...keyParams(target.key), target.clientImageId, target.objectKey, instant, target.generation],
    );
    if (updated !== 1) throw new InconsistentStateError('the evidence could not be attached to the locked image');
    return { outcome: 'attached', generation: target.generation, manifestVersion: target.manifestVersion };
  }

  /**
   * A failed content check (and only that): the written object's claim is a deletion claim, the image is
   * `rejected`, the pending row is `quarantined`, and the hash goes on the quarantine record (30 days for the
   * files, 90 days for the record, provisional).
   */
  async quarantine(ctx: TransactionContext, target: UploadTarget): Promise<QuarantineResult> {
    const locked = await this.lockAndCheck(ctx, target);
    if ('outcome' in locked) return locked;
    const { image, instant } = locked;
    if (image.objectKey) await this.repos.claims.invalidateEvidence(ctx, target.key, [image.objectKey]);
    const claimed = await ctx.write(LOCK_STEP.claims, CLAIM_INSERT, [
      ...keyParams(target.key),
      target.objectKey,
      target.clientImageId,
      target.generation,
      'deletion',
    ]);
    if (claimed !== 1) throw new InconsistentStateError('the object key could not be claimed');
    const rejected = await ctx.write(
      LOCK_STEP.images,
      `UPDATE pending_images SET object_key = $5, status = 'rejected', updated_at = now()
        WHERE ${KEY} AND client_image_id = $4 AND generation = $6 AND status IN ('declared', 'validated')`,
      [...keyParams(target.key), target.clientImageId, target.objectKey, target.generation],
    );
    if (rejected !== 1) throw new InconsistentStateError('the image could not be rejected');
    const held = await ctx.write(
      LOCK_STEP.pending,
      `UPDATE pending_submissions SET state = 'quarantined', quarantined_at = $5::timestamptz, updated_at = now()
        WHERE ${KEY} AND generation = $4 AND state = 'evidence_pending'`,
      [...keyParams(target.key), target.generation, instant],
    );
    if (held !== 1) throw new InconsistentStateError('the submission could not be quarantined');
    await ctx.write(
      LOCK_STEP.newRows,
      `INSERT INTO quarantine_records
         (user_id, client_id, sha256, generation, quarantined_at, files_delete_after, record_delete_after)
       VALUES ($1, $2, $3, $4, $5::timestamptz,
               $5::timestamptz + make_interval(secs => $6::double precision / 1000),
               $5::timestamptz + make_interval(secs => $7::double precision / 1000))
       ON CONFLICT (user_id, client_id, sha256) DO NOTHING`,
      [
        target.key.userId,
        target.key.clientId,
        target.sha256,
        target.generation,
        instant,
        this.config.quarantineFilesRetentionMs,
        this.config.quarantineRecordRetentionMs,
      ],
    );
    return { outcome: 'quarantine_recorded' };
  }

  /**
   * An object that was written but is not (or no longer) referenced by evidence: one small transaction records a
   * deletion claim for its key so the later cleanup (B5) can remove it. A claim that already exists is left as it
   * is (never turned back). True when this call wrote the claim.
   */
  async recordDeletionClaim(runner: TransactionRunner, target: UploadTarget): Promise<boolean> {
    return runner.run(
      async (ctx) =>
        (await ctx.write(LOCK_STEP.claims, CLAIM_INSERT, [
          ...keyParams(target.key),
          target.objectKey,
          target.clientImageId,
          target.generation,
          'deletion',
        ])) === 1,
    );
  }
}

/** One plain statement: the declared photo (fail-fast read, no lock; the transaction re-checks everything). */
export interface UploadImageReader {
  find(key: SubmissionKey, clientImageId: string): Promise<PendingImageState | null>;
}

export class PgUploadImageReader implements UploadImageReader {
  constructor(private readonly db: CaptureDb) {}

  async find(key: SubmissionKey, clientImageId: string): Promise<PendingImageState | null> {
    const { rows } = await this.db.query(
      `SELECT client_image_id, generation, manifest_version, status, content_type, size_bytes::text AS size_bytes,
              sha256, object_key
         FROM pending_images WHERE ${KEY} AND client_image_id = $4`,
      [...keyParams(key), clientImageId],
    );
    if (rows.length !== 1) return null;
    const row = rows[0];
    return {
      clientImageId: row.client_image_id as string,
      generation: row.generation as number,
      manifestVersion: row.manifest_version as number,
      status: row.status as PendingImageState['status'],
      contentType: row.content_type as string,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256 as string,
      objectKey: (row.object_key as string | null) ?? null,
    };
  }
}
