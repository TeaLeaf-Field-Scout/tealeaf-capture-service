import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  fromPgPool,
  PgStoredPairResolver,
  SubmissionStore,
  TransactionRunner,
  type CaptureDb,
  type CaptureDbClient,
  type DbResult,
  type ManifestImage,
  type SubmissionKey,
  type SubmissionMetadata,
} from '../../../src/capture-api/persistence';
import { DIVISION_ID, ESTATE_ID, SYNTHETIC_RESOURCE, sha256Of, whereParams, type Owner } from './capture-db';
import { isRowLocked, sleep } from './idempotency-sql';

/** Support for the B2.2 repository tests. Synthetic data only. Production code never imports from here. */

export const PAIR = { estateId: ESTATE_ID, divisionId: DIVISION_ID };
export { sleep };

export const newKey = (): SubmissionKey => ({
  userId: `synthetic-user-${randomUUID()}`,
  resourceType: SYNTHETIC_RESOURCE,
  clientId: randomUUID(),
});

export const metadata = (over: Partial<SubmissionMetadata> = {}): SubmissionMetadata => ({
  capturedAt: '2026-12-20T16:41:05+05:30',
  capturedAtUtcOffsetMinutes: 330,
  latitude: 6.9271,
  longitude: 79.8612,
  locationAccuracyMeters: 8.5,
  locationSource: 'device',
  catalogVersion: 'synthetic-catalog',
  suspectedDiseaseId: 'synthetic-disease',
  severity: 'synthetic-severity',
  symptomIds: ['synthetic-symptom-1'],
  details: null,
  notes: null,
  ...over,
});

export const photo = (seed: string = randomUUID()): ManifestImage => ({
  clientImageId: randomUUID(),
  contentType: 'image/synthetic',
  sizeBytes: 1000,
  sha256: sha256Of(`photo-${seed}`),
});

export interface Harness {
  db: CaptureDb;
  runner: TransactionRunner;
  store: SubmissionStore;
  resolver: PgStoredPairResolver;
}

/** The repositories over a runtime-role pool (never a migrator connection). */
export function harness(runtime: Pool, wrap?: (db: CaptureDb) => CaptureDb, lockTimeoutMs = 5000): Harness {
  const base = fromPgPool(runtime);
  const db = wrap ? wrap(base) : base;
  const config = { resourceType: SYNTHETIC_RESOURCE, pendingExpiryMs: 7 * 24 * 60 * 60 * 1000, lockTimeoutMs };
  return {
    db,
    runner: new TransactionRunner(db, config),
    store: new SubmissionStore(undefined, config),
    resolver: new PgStoredPairResolver(db, config),
  };
}

// ---- state snapshot (what "nothing changed" means) -------------------------------------------

export async function snapshotOf(pool: Pool, k: SubmissionKey): Promise<string> {
  const p = whereParams(k as Owner);
  const where = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
  const out = {
    fence: (await pool.query(`SELECT * FROM capture_generation_fence WHERE ${where}`, p)).rows,
    pending: (await pool.query(`SELECT * FROM pending_submissions WHERE ${where}`, p)).rows,
    images: (await pool.query(`SELECT * FROM pending_images WHERE ${where} ORDER BY client_image_id`, p)).rows,
    claims: (await pool.query(`SELECT * FROM object_key_claims WHERE ${where} ORDER BY object_key`, p)).rows,
  };
  return JSON.stringify(out);
}

