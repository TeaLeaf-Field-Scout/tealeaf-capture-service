import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import {
  SCRATCH_DB,
  SCRATCH_LOCK_KEY,
  applyMigrations,
  claimRow,
  expectRule,
  fenceRow,
  imageRow,
  insertRow,
  journalTags,
  newObjectKey,
  newOwner,
  openPool,
  pendingRow,
  requireEnv,
  resetScratchSchema,
  schemaSnapshot,
  seedObservation,
  seedImageWithClaim,
  seedSubmission,
  sha256Of,
  urlForDatabase,
  whereParams,
  type Owner,
} from './support/capture-db';

/**
 * Backup and restore (acceptance item of the team database guide). pg_dump and pg_restore run INSIDE the existing
 * PostgreSQL container through `docker exec` (nothing is installed); the dump file is written to the OS temp folder,
 * never into the repository, and deleted afterwards. The scratch database is the subject: its schema is reset with
 * the existing reset helper and the dump is restored into it. Only the scratch database is touched.
 *
 * The container name comes from BACKUP_PG_CONTAINER (default: the local compose container). When docker or the
 * container is not reachable the suite skips with a clear message; the CI workflow sets the variable to its
 * service container.
 */
const CONTAINER = process.env.BACKUP_PG_CONTAINER ?? 'tealeaf-capture-postgres-1';

const containerReachable = (() => {
  if (process.env.RUN_INTEGRATION_TESTS !== 'true') return false;
  const probe = spawnSync('docker', ['exec', CONTAINER, 'pg_dump', '--version'], { encoding: 'utf8', timeout: 20_000 });
  if (probe.status === 0) return true;
  console.warn(
    `[backup-restore] SKIPPED: pg_dump is not reachable through "docker exec ${CONTAINER}" (${(probe.error?.message ?? probe.stderr ?? '').toString().trim()})`,
  );
  return false;
})();

const suite = containerReachable ? describe : describe.skip;

jest.setTimeout(120_000);

const TABLES = [
  'capture_generation_fence',
  'pending_submissions',
  'pending_images',
  'object_key_claims',
  'idempotency_entries',
  'observations',
  'observation_revisions',
  'observation_images',
  'quarantine_records',
];

