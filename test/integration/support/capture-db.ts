import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool, type PoolClient } from 'pg';

loadEnv({ quiet: true });

/** Integration tests run only with an explicit opt-in (npm run test:integration). */
export const integrationEnabled = process.env.RUN_INTEGRATION_TESTS === 'true';

/** Advisory lock key serialising runs on the scratch database (arbitrary constant). */
export const SCRATCH_LOCK_KEY = 4_200_011;

/** The existing scratch-database reset: schemas only, the database itself is never dropped. */
export async function resetScratchSchema(migrator: Pool): Promise<void> {
  await migrator.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
  await migrator.query('DROP SCHEMA IF EXISTS public CASCADE');
  await migrator.query('CREATE SCHEMA public');
}

export const TEST_DB = 'capture_test_db';
export const SCRATCH_DB = 'capture_migration_test_db';
export const MIGRATIONS_FOLDER = resolve(__dirname, '../../../drizzle');

/** Same server and credentials as `base`, another database name. Never logs the URL. */
export function urlForDatabase(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** A pool whose connected database is checked first: refuses to run anywhere else. */
export async function openPool(url: string, expectedDatabase: string, expectedUser: string): Promise<Pool> {
  const pool = new Pool({ connectionString: url, max: 8 });
  const { rows } = await pool.query('SELECT current_database() AS db, current_user AS who');
  if (rows[0].db !== expectedDatabase || rows[0].who !== expectedUser) {
    await pool.end();
    throw new Error(`Refusing to run: expected ${expectedUser}@${expectedDatabase}`);
  }
  return pool;
}

export async function applyMigrations(migratorPool: Pool, folder = MIGRATIONS_FOLDER): Promise<void> {
  await migrate(drizzle(migratorPool), { migrationsFolder: folder });
}

/**
 * Applies only the journal entries up to and including `lastTag`, by migrating from a trimmed copy
 * of the migrations folder. Used by the upgrade-path test (B1.2 and later slices extend it).
 */
export async function applyMigrationsUpTo(migratorPool: Pool, lastTag: string): Promise<void> {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'));
  const index = journal.entries.findIndex((e: { tag: string }) => e.tag === lastTag);
  if (index < 0) {
    throw new Error(`Unknown migration tag ${lastTag}`);
  }
  const temp = mkdtempSync(join(tmpdir(), 'capture-migrations-'));
  try {
    mkdirSync(join(temp, 'meta'));
    const kept = journal.entries.slice(0, index + 1);
    writeFileSync(join(temp, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: kept }));
    for (const entry of kept) {
      cpSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(temp, `${entry.tag}.sql`));
    }
    await applyMigrations(migratorPool, temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export const journalTags = (): string[] =>
  JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')).entries.map(
    (e: { tag: string }) => e.tag,
  );

// ---- helpers for statements -----------------------------------------------------------------

export type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export async function inTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const expectRule = (promise: Promise<unknown>, rule: string) =>
  expect(promise).rejects.toThrow(`capture_rule:${rule}`);
export const expectCode = (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ code });

// ---- synthetic data -------------------------------------------------------------------------

export const SYNTHETIC_RESOURCE = 'synthetic_resource';
export const ESTATE_ID = '5b1c3f0a-2d4e-4b6a-8c7d-9e0f1a2b3c4d';
export const DIVISION_ID = '6c2d4e1b-3e5f-4c7b-9d8e-0f1a2b3c4d5e';
export const OTHER_ESTATE_ID = '7d3e5f2c-4f60-4d8c-8e9f-1a2b3c4d5e6f';

export interface Owner {
  userId: string;
  resourceType: string;
  clientId: string;
}
export const newOwner = (): Owner => ({
  userId: `synthetic-user-${randomUUID()}`,
  resourceType: SYNTHETIC_RESOURCE,
  clientId: randomUUID(),
});
export const sha256Of = (seed: string): string => createHash('sha256').update(seed).digest('hex');
export const newObjectKey = (): string => randomUUID();

type Row = Record<string, unknown>;

export async function insertRow(q: Queryable, table: string, row: Row): Promise<void> {
  const columns = Object.keys(row);
  const placeholders = columns.map((_, i) => `$${i + 1}`);
  await q.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
    Object.values(row),
  );
}

