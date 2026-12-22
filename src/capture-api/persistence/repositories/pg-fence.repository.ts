import type { QueryRow } from '../db.port';
import { LOCK_STEP } from '../transaction/lock-order';
import type { DbInstant, TransactionContext } from '../transaction/transaction-context';
import type { FenceRepository, FenceState, ScopePair, SubmissionKey, SubmissionState } from './ports';

const KEY = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
const keyParams = (k: SubmissionKey): unknown[] => [k.userId, k.resourceType, k.clientId];

const COLUMNS = `generation, last_state, estate_id::text AS estate_id, division_id::text AS division_id,
  last_submission_version, last_manifest_version, observation_id::text AS observation_id, expired_at`;

export const mapFence = (row: QueryRow): FenceState => ({
  generation: row.generation as number,
  lastState: row.last_state as SubmissionState,
  pair: { estateId: row.estate_id as string, divisionId: row.division_id as string },
  lastSubmissionVersion: row.last_submission_version as number,
  lastManifestVersion: row.last_manifest_version as number,
  observationId: (row.observation_id as string | null) ?? null,
  expiredAt: (row.expired_at as Date | null) ?? null,
});

/** Fence statements. SQL shapes follow the B1.4 restart helper; the helper stays as an independent oracle. */
export class PgFenceRepository implements FenceRepository {
  async insertInitial(ctx: TransactionContext, key: SubmissionKey, pair: ScopePair): Promise<boolean> {
    const rows = await ctx.writeReturning(
      LOCK_STEP.fence,
      `INSERT INTO capture_generation_fence
         (user_id, resource_type, client_id, generation, last_state, estate_id, division_id,
          last_submission_version, last_manifest_version)
       VALUES ($1, $2, $3, 1, 'evidence_pending', $4::uuid, $5::uuid, 1, 1)
       ON CONFLICT DO NOTHING RETURNING generation`,
      [...keyParams(key), pair.estateId, pair.divisionId],
    );
    return rows.length === 1;
  }

  async lock(ctx: TransactionContext, key: SubmissionKey): Promise<FenceState | null> {
    const rows = await ctx.lock(
      LOCK_STEP.fence,
      `SELECT ${COLUMNS} FROM capture_generation_fence WHERE ${KEY} FOR UPDATE`,
      keyParams(key),
    );
    return rows.length === 1 ? mapFence(rows[0]) : null;
  }

  async lockForSweep(ctx: TransactionContext, key: SubmissionKey): Promise<FenceState | 'locked' | null> {
    const rows = await ctx.lock(
      LOCK_STEP.fence,
      `SELECT ${COLUMNS} FROM capture_generation_fence
        WHERE ${KEY} AND last_state IN ('evidence_pending', 'quarantined') AND observation_id IS NULL
        FOR UPDATE SKIP LOCKED`,
      keyParams(key),
    );
    if (rows.length === 1) return mapFence(rows[0]);
    // Zero rows: another transaction holds it (skip it), or there is nothing to sweep.
    const active = await ctx.read(
      `SELECT 1 FROM capture_generation_fence
        WHERE ${KEY} AND last_state IN ('evidence_pending', 'quarantined') AND observation_id IS NULL`,
      keyParams(key),
    );
    return active.length === 1 ? 'locked' : null;
  }

  advanceVersions(
    ctx: TransactionContext,
    key: SubmissionKey,
    generation: number,
    submissionVersion: number,
    manifestVersion: number,
  ): Promise<number> {
    return ctx.write(
      LOCK_STEP.fence,
      `UPDATE capture_generation_fence
          SET last_submission_version = GREATEST(last_submission_version, $5),
              last_manifest_version = GREATEST(last_manifest_version, $6), updated_at = now()
        WHERE ${KEY} AND generation = $4 AND observation_id IS NULL`,
      [...keyParams(key), generation, submissionVersion, manifestVersion],
    );
  }

  restartBump(
    ctx: TransactionContext,
    key: SubmissionKey,
    expectedGeneration: number,
    pair: ScopePair,
    instant: DbInstant,
  ): Promise<number> {
    return ctx.write(
      LOCK_STEP.fence,
      `UPDATE capture_generation_fence f
          SET generation = f.generation + 1, last_state = 'evidence_pending', expired_at = NULL, updated_at = now()
        WHERE f.user_id = $1 AND f.resource_type = $2 AND f.client_id = $3
          AND f.generation = $4 AND f.observation_id IS NULL
          AND f.estate_id = $5::uuid AND f.division_id = $6::uuid
          AND (
            EXISTS (SELECT 1 FROM pending_submissions p
                     WHERE p.user_id = f.user_id AND p.resource_type = f.resource_type AND p.client_id = f.client_id
                       AND (p.state = 'expired' OR p.expires_at <= $7::timestamptz))
            OR (f.last_state = 'expired' AND NOT EXISTS (
                  SELECT 1 FROM pending_submissions p
                   WHERE p.user_id = f.user_id AND p.resource_type = f.resource_type AND p.client_id = f.client_id))
          )`,
      [...keyParams(key), expectedGeneration, pair.estateId, pair.divisionId, instant],
    );
  }

  markExpired(ctx: TransactionContext, key: SubmissionKey, generation: number, instant: DbInstant): Promise<number> {
    return ctx.write(
      LOCK_STEP.fence,
      `UPDATE capture_generation_fence f
          SET last_state = 'expired', updated_at = now(),
              expired_at = (SELECT p.expires_at FROM pending_submissions p
                             WHERE p.user_id = f.user_id AND p.resource_type = f.resource_type
                               AND p.client_id = f.client_id AND p.generation = f.generation)
        WHERE f.user_id = $1 AND f.resource_type = $2 AND f.client_id = $3
          AND f.generation = $4 AND f.observation_id IS NULL
          AND f.last_state IN ('evidence_pending', 'quarantined')
          AND EXISTS (SELECT 1 FROM pending_submissions p
                       WHERE p.user_id = f.user_id AND p.resource_type = f.resource_type
                         AND p.client_id = f.client_id AND p.generation = f.generation
                         AND p.expires_at <= $5::timestamptz)`,
      [...keyParams(key), generation, instant],
    );
  }
}