export const pendingOf = async (pool: Pool, k: SubmissionKey) =>
  (await pool.query('SELECT * FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(k as Owner))).rows[0];
export const fenceRowOf = async (pool: Pool, k: SubmissionKey) =>
  (await pool.query('SELECT * FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(k as Owner))).rows[0];
export const imagesOf = async (pool: Pool, k: SubmissionKey) =>
  (await pool.query('SELECT * FROM pending_images WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 ORDER BY client_image_id', whereParams(k as Owner))).rows;
export const claimsOf = async (pool: Pool, k: SubmissionKey) =>
  (await pool.query('SELECT * FROM object_key_claims WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 ORDER BY object_key', whereParams(k as Owner))).rows;

/** Makes the pending row expire (its expires_at in the past) without any sweep. */
export const expirePending = (pool: Pool, k: SubmissionKey) =>
  pool.query(
    `UPDATE pending_submissions SET expires_at = now() - interval '1 hour'
      WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
    whereParams(k as Owner),
  );

/** An accepted upload, as B2.7 will write it: an evidence claim, then the image validated with its object key. */
export async function attachEvidence(pool: Pool, k: SubmissionKey, clientImageId: string, generation = 1): Promise<string> {
  const objectKey = randomUUID();
  await pool.query(
    `INSERT INTO object_key_claims (object_key, user_id, resource_type, client_id, client_image_id, generation, kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'evidence')`,
    [objectKey, k.userId, k.resourceType, k.clientId, clientImageId, generation],
  );
  await pool.query(
    `UPDATE pending_images SET object_key = $1, status = 'validated', validated_at = now(), updated_at = now()
      WHERE user_id = $2 AND resource_type = $3 AND client_id = $4 AND client_image_id = $5`,
    [objectKey, k.userId, k.resourceType, k.clientId, clientImageId],
  );
  return objectKey;
}

// ---- statement spy, gates and lock probes -----------------------------------------------------

export interface Gate {
  /** Resolves with the backend pid when the gated statement has completed. */
  reached: Promise<number>;
  release(): void;
}

interface GateState {
  match: RegExp;
  pidOnly?: number;
  signal: (pid: number) => void;
  open: Promise<void>;
  armed: boolean;
}

/**
 * A CaptureDb that records every statement with its backend pid, can hold a transaction right after a matching
 * statement (a gate), and can run a probe after every statement.
 */
export class SpyDb implements CaptureDb {
  readonly statements: { pid: number; sql: string }[] = [];
  private readonly gates: GateState[] = [];
  /** Called after every statement of a transaction (not for the pid lookup). */
  onStatement?: (pid: number, sql: string) => Promise<void>;
  /** Statements of the next connection, in order. */
  constructor(private readonly inner: CaptureDb) {}

  gateAfter(match: RegExp): Gate {
    let signal!: (pid: number) => void;
    let release!: () => void;
    const reached = new Promise<number>((resolve) => (signal = resolve));
    const open = new Promise<void>((resolve) => (release = resolve));
    this.gates.push({ match, signal, open, armed: true });
    return { reached, release };
  }

  async connect(): Promise<CaptureDbClient> {
    const client = await this.inner.connect();
    const pid = Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    return {
      query: async (text: string, values?: unknown[]): Promise<DbResult> => {
        this.statements.push({ pid, sql: text });
        const result = await client.query(text, values);
        await this.onStatement?.(pid, text);
        const gate = this.gates.find((g) => g.armed && g.match.test(text));
        if (gate) {
          gate.armed = false;
          gate.signal(pid);
          await gate.open;
        }
        return result;
      },
      release: (d) => client.release(d),
    };
  }

  query(text: string, values?: unknown[]): Promise<DbResult> {
    return this.inner.query(text, values);
  }
}

export interface LockSnapshot {
  fence: boolean;
  pending: boolean;
  images: boolean;
  claims: boolean;
}

/** Which row classes of the submission are locked by someone else right now (FOR UPDATE NOWAIT probes). */
export async function lockSnapshot(probe: Pool, k: SubmissionKey, claimKeys: string[]): Promise<LockSnapshot> {
  const where = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
  const p = whereParams(k as Owner);
  return {
    fence: await isRowLocked(probe, 'capture_generation_fence', where, p),
    pending: await isRowLocked(probe, 'pending_submissions', where, p),
    images: await isRowLocked(probe, 'pending_images', where, p),
    claims: claimKeys.length > 0 && (await isRowLocked(probe, 'object_key_claims', 'object_key = ANY($1::text[])', [claimKeys])),
  };
}

/** The backends waiting for a lock right now (pg_stat_activity), with who blocks them and what they run. */
export async function waitingBackends(probe: Pool) {
  const { rows } = await probe.query(
    `SELECT a.pid, a.query, pg_blocking_pids(a.pid) AS blockers,
            EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted) AS has_ungranted_lock
       FROM pg_stat_activity a
      WHERE a.datname = current_database() AND a.wait_event_type = 'Lock' AND a.pid <> pg_backend_pid()`,
  );
  return rows as { pid: number; query: string; blockers: number[]; has_ungranted_lock: boolean }[];
}

/** Polls until `predicate` holds for the waiting backends (or fails after `timeoutMs`). */
export async function waitForBlocked(
  probe: Pool,
  predicate: (w: Awaited<ReturnType<typeof waitingBackends>>[number]) => boolean,
  timeoutMs = 4000,
) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const found = (await waitingBackends(probe)).find(predicate);
    if (found) return found;
    if (Date.now() > end) throw new Error('no backend is waiting for a lock as expected');
    await sleep(25);
  }
}

export const FENCE_LOCK = /FROM capture_generation_fence[\s\S]*FOR UPDATE/i;
export const PENDING_LOCK = /FROM pending_submissions[\s\S]*FOR UPDATE/i;
export const IMAGES_LOCK = /FROM pending_images[\s\S]*FOR UPDATE/i;
export const CLAIMS_LOCK = /FROM object_key_claims[\s\S]*FOR UPDATE/i;