const ownerColumns = (o: Owner): Row => ({
  user_id: o.userId,
  resource_type: o.resourceType,
  client_id: o.clientId,
});

export const fenceRow = (o: Owner, over: Row = {}): Row => ({
  ...ownerColumns(o),
  generation: 1,
  last_state: 'evidence_pending',
  estate_id: ESTATE_ID,
  division_id: DIVISION_ID,
  last_submission_version: 1,
  last_manifest_version: 1,
  ...over,
});

export const pendingRow = (o: Owner, over: Row = {}): Row => ({
  ...ownerColumns(o),
  generation: 1,
  state: 'evidence_pending',
  submission_version: 1,
  manifest_version: 1,
  captured_at: '2026-12-20T16:41:05+05:30',
  captured_at_utc_offset_minutes: 330,
  latitude: 6.9271,
  longitude: 79.8612,
  location_accuracy_meters: 8.5,
  location_source: 'device',
  catalog_version: 'synthetic-catalog',
  suspected_disease_id: 'synthetic-disease',
  severity: 'synthetic-severity',
  symptom_ids: ['synthetic-symptom-1'],
  details: null,
  notes: null,
  expires_at: '2027-01-05T00:00:00Z',
  last_activity_at: '2026-12-29T00:00:00Z',
  ...over,
});

export const imageRow = (o: Owner, clientImageId: string, over: Row = {}): Row => ({
  ...ownerColumns(o),
  client_image_id: clientImageId,
  generation: 1,
  manifest_version: 1,
  status: 'declared',
  content_type: 'image/synthetic',
  size_bytes: 1000,
  sha256: sha256Of(`image-${clientImageId}`),
  ...over,
});

export const claimRow = (o: Owner, clientImageId: string, objectKey: string, over: Row = {}): Row => ({
  object_key: objectKey,
  ...ownerColumns(o),
  client_image_id: clientImageId,
  generation: 1,
  kind: 'evidence',
  ...over,
});

/** Fence + pending row (generation 1, both evidence_pending), in the caller's transaction or pool. */
export async function seedSubmission(q: Queryable, o: Owner): Promise<void> {
  await insertRow(q, 'capture_generation_fence', fenceRow(o));
  await insertRow(q, 'pending_submissions', pendingRow(o));
}

/** Declared image with an attached evidence claim, in generation `generation` of an existing pending row. */
export async function seedImageWithClaim(
  q: Queryable,
  o: Owner,
  clientImageId: string,
  generation = 1,
): Promise<string> {
  const objectKey = newObjectKey();
  await insertRow(q, 'object_key_claims', claimRow(o, clientImageId, objectKey, { generation }));
  await insertRow(q, 'pending_images', imageRow(o, clientImageId, { generation, object_key: objectKey }));
  return objectKey;
}

export const observationRow = (
  o: Owner,
  ids: { observationId: string; revisionId: string },
  over: Row = {},
): Row => ({
  id: ids.observationId,
  ...ownerColumns(o),
  estate_id: ESTATE_ID,
  division_id: DIVISION_ID,
  state: 'evidence_complete',
  current_revision_id: ids.revisionId,
  revision_number: 1,
  captured_at: '2026-12-20T16:41:05+05:30',
  captured_at_utc_offset_minutes: 330,
  latitude: 6.9271,
  longitude: 79.8612,
  location_accuracy_meters: 8.5,
  location_source: 'device',
  catalog_version: 'synthetic-catalog',
  suspected_disease_id: 'synthetic-disease',
  severity: 'synthetic-severity',
  symptom_ids: ['synthetic-symptom-1'],
  details: null,
  notes: null,
  submitted_at: '2026-12-21T00:00:00Z',
  ...over,
});

export const revisionRow = (
  observationId: string,
  revisionId: string,
  revisionNumber: number,
  over: Row = {},
): Row => ({
  id: revisionId,
  observation_id: observationId,
  revision_number: revisionNumber,
  applied_at: '2026-12-21T00:00:00Z',
  snapshot: JSON.stringify({ synthetic: true, revision: revisionNumber }),
  ...over,
});

