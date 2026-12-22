import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  fenceRow,
  insertRow,
  pendingRow,
  seedImageWithClaim,
  whereParams,
  type Owner,
} from './capture-db';
import { complete, lockZero, type EntryKey } from './idempotency-sql';

/**
 * Raw SQL shapes of create, restart (case A and case B) and the expire sweep (specification sections 5 and 6),
 * as plain functions so B2 can reuse them. Synthetic data only. TEST CODE: no application code does this yet.
 *
 * Lock order: 0 idempotency entry, 1 fence, 2 pending row, 3 images (client_image_id order), 4 claims
 * (object_key order), 5 inserts. Workers take candidates with FOR UPDATE SKIP LOCKED.
 */

const KEY_WHERE = 'user_id = $1 AND resource_type = $2 AND client_id = $3';

/** Initial create: INSERT into the fence ON CONFLICT DO NOTHING RETURNING, then the pending row, one transaction. */
export async function createSubmission(
  pool: Pool,
  owner: Owner,
  opts: { pendingOverrides?: Record<string, unknown>; onStep?: (step: string, c: PoolClient) => Promise<void> } = {},
): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const fence = fenceRow(owner);
    const cols = Object.keys(fence);
    const inserted = await c.query(
      `INSERT INTO capture_generation_fence (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT DO NOTHING RETURNING 1`,
      Object.values(fence),
    );
    await opts.onStep?.('fence', c);
    if (inserted.rowCount !== 1) {
      await c.query('ROLLBACK');
      return false; // somebody else created it first
    }
    await insertRow(c, 'pending_submissions', pendingRow(owner, opts.pendingOverrides));
    await c.query('COMMIT');
    return true;
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

export type RestartOutcome =
  | 'committed'
  | 'not_owner' // lock 0 not held
  | 'stale_generation' // the fence is no longer at the generation the caller saw
  | 'finalized' // the fence carries an observation
  | 'not_expired' // neither case A nor case B applies
  | 'lost_lease'; // the completion matched no row: everything rolled back

export interface RestartResult {
  outcome: RestartOutcome;
  /** 'A' (an expired pending row still exists) or 'B' (the tombstone was already deleted). */
  case?: 'A' | 'B';
  generation?: number;
}

export interface RestartOptions {
  lockTimeoutMs?: number;
  /** Number of photos in the new pending row (declared images with evidence claims). */
  newPhotos?: number;
  onStep?: (step: string, c: PoolClient) => Promise<void>;
}

/**
 * Restart. Case A: the pending row exists; expired means expires_at <= clock_timestamp() (sampled AFTER the locks)
 * or state 'expired'. Case B: the pending row is gone; expired means fence.last_state = 'expired'.
 * Same transaction: old unfinalized evidence claims become deletion claims, the old pending row is deleted (images
 * cascade), the fence moves to generation + 1 WHERE generation = $expected AND observation_id IS NULL (expired_at
 * cleared), then the new pending row and images are inserted.
 */
