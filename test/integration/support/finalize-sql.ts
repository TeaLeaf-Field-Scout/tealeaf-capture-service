import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { observationRow, revisionRow, whereParams, type Owner } from './capture-db';
import { complete, lockZero, type Answer, type EntryKey } from './idempotency-sql';

/**
 * The finalize transaction as raw SQL (specification sections 5 and 6, lock order 0 to 5), kept as a plain
 * function so B2 can reuse the statement shapes. Synthetic data only. TEST CODE: no application code does this
 * yet, and no revision-creating code exists in B1 (revision 1 is written here only to finalize).
 *
 * Lock order: 0 idempotency entry, 1 fence, 2 pending row, 3 pending images (client_image_id order),
 * 4 claims (object_key order), then the writes: claims finalized, observation, revision 1, images, fence,
 * completion of the idempotency entry. The pending row itself is left as it is (its removal is not part of the
 * finalize list in the specification).
 */

export type FinalizeOutcome =
  | 'committed'
  | 'not_owner' // lock 0 not held (old epoch or lease no longer live): nothing was touched
  | 'already_finalized' // the fence already carries an observation
  | 'incomplete' // a pending image is missing or not validated
  | 'count_mismatch' // the claim UPDATE matched a different number of rows than there are photos
  | 'lost_lease'; // the completion matched no row: everything rolled back

export interface FinalizeOptions {
  lockTimeoutMs?: number;
  /** Called after each step ('lock0', 'fence', 'pending', 'images', 'claims', 'writes'); may await. */
  onStep?: (step: string, client: PoolClient) => Promise<void>;
  /** Skip the precondition reads (fence state, images validated): used to hit constraints directly. */
  skipPreconditions?: boolean;
  /** Overrides for the observation row (for example a pair that disagrees with the fence). */
  observationOverrides?: Record<string, unknown>;
  /** Pre-generated ids (the sequence supplies the business ids). */
  ids?: { observationId: string; revisionId: string };
  answer?: Answer;
}

export interface FinalizeResult {
  outcome: FinalizeOutcome;
  observationId?: string;
}

const KEY_WHERE = 'user_id = $1 AND resource_type = $2 AND client_id = $3';

export async function finalizeSubmission(
  pool: Pool,
  key: EntryKey,
  epoch: number,
  owner: Owner,
  options: FinalizeOptions = {},
): Promise<FinalizeResult> {
  const ids = options.ids ?? { observationId: randomUUID(), revisionId: randomUUID() };
  const c: PoolClient = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = ${options.lockTimeoutMs ?? 5000}`);
    // 0. the idempotency entry
    if (!(await lockZero(c, key, epoch))) {
      await c.query('ROLLBACK');
      return { outcome: 'not_owner' };
    }
    await options.onStep?.('lock0', c);
    // 1. the fence row
    const fence = await c.query(
      `SELECT last_state, observation_id, estate_id, division_id, generation FROM capture_generation_fence
        WHERE ${KEY_WHERE} FOR UPDATE`,
      whereParams(owner),
    );
    await options.onStep?.('fence', c);
    if (!options.skipPreconditions && (fence.rows[0]?.observation_id || fence.rows[0]?.last_state === 'finalized')) {
      await c.query('ROLLBACK');
      return { outcome: 'already_finalized' };
    }
    // 2. the pending row
    const pending = await c.query(`SELECT * FROM pending_submissions WHERE ${KEY_WHERE} FOR UPDATE`, whereParams(owner));
    await options.onStep?.('pending', c);
    // 3. the pending images, in client_image_id order
    const images = await c.query(
      `SELECT client_image_id, object_key, status, content_type, size_bytes, sha256, generation
         FROM pending_images WHERE ${KEY_WHERE} ORDER BY client_image_id FOR UPDATE`,
      whereParams(owner),
    );
    await options.onStep?.('images', c);
    if (!options.skipPreconditions && (images.rowCount === 0 || images.rows.some((i) => i.status !== 'validated'))) {
      await c.query('ROLLBACK');
      return { outcome: 'incomplete' };
    }
    // 4. the claims, in object_key order
    const keys = images.rows.map((i) => i.object_key as string).sort();
    await c.query('SELECT 1 FROM object_key_claims WHERE object_key = ANY($1) ORDER BY object_key FOR UPDATE', [keys]);
    await options.onStep?.('claims', c);
    // writes: the row count must equal the photo count
    const finalized = await c.query(
      `UPDATE object_key_claims SET finalized = true WHERE object_key = ANY($1) AND kind = 'evidence'`,
      [keys],
    );
    if (finalized.rowCount !== images.rowCount) {
      await c.query('ROLLBACK');
      return { outcome: 'count_mismatch' };
    }
    const meta = pending.rows[0];
    const row = observationRow(owner, ids, {
      estate_id: fence.rows[0]?.estate_id,
      division_id: fence.rows[0]?.division_id,
      captured_at: meta.captured_at,
      captured_at_utc_offset_minutes: meta.captured_at_utc_offset_minutes,
      latitude: meta.latitude,
      longitude: meta.longitude,
      location_accuracy_meters: meta.location_accuracy_meters,
      location_source: meta.location_source,
      catalog_version: meta.catalog_version,
      suspected_disease_id: meta.suspected_disease_id,
      severity: meta.severity,
      symptom_ids: meta.symptom_ids,
      details: meta.details,
      notes: meta.notes,
      submitted_at: new Date(),
      ...options.observationOverrides,
    });
    const cols = Object.keys(row);
    await c.query(
      `INSERT INTO observations (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
    const rev = revisionRow(ids.observationId, ids.revisionId, 1, { applied_at: new Date() });
    await c.query(
      `INSERT INTO observation_revisions (${Object.keys(rev).join(', ')}) VALUES ($1, $2, $3, $4, $5)`,
      Object.values(rev),
    );
    for (const image of images.rows) {
      await c.query(
        `INSERT INTO observation_images
           (observation_id, user_id, resource_type, client_id, client_image_id, generation, object_key,
            content_type, size_bytes, sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          ids.observationId,
          owner.userId,
          owner.resourceType,
          owner.clientId,
          image.client_image_id,
          image.generation,
          image.object_key,
          image.content_type,
          image.size_bytes,
          image.sha256,
        ],
      );
    }
    await c.query(
      `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4
        WHERE ${KEY_WHERE} AND generation = $5`,
      [...whereParams(owner), ids.observationId, fence.rows[0]?.generation],
    );
    await options.onStep?.('writes', c);
    const stored = await complete(
      c,
      key,
      epoch,
      options.answer ?? { status: 201, body: { synthetic: true }, generation: 1, submissionVersion: 1, manifestVersion: 1 },
    );
    if (!stored) {
      await c.query('ROLLBACK');
      return { outcome: 'lost_lease' };
    }
    await c.query('COMMIT');
    return { outcome: 'committed', observationId: ids.observationId };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}
