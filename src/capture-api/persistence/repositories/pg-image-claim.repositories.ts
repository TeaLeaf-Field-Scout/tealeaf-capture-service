import type { QueryRow } from '../db.port';
import { LOCK_STEP } from '../transaction/lock-order';
import type { TransactionContext } from '../transaction/transaction-context';
import type {
  ClaimState,
  ManifestImage,
  ObjectKeyClaimRepository,
  PendingImageRepository,
  PendingImageState,
  SubmissionKey,
} from './ports';

const KEY = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
const keyParams = (k: SubmissionKey): unknown[] => [k.userId, k.resourceType, k.clientId];

const mapImage = (row: QueryRow): PendingImageState => ({
  clientImageId: row.client_image_id as string,
  generation: row.generation as number,
  manifestVersion: row.manifest_version as number,
  status: row.status as PendingImageState['status'],
  contentType: row.content_type as string,
  sizeBytes: Number(row.size_bytes),
  sha256: row.sha256 as string,
  objectKey: (row.object_key as string | null) ?? null,
});

export class PgPendingImageRepository implements PendingImageRepository {
  async lockAll(ctx: TransactionContext, key: SubmissionKey): Promise<PendingImageState[]> {
    const rows = await ctx.lock(
      LOCK_STEP.images,
      `SELECT client_image_id, generation, manifest_version, status, content_type, size_bytes::text AS size_bytes,
              sha256, object_key
         FROM pending_images WHERE ${KEY} ORDER BY client_image_id FOR UPDATE`,
      keyParams(key),
      (row) => row.client_image_id as string,
    );
    return rows.map(mapImage);
  }

  async insertDeclared(
    ctx: TransactionContext,
    key: SubmissionKey,
    generation: number,
    manifestVersion: number,
    images: readonly ManifestImage[],
  ): Promise<void> {
    if (images.length === 0) return;
    const values: unknown[] = [...keyParams(key), generation, manifestVersion];
    const tuples = images.map((image) => {
      const base = values.length;
      values.push(image.clientImageId, image.contentType, image.sizeBytes, image.sha256);
      return `($1, $2, $3, $${base + 1}, $4, $5, 'declared', $${base + 2}, $${base + 3}, $${base + 4})`;
    });
    const written = await ctx.write(
      LOCK_STEP.newRows,
      `INSERT INTO pending_images
         (user_id, resource_type, client_id, client_image_id, generation, manifest_version, status,
          content_type, size_bytes, sha256)
       VALUES ${tuples.join(', ')}`,
      values,
    );
    if (written !== images.length) throw new Error('pending image insert changed an unexpected number of rows');
  }

  deleteByIds(ctx: TransactionContext, key: SubmissionKey, clientImageIds: readonly string[]): Promise<number> {
    return ctx.write(
      LOCK_STEP.images,
      `DELETE FROM pending_images WHERE ${KEY} AND client_image_id = ANY($4::text[])`,
      [...keyParams(key), [...clientImageIds]],
    );
  }
}

export class PgObjectKeyClaimRepository implements ObjectKeyClaimRepository {
  async lockByKeys(ctx: TransactionContext, objectKeys: readonly string[]): Promise<ClaimState[]> {
    const sorted = [...objectKeys].sort();
    const rows = await ctx.lock(
      LOCK_STEP.claims,
      `SELECT object_key, kind, finalized FROM object_key_claims
        WHERE object_key = ANY($1::text[]) ORDER BY object_key FOR UPDATE`,
      [sorted],
      (row) => row.object_key as string,
    );
    return rows.map((row) => ({
      objectKey: row.object_key as string,
      kind: row.kind as ClaimState['kind'],
      finalized: row.finalized as boolean,
    }));
  }

  invalidateEvidence(ctx: TransactionContext, key: SubmissionKey, objectKeys: readonly string[]): Promise<number> {
    return ctx.write(
      LOCK_STEP.claims,
      `UPDATE object_key_claims SET kind = 'deletion', updated_at = now()
        WHERE object_key = ANY($4::text[]) AND user_id = $1 AND resource_type = $2 AND client_id = $3
          AND kind = 'evidence' AND finalized = false`,
      [...keyParams(key), [...objectKeys]],
    );
  }
}