export async function restartSubmission(
  pool: Pool,
  key: EntryKey,
  epoch: number,
  owner: Owner,
  expectedGeneration: number,
  options: RestartOptions = {},
): Promise<RestartResult> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = ${options.lockTimeoutMs ?? 5000}`);
    if (!(await lockZero(c, key, epoch))) {
      await c.query('ROLLBACK');
      return { outcome: 'not_owner' };
    }
    await options.onStep?.('lock0', c);
    const fence = await c.query(
      `SELECT generation, last_state, observation_id FROM capture_generation_fence WHERE ${KEY_WHERE} FOR UPDATE`,
      whereParams(owner),
    );
    await options.onStep?.('fence', c);
    const f = fence.rows[0];
    if (!f || f.generation !== expectedGeneration) {
      await c.query('ROLLBACK');
      return { outcome: 'stale_generation' };
    }
    if (f.observation_id) {
      await c.query('ROLLBACK');
      return { outcome: 'finalized' };
    }
    const pending = await c.query(
      `SELECT state, expires_at <= clock_timestamp() AS timed_out FROM pending_submissions WHERE ${KEY_WHERE} FOR UPDATE`,
      whereParams(owner),
    );
    await options.onStep?.('pending', c);
    let which: 'A' | 'B';
    if (pending.rowCount === 1) {
      const p = pending.rows[0];
      if (!(p.state === 'expired' || p.timed_out === true)) {
        await c.query('ROLLBACK');
        return { outcome: 'not_expired' };
      }
      which = 'A';
      const images = await c.query(
        `SELECT object_key FROM pending_images WHERE ${KEY_WHERE} ORDER BY client_image_id FOR UPDATE`,
        whereParams(owner),
      );
      await options.onStep?.('images', c);
      const keys = images.rows.map((r) => r.object_key as string).filter(Boolean).sort();
      if (keys.length > 0) {
        await c.query('SELECT 1 FROM object_key_claims WHERE object_key = ANY($1) ORDER BY object_key FOR UPDATE', [keys]);
        await c.query(
          `UPDATE object_key_claims SET kind = 'deletion', updated_at = now()
            WHERE object_key = ANY($1) AND kind = 'evidence' AND finalized = false`,
          [keys],
        );
      }
      await options.onStep?.('claims', c);
      await c.query(`DELETE FROM pending_submissions WHERE ${KEY_WHERE}`, whereParams(owner)); // images cascade
    } else {
      // case B: the tombstone is gone; only the fence says whether it expired
      if (f.last_state !== 'expired') {
        await c.query('ROLLBACK');
        return { outcome: 'not_expired' };
      }
      which = 'B';
    }
    const next = expectedGeneration + 1;
    const bumped = await c.query(
      `UPDATE capture_generation_fence
          SET generation = generation + 1, last_state = 'evidence_pending', expired_at = NULL, updated_at = now()
        WHERE ${KEY_WHERE} AND generation = $4 AND observation_id IS NULL`,
      [...whereParams(owner), expectedGeneration],
    );
    if (bumped.rowCount !== 1) {
      await c.query('ROLLBACK');
      return { outcome: 'stale_generation' };
    }
    await insertRow(c, 'pending_submissions', pendingRow(owner, { generation: next }));
    for (let i = 0; i < (options.newPhotos ?? 0); i += 1) {
      await seedImageWithClaim(c, owner, randomUUID(), next);
    }
    await options.onStep?.('writes', c);
    const stored = await complete(c, key, epoch, {
      status: 200,
      body: { synthetic: true },
      generation: next,
      submissionVersion: 1,
      manifestVersion: 1,
    });
    if (!stored) {
      await c.query('ROLLBACK');
      return { outcome: 'lost_lease' };
    }
    await c.query('COMMIT');
    return { outcome: 'committed', case: which, generation: next };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

export type SweepOutcome = 'swept' | 'skipped_locked' | 'not_expired' | 'nothing';

/**
 * Expire sweep for one submission: the fence is taken with FOR UPDATE SKIP LOCKED (a held fence means somebody else is
 * working on it), then the pending row. Same transaction, in this order: fence last_state = 'expired' with expired_at
 * = the pending row's expires_at, unfinalized evidence claims turned into deletion claims, then the pending row
 * deleted (images cascade). The fence is marked BEFORE the pending row is deleted.
 */
export async function expireSweep(
  pool: Pool,
  owner: Owner,
  options: { lockTimeoutMs?: number; onStep?: (step: string, c: PoolClient) => Promise<void> } = {},
): Promise<{ outcome: SweepOutcome; expiredAt?: Date }> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = ${options.lockTimeoutMs ?? 5000}`);
    const fence = await c.query(
      `SELECT generation FROM capture_generation_fence
        WHERE ${KEY_WHERE} AND last_state IN ('evidence_pending', 'quarantined') AND observation_id IS NULL
        FOR UPDATE SKIP LOCKED`,
      whereParams(owner),
    );
    await options.onStep?.('fence', c);
    if (fence.rowCount !== 1) {
      // zero rows: either another transaction holds the row (skip it) or there is nothing to sweep (expired, finalized, absent)
      const active = await c.query(
        `SELECT 1 FROM capture_generation_fence
          WHERE ${KEY_WHERE} AND last_state IN ('evidence_pending', 'quarantined') AND observation_id IS NULL`,
        whereParams(owner),
      );
      await c.query('ROLLBACK');
      return { outcome: active.rowCount === 1 ? 'skipped_locked' : 'nothing' };
    }
    const pending = await c.query(
      `SELECT expires_at, expires_at <= clock_timestamp() AS timed_out FROM pending_submissions
        WHERE ${KEY_WHERE} AND generation = $4 FOR UPDATE`,
      [...whereParams(owner), fence.rows[0].generation],
    );
    if (pending.rowCount !== 1 || pending.rows[0].timed_out !== true) {
      await c.query('ROLLBACK');
      return { outcome: pending.rowCount === 1 ? 'not_expired' : 'nothing' };
    }
    const expiresAt = pending.rows[0].expires_at as Date;
    const images = await c.query(
      `SELECT object_key FROM pending_images WHERE ${KEY_WHERE} ORDER BY client_image_id FOR UPDATE`,
      whereParams(owner),
    );
    const keys = images.rows.map((r) => r.object_key as string).filter(Boolean).sort();
    if (keys.length > 0) {
      await c.query('SELECT 1 FROM object_key_claims WHERE object_key = ANY($1) ORDER BY object_key FOR UPDATE', [keys]);
    }
    // 1. the fence first
    const marked = await c.query(
      `UPDATE capture_generation_fence SET last_state = 'expired', expired_at = $5, updated_at = now()
        WHERE ${KEY_WHERE} AND generation = $4`,
      [...whereParams(owner), fence.rows[0].generation, expiresAt],
    );
    if (marked.rowCount !== 1) throw new Error('sweep: fence not marked');
    await options.onStep?.('marked', c);
    // 2. the evidence claims, 3. only then the pending row
    if (keys.length > 0) {
      await c.query(
        `UPDATE object_key_claims SET kind = 'deletion', updated_at = now()
          WHERE object_key = ANY($1) AND kind = 'evidence' AND finalized = false`,
        [keys],
      );
    }
    await c.query(`DELETE FROM pending_submissions WHERE ${KEY_WHERE}`, whereParams(owner));
    await c.query('COMMIT');
    return { outcome: 'swept', expiredAt: expiresAt };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}