export interface SeededObservation {
  observationId: string;
  revisionId: string;
}

/**
 * Observation + revision 1 in one transaction (each references the other, the pointer FK is deferred).
 * The fence row must exist. Test code only: no revision-creating code exists in the product.
 */
export async function seedObservation(
  pool: Pool,
  o: Owner,
  over: Row = {},
): Promise<SeededObservation> {
  const ids = { observationId: randomUUID(), revisionId: randomUUID() };
  await inTx(pool, async (c) => {
    await insertRow(c, 'observations', observationRow(o, ids, over));
    await insertRow(c, 'observation_revisions', revisionRow(ids.observationId, ids.revisionId, 1));
  });
  return ids;
}

/** Fence row of a new owner brought to `finalized` through a real observation (the foreign key is real). */
export async function seedFinalized(pool: Pool, o: Owner): Promise<SeededObservation> {
  await insertRow(pool, 'capture_generation_fence', fenceRow(o));
  const ids = await seedObservation(pool, o);
  await pool.query(
    `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4
      WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
    [o.userId, o.resourceType, o.clientId, ids.observationId],
  );
  return ids;
}

const where = (first = 1) =>
  `user_id = $${first} AND resource_type = $${first + 1} AND client_id = $${first + 2}`;
export const whereParams = (o: Owner): string[] => [o.userId, o.resourceType, o.clientId];

export async function fenceOf(q: Queryable, o: Owner) {
  const { rows } = await q.query(`SELECT * FROM capture_generation_fence WHERE ${where()}`, whereParams(o));
  return rows[0];
}
export async function countRows(q: Queryable, table: string, o: Owner): Promise<number> {
  const { rows } = await q.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where()}`, whereParams(o));
  return rows[0].n;
}

/** Removes the rows tests may delete (pending rows; their images cascade). Fence rows and claims stay. */
export async function cleanPending(runtime: Pool): Promise<void> {
  await runtime.query('DELETE FROM pending_submissions WHERE resource_type = $1', [SYNTHETIC_RESOURCE]);
}

// ---- schema snapshot (used by the migration tests) ------------------------------------------

/** A deterministic text description of everything the B1 migrations create. */
export async function schemaSnapshot(pool: Pool): Promise<string> {
  const tables = `('capture_generation_fence','pending_submissions','pending_images','object_key_claims','idempotency_entries','observations','observation_revisions','observation_images','quarantine_records','fixture_healthcheck')`;
  const queries: Record<string, string> = {
    columns: `SELECT table_name, column_name, data_type, is_nullable, column_default
                FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name IN ${tables}
               ORDER BY 1, 2`,
    constraints: `SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def, condeferrable, condeferred
                    FROM pg_constraint
                   WHERE connamespace = 'public'::regnamespace AND conrelid::regclass::text IN ${tables}
                   ORDER BY 1, 2`,
    indexes: `SELECT tablename, indexname, indexdef FROM pg_indexes
               WHERE schemaname = 'public' AND tablename IN ${tables} ORDER BY 1, 2`,
    triggers: `SELECT tgrelid::regclass::text AS tbl, tgname, pg_get_triggerdef(oid) AS def
                 FROM pg_trigger
                WHERE NOT tgisinternal AND tgrelid::regclass::text IN ${tables} ORDER BY 1, 2`,
    functions: `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.proconfig::text AS config, md5(p.prosrc) AS body
                  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
    tablePrivileges: `SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
                       WHERE table_schema = 'public' AND table_name IN ${tables}
                         AND grantee IN ('capture_runtime','capture_readonly','PUBLIC') ORDER BY 1, 2, 3`,
    columnPrivileges: `SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges
                        WHERE table_schema = 'public' AND table_name IN ${tables}
                          AND grantee IN ('capture_runtime','capture_readonly','PUBLIC')
                          AND privilege_type = 'UPDATE' ORDER BY 1, 2, 3`,
  };
  const out: Record<string, unknown[]> = {};
  for (const [name, sqlText] of Object.entries(queries)) {
    out[name] = (await pool.query(sqlText)).rows;
  }
  return JSON.stringify(out, null, 1);
}