suite('Capture B1.4 backup and restore (capture_migration_test_db, pg_dump and pg_restore in the container)', () => {
  let migrator: Pool;
  let lock: PoolClient;
  let dumpDir: string | undefined;

  beforeAll(async () => {
    migrator = await openPool(
      urlForDatabase(requireEnv('TEST_MIGRATOR_DATABASE_URL'), SCRATCH_DB),
      SCRATCH_DB,
      'capture_migrator',
    );
    lock = await migrator.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [SCRATCH_LOCK_KEY]);
  });
  afterAll(async () => {
    if (dumpDir) rmSync(dumpDir, { recursive: true, force: true });
    if (lock) {
      await lock.query('SELECT pg_advisory_unlock($1)', [SCRATCH_LOCK_KEY]).catch(() => undefined);
      lock.release();
    }
    await migrator?.end();
  });

  /** Synthetic rows in every B1 table: a finalized submission, a pending one with an image, an expired fence row. */
  const seedEverything = async () => {
    // 1. finalized: fence, pending, two validated images with claims, observation + revision 1, observation images
    const done: Owner = newOwner();
    await seedSubmission(migrator, done);
    const keys: Array<{ imageId: string; key: string }> = [];
    for (let i = 0; i < 2; i += 1) {
      const imageId = randomUUID();
      const key = await seedImageWithClaim(migrator, done, imageId);
      await migrator.query(`UPDATE pending_images SET status = 'validated', validated_at = now() WHERE client_image_id = $1`, [imageId]);
      keys.push({ imageId, key });
    }
    await migrator.query(`UPDATE object_key_claims SET finalized = true WHERE object_key = ANY($1)`, [keys.map((k) => k.key)]);
    const { observationId } = await seedObservation(migrator, done);
    for (const { imageId, key } of keys) {
      await insertRow(migrator, 'observation_images', {
        observation_id: observationId,
        user_id: done.userId,
        resource_type: done.resourceType,
        client_id: done.clientId,
        client_image_id: imageId,
        generation: 1,
        object_key: key,
        content_type: 'image/synthetic',
        size_bytes: 1000,
        sha256: sha256Of(`image-${imageId}`),
      });
    }
    await migrator.query(
      `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
      [...whereParams(done), observationId],
    );
    // 2. still pending, with a declared image
    const pending = newOwner();
    await seedSubmission(migrator, pending);
    await seedImageWithClaim(migrator, pending, randomUUID());
    // 3. an expired fence row (no pending row), 4. an idempotency entry, 5. a Capture photo quarantine record
    const expired = newOwner();
    await insertRow(migrator, 'capture_generation_fence', fenceRow(expired));
    await migrator.query(
      `UPDATE capture_generation_fence SET last_state = 'expired', expired_at = '2026-01-05T00:00:00Z' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
      whereParams(expired),
    );
    await insertRow(migrator, 'idempotency_entries', {
      user_id: done.userId, operation: 'finalize', idempotency_key: randomUUID(), fingerprint: sha256Of('backup'),
      state: 'reserved', owner_epoch: 1, lease_until: '2099-01-01T00:00:00Z', client_id: done.clientId, retain_until: '2099-01-15T00:00:00Z',
    });
    await insertRow(migrator, 'quarantine_records', {
      user_id: done.userId, client_id: done.clientId, sha256: sha256Of('quarantined'), generation: 1,
      quarantined_at: '2026-12-20T00:00:00Z', files_delete_after: '2027-01-19T00:00:00Z', record_delete_after: '2027-03-20T00:00:00Z',
    });
    return { done, observationId };
  };

  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of TABLES) out[table] = (await migrator.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    return out;
  };
  const maxBusinessIds = async () => ({
    observations: BigInt((await migrator.query('SELECT coalesce(max(business_id), 0)::bigint AS n FROM observations')).rows[0].n),
    revisions: BigInt((await migrator.query('SELECT coalesce(max(business_id), 0)::bigint AS n FROM observation_revisions')).rows[0].n),
    images: BigInt((await migrator.query('SELECT coalesce(max(business_id), 0)::bigint AS n FROM observation_images')).rows[0].n),
  });
  const migrationRows = async () =>
    (await migrator.query('SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  const catalog = async () => ({
    triggers: (await migrator.query(`SELECT tgrelid::regclass::text AS tbl, tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`)).rows,
    checks: (await migrator.query(`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'c' ORDER BY 1, 2`)).rows,
    foreignKeys: (await migrator.query(`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def, condeferrable, condeferred, convalidated FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'f' ORDER BY 1, 2`)).rows,
    indexes: (await migrator.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`)).rows,
    sequences: (await migrator.query(`SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1`)).rows,
  });

  it('dumps the migrated and seeded scratch database, restores it, and everything holds', async () => {
    // ---- before: migrate from empty and seed every B1 table -----------------------------------------------------
    await resetScratchSchema(migrator);
    await applyMigrations(migrator);
    const { done } = await seedEverything();
    const before = {
      counts: await counts(),
      maxIds: await maxBusinessIds(),
      snapshot: await schemaSnapshot(migrator),
      catalog: await catalog(),
      migrations: await migrationRows(),
    };
    for (const table of TABLES) expect(before.counts[table]).toBeGreaterThan(0); // every B1 table holds a synthetic row
    expect(before.migrations).toHaveLength(journalTags().length);

    // ---- dump (custom format) through docker exec, to the OS temp folder ----------------------------------------
    dumpDir = mkdtempSync(join(tmpdir(), 'capture-b1-backup-'));
    const dumpFile = join(dumpDir, 'scratch.dump');
    const dump = spawnSync(
      'docker',
      ['exec', CONTAINER, 'pg_dump', '--username=capture_admin', `--dbname=${SCRATCH_DB}`, '--format=custom', '--no-password'],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    expect(dump.status).toBe(0);
    writeFileSync(dumpFile, dump.stdout);
    expect(statSync(dumpFile).size).toBeGreaterThan(1000);

    // ---- restore into the same scratch database after the existing reset helper -----------------------------------
    await resetScratchSchema(migrator);
    const gone = await migrator.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`);
    expect(gone.rows[0].n).toBe(0);
    const restore = spawnSync(
      'docker',
      ['exec', '-i', CONTAINER, 'pg_restore', '--username=capture_admin', `--dbname=${SCRATCH_DB}`, '--clean', '--if-exists', '--exit-on-error', '--no-password'],
      { input: readFileSync(dumpFile), maxBuffer: 64 * 1024 * 1024 },
    );
    const restoreMessage = (restore.stderr ?? Buffer.from('')).toString().slice(0, 2000);
    expect({ status: restore.status, message: restoreMessage }).toEqual({ status: 0, message: '' });

    // ---- after: counts, catalog, snapshot, migrations ------------------------------------------------------------
    expect(await counts()).toEqual(before.counts);
    expect(await catalog()).toEqual(before.catalog);
    expect(await schemaSnapshot(migrator)).toBe(before.snapshot); // columns, constraints, indexes, triggers, function bodies, owners, privileges
    expect(await migrationRows()).toEqual(before.migrations);

    // ---- the rules still refuse after the restore ---------------------------------------------------------------
    const obs = (await migrator.query('SELECT id, current_revision_id FROM observations LIMIT 1')).rows[0];
    await expectRule(migrator.query(`UPDATE observation_revisions SET snapshot = '{}'::jsonb WHERE id = $1`, [obs.current_revision_id]), 'revision_append_only');
    await expectRule(migrator.query(`UPDATE observations SET notes = 'x' WHERE id = $1`, [obs.id]), 'observation_immutable');
    await expectRule(migrator.query('DELETE FROM capture_generation_fence WHERE user_id = $1', [done.userId]), 'fence_delete_forbidden');
    await expectRule(migrator.query(`UPDATE capture_generation_fence SET generation = 2 WHERE user_id = $1`, [done.userId]), 'fence_finalized_immutable');
    await expectRule(migrator.query('DELETE FROM quarantine_records WHERE user_id = $1', [done.userId]), 'quarantine_record_delete_before_retention');
    await expectRule(migrator.query('UPDATE object_key_claims SET reappeared = 5 WHERE finalized = true'), 'claim_finalized_immutable');
    await expect(
      migrator.query(`UPDATE observation_images SET size_bytes = 5 WHERE user_id = $1`, [done.userId]),
    ).rejects.toThrow(/capture_rule:observation_image_immutable/);
    // checks and foreign keys still bite
    await expect(insertRow(migrator, 'observations', { id: randomUUID() })).rejects.toMatchObject({ code: '23502' });
    // the deferred foreign key from a pending row to the fence still refuses at commit
    await expect(insertRow(migrator, 'pending_submissions', pendingRow(newOwner()))).rejects.toMatchObject({ code: '23503' });
    // a claim for another owner's image cannot be attached (composite foreign key survived)
    const claimOwner = newOwner();
    await seedSubmission(migrator, claimOwner);
    const imageId = randomUUID();
    const key = newObjectKey();
    await insertRow(migrator, 'object_key_claims', claimRow(done, randomUUID(), key));
    await expect(insertRow(migrator, 'pending_images', imageRow(claimOwner, imageId, { object_key: key }))).rejects.toMatchObject({ code: expect.stringMatching(/^(23503|23505)$/) });

    // ---- sequences continue above the highest stored business id ------------------------------------------------
    const fresh = newOwner();
    await insertRow(migrator, 'capture_generation_fence', fenceRow(fresh));
    await seedObservation(migrator, fresh);
    const after = await maxBusinessIds();
    expect(after.observations > before.maxIds.observations).toBe(true);
    expect(after.revisions > before.maxIds.revisions).toBe(true);
    const nextImage = (await migrator.query(`SELECT nextval('observation_images_business_id_seq')::bigint AS n`)).rows[0].n;
    expect(BigInt(nextImage) > before.maxIds.images).toBe(true);

    // ---- the dump file is deleted ------------------------------------------------------------------------------
    rmSync(dumpDir, { recursive: true, force: true });
    expect(() => statSync(dumpFile)).toThrow();
    dumpDir = undefined;
  });
});
