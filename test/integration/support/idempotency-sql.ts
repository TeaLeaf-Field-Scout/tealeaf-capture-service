import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  sha256Of,
  type Owner,
  type Queryable,
  whereParams,
} from './capture-db';

/**
 * Raw SQL statement shapes of the reservation and ownership protocol (specification sections 5 and 6),
 * kept as plain functions so B2 can reuse them. Synthetic data only. Time decisions use clock_timestamp().
 */

export interface EntryKey {
  userId: string;
  operation: string;
  idempotencyKey: string;
}
export const newEntryKey = (userId = `synthetic-user-${randomUUID()}`, operation = 'create'): EntryKey => ({
  userId,
  operation,
  idempotencyKey: randomUUID(),
});
export const keyParams = (k: EntryKey): string[] => [k.userId, k.operation, k.idempotencyKey];
const KEY_WHERE = 'user_id = $1 AND operation = $2 AND idempotency_key = $3';

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reserve a key: INSERT ... ON CONFLICT DO NOTHING RETURNING. True when this caller won. */
export async function reserve(
  q: Queryable,
  key: EntryKey,
  opts: { clientId?: string; leaseSeconds?: number; fingerprint?: string } = {},
): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO idempotency_entries
       (user_id, operation, idempotency_key, fingerprint, state, owner_epoch, lease_until, client_id, retain_until)
     VALUES ($1, $2, $3, $4, 'reserved', 1, clock_timestamp() + make_interval(secs => $5), $6,
             clock_timestamp() + interval '14 days')
     ON CONFLICT DO NOTHING
     RETURNING 1`,
    [
      ...keyParams(key),
      opts.fingerprint ?? sha256Of(`fingerprint-${key.idempotencyKey}`),
      opts.leaseSeconds ?? 30,
      opts.clientId ?? randomUUID(),
    ],
  );
  return rowCount === 1;
}

/**
 * Lock 0: the caller's own entry, FOR UPDATE, state reserved and owner_epoch equal to the caller's. Then, with
 * the lock held, the lease is compared with a clock_timestamp() sampled AFTER the lock. Returns false when the
 * row is not returned or the lease is no longer live: the caller must abort before touching business tables.
 */
export async function lockZero(c: Queryable, key: EntryKey, epoch: number): Promise<boolean> {
  const locked = await c.query(
    `SELECT owner_epoch FROM idempotency_entries
      WHERE ${KEY_WHERE} AND state = 'reserved' AND owner_epoch = $4 FOR UPDATE`,
    [...keyParams(key), epoch],
  );
  if (locked.rowCount !== 1) return false;
  const live = await c.query(
    `SELECT lease_until > clock_timestamp() AS live FROM idempotency_entries WHERE ${KEY_WHERE}`,
    keyParams(key),
  );
  return live.rows[0].live === true;
}

/**
 * Take over a reservation: a separate short transaction touching only the idempotency row.
 * Returns the new epoch, or null when the compare-and-set matched nothing.
 */
export async function takeover(
  q: Queryable,
  key: EntryKey,
  seenEpoch: number,
  leaseSeconds = 30,
): Promise<number | null> {
  const { rows } = await q.query(
    `UPDATE idempotency_entries
        SET owner_epoch = owner_epoch + 1, lease_until = clock_timestamp() + make_interval(secs => $5)
      WHERE ${KEY_WHERE} AND state = 'reserved' AND lease_until < clock_timestamp() AND owner_epoch = $4
      RETURNING owner_epoch`,
    [...keyParams(key), seenEpoch, leaseSeconds],
  );
  return rows.length === 1 ? (rows[0].owner_epoch as number) : null;
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
  generation?: number;
  submissionVersion?: number;
  manifestVersion?: number;
}

/**
 * Store an answer: reserved to completed, only for the caller's epoch, with the lease re-checked using a NEW
 * clock_timestamp(). The epoch is never changed by a completion. Returns false when no row matched: the caller
 * must roll the whole transaction back, business mutation included.
 */
export async function complete(c: Queryable, key: EntryKey, epoch: number, answer: Answer): Promise<boolean> {
  const { rowCount } = await c.query(
    `UPDATE idempotency_entries
        SET state = 'completed', stored_status = $5, stored_body = $6::jsonb,
            resulting_generation = $7, resulting_submission_version = $8, resulting_manifest_version = $9
      WHERE ${KEY_WHERE} AND state = 'reserved' AND owner_epoch = $4 AND lease_until > clock_timestamp()
      RETURNING 1`,
    [
      ...keyParams(key),
      epoch,
      answer.status,
      JSON.stringify(answer.body),
      answer.generation ?? null,
      answer.submissionVersion ?? null,
      answer.manifestVersion ?? null,
    ],
  );
  return rowCount === 1;
}

export type OperationOutcome = 'committed' | 'not_owner' | 'lost_lease';

export interface OperationOptions {
  lockTimeoutMs?: number;
  /** Called after each step ('lock0', 'fence', 'pending', 'mutate'); may await (probes, pauses). */
  onStep?: (step: string, client: PoolClient) => Promise<void>;
  /** The business mutation, run after all locks are held. */
  mutate: (client: PoolClient) => Promise<void>;
  answer?: Answer;
}

/**
 * The shared helper: one operation in the lock order of section 6. Lock 0 (the idempotency entry) first, then
 * the fence row, then the pending row, then the business mutation, then the completion update. Aborts before any
 * business table is touched when lock 0 is not held, and rolls everything back when the completion matches no row.
 */
export async function runOperation(
  pool: Pool,
  key: EntryKey,
  epoch: number,
  owner: Owner,
  options: OperationOptions,
): Promise<OperationOutcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = ${options.lockTimeoutMs ?? 5000}`);
    if (!(await lockZero(client, key, epoch))) {
      await client.query('ROLLBACK');
      return 'not_owner';
    }
    await options.onStep?.('lock0', client);
    await client.query(
      'SELECT 1 FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 FOR UPDATE',
      whereParams(owner),
    );
    await options.onStep?.('fence', client);
    await client.query(
      'SELECT 1 FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 FOR UPDATE',
      whereParams(owner),
    );
    await options.onStep?.('pending', client);
    await options.mutate(client);
    await options.onStep?.('mutate', client);
    const stored = await complete(
      client,
      key,
      epoch,
      options.answer ?? { status: 200, body: { synthetic: true }, generation: 1, submissionVersion: 1, manifestVersion: 1 },
    );
    if (!stored) {
      await client.query('ROLLBACK'); // lost lease or lost ownership: nothing of the business mutation survives
      return 'lost_lease';
    }
    await client.query('COMMIT');
    return 'committed';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ---- evidence helpers ----------------------------------------------------------------------

/** True when another session cannot lock the row right now (probe: FOR UPDATE NOWAIT, then roll back). */
export async function isRowLocked(pool: Pool, table: string, whereSql: string, params: unknown[]): Promise<boolean> {
  const probe = await pool.connect();
  try {
    await probe.query('BEGIN');
    await probe.query(`SELECT 1 FROM ${table} WHERE ${whereSql} FOR UPDATE NOWAIT`, params);
    return false;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return true;
    throw error;
  } finally {
    await probe.query('ROLLBACK').catch(() => undefined);
    probe.release();
  }
}

/** Relations on which a backend holds a granted relation lock (pg_locks), by table name. */
export async function relationLocksOf(pool: Pool, pid: number): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT c.relname FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND c.relkind = 'r'
        AND c.relname IN ('idempotency_entries', 'capture_generation_fence', 'pending_submissions', 'pending_images', 'object_key_claims')
      ORDER BY 1`,
    [pid],
  );
  return rows.map((r) => r.relname as string);
}

export const backendPid = async (c: Queryable): Promise<number> =>
  (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
