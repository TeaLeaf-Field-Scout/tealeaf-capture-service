import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  SCRATCH_DB,
  applyMigrations,
  applyMigrationsUpTo,
  claimRow,
  countRows,
  fenceRow,
  imageRow,
  insertRow,
  integrationEnabled,
  journalTags,
  newObjectKey,
  newOwner,
  openPool,
  pendingRow,
  requireEnv,
  schemaSnapshot,
  SCRATCH_LOCK_KEY,
  resetScratchSchema,
  seedObservation,
  sha256Of,
  urlForDatabase,
} from './support/capture-db';

const suite = integrationEnabled ? describe : describe.skip;

/** The last migration of slice B1.1. Later slices add their own constants and extend the upgrade test. */
const B1_1_HEAD = '0006_b1_1_expired_at_rules_and_grants'; // head of the merged B1.1 (upgrade starting point for B1.2)
const B1_3_HEAD = '0012_b1_3_privileges'; // head of the merged B1.3 (upgrade starting point for B1.4)
const B1_2_HEAD = '0009_b1_2_idempotency_triggers_and_grants'; // head of the merged B1.2 (upgrade starting point for B1.3)
const B1_1_FIRST_HEAD = '0003_b1_1_privileges'; // the first B1.1 pull request, before the follow-up migrations
const B1_1_TAGS = [
  '0000_flowery_mariko_yashida',
  '0001_b1_1_tables',
  '0002_b1_1_triggers',
  B1_1_FIRST_HEAD,
  '0004_b1_1_quarantined_to_expired',
  '0005_b1_1_fence_expired_at_and_location',
  B1_1_HEAD,
  '0007_b1_1_expired_at_is_expiry_time',
  '0008_b1_2_idempotency_entries',
  B1_2_HEAD,
  '0010_b1_3_observations',
  '0011_b1_3_triggers',
  B1_3_HEAD,
  '0013_b1_4_quarantine_records',
  '0014_b1_4_quarantine_triggers_and_privileges',
];

/**
 * Migrations run as capture_migrator against capture_migration_test_db, an empty scratch database
 * whose schema is reset at the start of every test. Never against capture_db or capture_test_db.
 */
jest.setTimeout(30_000);

suite('Capture migrations (capture_migration_test_db)', () => {
  let migrator: Pool;
  let lock: PoolClient | undefined;

  beforeAll(async () => {
    migrator = await openPool(
      urlForDatabase(requireEnv('TEST_MIGRATOR_DATABASE_URL'), SCRATCH_DB),
      SCRATCH_DB,
      'capture_migrator',
    );
    // The scratch database is shared state: every test resets its schema. A second integration run
    // started at the same time (two terminals, CI plus a local run) would reset it under this one, so
    // each run holds a session advisory lock for the whole suite and a second run waits its turn.
    lock = await migrator.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [SCRATCH_LOCK_KEY]);
  });

  afterAll(async () => {
    if (lock) {
      await lock.query('SELECT pg_advisory_unlock($1)', [SCRATCH_LOCK_KEY]).catch(() => undefined);
      lock.release();
    }
    await migrator?.end();
  });

  const reset = () => resetScratchSchema(migrator);
  const appliedCount = async () =>
    (await migrator.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n as number;

  beforeEach(reset);

  it('keeps the B1.1 migration history in order (forward-only: nothing is rewritten)', () => {
    expect(journalTags().slice(0, B1_1_TAGS.length)).toEqual(B1_1_TAGS);
  });

  it('applies cleanly from an empty database', async () => {
    await applyMigrations(migrator);
    expect(await appliedCount()).toBe(journalTags().length);
    const { rows } = await migrator.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
    );
    expect(rows.map((r) => r.tablename)).toEqual([
      'capture_generation_fence',
      'fixture_healthcheck',
      'idempotency_entries',
      'object_key_claims',
      'observation_images',
      'observation_revisions',
      'observations',
      'pending_images',
      'pending_submissions',
      'quarantine_records',
    ]);
  });

  it('applying the migrations a second time makes no change and no error', async () => {
    await applyMigrations(migrator);
    const before = await schemaSnapshot(migrator);
    const countBefore = await appliedCount();
    await expect(applyMigrations(migrator)).resolves.toBeUndefined();
    expect(await appliedCount()).toBe(countBefore);
    expect(await schemaSnapshot(migrator)).toBe(before);
  });

  it('creates the tables, deferrable foreign keys, triggers and indexes the design lists', async () => {
    await applyMigrations(migrator);
    const { rows: fks } = await migrator.query(
      `SELECT conname, condeferrable, condeferred, confdeltype FROM pg_constraint
        WHERE contype = 'f' AND connamespace = 'public'::regnamespace ORDER BY conname`,
    );
    const byName = (a: { conname: string }, b: { conname: string }) => a.conname.localeCompare(b.conname);
    expect([...fks].sort(byName)).toEqual(
      [
        { conname: 'capture_generation_fence_observation_fk', condeferrable: false, condeferred: false, confdeltype: 'a' },
        { conname: 'observation_images_claim_fk', condeferrable: false, condeferred: false, confdeltype: 'a' },
        { conname: 'observation_images_observation_fk', condeferrable: false, condeferred: false, confdeltype: 'a' },
        { conname: 'observation_revisions_observation_fk', condeferrable: false, condeferred: false, confdeltype: 'a' },
        { conname: 'observations_current_revision_fk', condeferrable: true, condeferred: true, confdeltype: 'a' },
        { conname: 'observations_fence_scope_fk', condeferrable: false, condeferred: false, confdeltype: 'a' },
        { conname: 'pending_images_claim_fk', condeferrable: false, condeferred: false, confdeltype: 'a' },
        { conname: 'pending_images_pending_fk', condeferrable: true, condeferred: true, confdeltype: 'c' },
        { conname: 'pending_submissions_fence_fk', condeferrable: true, condeferred: true, confdeltype: 'a' },
      ].sort(byName),
    );
    const { rows: triggers } = await migrator.query(
      `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text <> 'fixture_healthcheck' ORDER BY 1`,
    );
    expect(triggers.map((t) => t.tgname as string).sort()).toEqual([
      'capture_generation_fence_a_before_insert',
      'capture_generation_fence_b_before_update',
      'capture_generation_fence_c_no_delete',
      'capture_generation_fence_d_no_truncate',
      'idempotency_entries_a_before_insert',
      'idempotency_entries_b_before_update',
      'idempotency_entries_c_before_delete',
      'idempotency_entries_d_no_truncate',
      'object_key_claims_a_before_insert',
      'object_key_claims_b_before_update',
      'object_key_claims_c_before_delete',
      'observation_images_a_before_insert',
      'observation_images_b_no_update',
      'observation_images_c_no_delete',
      'observation_images_d_no_truncate',
      'observation_revisions_a_before_insert',
      'observation_revisions_b_no_update',
      'observation_revisions_c_no_delete',
      'observation_revisions_d_no_truncate',
      'observations_a_before_insert',
      'observations_b_before_update',
      'observations_c_no_delete',
      'observations_d_no_truncate',
      'observations_pointer_ct',
      'pending_images_a_before_insert',
      'pending_images_b_before_update',
      'pending_images_discard_claim_ct',
      'pending_images_manifest_ct',
      'pending_submissions_a_before_insert',
      'pending_submissions_b_before_update',
      'pending_submissions_manifest_ct',
      'quarantine_records_a_no_update',
      'quarantine_records_b_before_delete',
      'quarantine_records_c_no_truncate',
    ]);
    const { rows: deferrableTriggers } = await migrator.query(
      `SELECT tgname FROM pg_trigger WHERE tgconstraint <> 0 AND tgdeferrable AND tginitdeferred
          AND tgname LIKE '%\\_ct' ORDER BY 1`,
    );
    expect(deferrableTriggers.map((t) => t.tgname as string).sort()).toEqual([
      'observations_pointer_ct',
      'pending_images_discard_claim_ct',
      'pending_images_manifest_ct',
      'pending_submissions_manifest_ct',
    ]);
    const { rows: indexes } = await migrator.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
          AND indexname IN ('pending_submissions_expires_at_idx', 'object_key_claims_deletion_idx') ORDER BY 1`,
    );
    expect(indexes.map((i) => i.indexname)).toEqual(['object_key_claims_deletion_idx', 'pending_submissions_expires_at_idx']);
  });

  it('matches the design column list (schema equals design)', async () => {
    await applyMigrations(migrator);
    const columns = async (table: string) =>
      (
        await migrator.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
          [table],
        )
      ).rows.map((r) => r.column_name as string);
    const sorted = (list: string[]) => [...list].sort();
    expect(await columns('capture_generation_fence')).toEqual(
      sorted([
        'user_id', 'resource_type', 'client_id', 'generation', 'last_state', 'estate_id', 'division_id',
        'last_submission_version', 'last_manifest_version', 'observation_id', 'expired_at', 'created_at', 'updated_at',
      ]),
    );
    expect(await columns('pending_submissions')).toEqual(
      sorted([
        'user_id', 'resource_type', 'client_id', 'generation', 'state', 'submission_version', 'manifest_version',
        'captured_at', 'captured_at_utc_offset_minutes', 'latitude', 'longitude', 'location_accuracy_meters', 'location_source', 'catalog_version', 'suspected_disease_id', 'severity',
        'symptom_ids', 'details', 'notes', 'expires_at', 'last_activity_at', 'quarantined_at', 'created_at', 'updated_at',
      ]),
    );
    expect(await columns('pending_images')).toEqual(
      sorted([
        'user_id', 'resource_type', 'client_id', 'client_image_id', 'generation', 'manifest_version', 'status',
        'content_type', 'size_bytes', 'sha256', 'object_key', 'validated_at', 'created_at', 'updated_at',
      ]),
    );
    expect(await columns('object_key_claims')).toEqual(
      sorted([
        'object_key', 'user_id', 'resource_type', 'client_id', 'client_image_id', 'generation', 'kind',
        'finalized', 'reappeared', 'confirmed_absent', 'created_at', 'updated_at',
      ]),
    );
    expect(await columns('idempotency_entries')).toEqual(
      sorted([
        'user_id', 'operation', 'idempotency_key', 'fingerprint', 'state', 'owner_epoch', 'lease_until', 'client_id',
        'stored_status', 'stored_body', 'resulting_generation', 'resulting_submission_version',
        'resulting_manifest_version', 'retain_until', 'created_at',
      ]),
    );
    expect(await columns('quarantine_records')).toEqual(
      sorted(['user_id', 'client_id', 'sha256', 'generation', 'quarantined_at', 'files_delete_after', 'record_delete_after']),
    );
    expect(await columns('observations')).toEqual(
      sorted([
        'id', 'business_id', 'user_id', 'resource_type', 'client_id', 'estate_id', 'division_id', 'state',
        'current_revision_id', 'revision_number',
        'captured_at', 'captured_at_utc_offset_minutes', 'latitude', 'longitude', 'location_accuracy_meters', 'location_source', 'catalog_version', 'suspected_disease_id', 'severity',
        'symptom_ids', 'details', 'notes', 'submitted_at', 'created_at',
      ]),
    );
    expect(await columns('observation_revisions')).toEqual(
      sorted(['id', 'business_id', 'observation_id', 'revision_number', 'applied_at', 'snapshot']),
    );
    expect(await columns('observation_images')).toEqual(
      sorted([
        'id', 'business_id', 'observation_id', 'user_id', 'resource_type', 'client_id', 'client_image_id', 'generation',
        'object_key', 'content_type', 'size_bytes', 'sha256', 'created_at',
      ]),
    );
    // observation_id now has its foreign key (B1.3), composite with the owner
    const { rows } = await migrator.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'capture_generation_fence_observation_fk'`,
    );
    expect(rows[0].def).toContain('REFERENCES observations(user_id, resource_type, client_id, id)');
    // the typed metadata of observations equals pending_submissions (same names, types, nullability)
    const { rows: diff } = await migrator.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'observations'
          AND column_name IN ('captured_at','captured_at_utc_offset_minutes','latitude','longitude','location_accuracy_meters','location_source','catalog_version','suspected_disease_id','severity','symptom_ids','details','notes')
       EXCEPT
       SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'pending_submissions'`,
    );
    expect(diff).toEqual([]);
  });

  describe('upgrade path (B1.1 first, then the later migrations on top)', () => {
    const seedB1_1Rows = async () => {
      const o = newOwner();
      const imageId = randomUUID();
      const key = newObjectKey();
      await insertRow(migrator, 'capture_generation_fence', fenceRow(o));
      await insertRow(migrator, 'pending_submissions', pendingRow(o));
      await insertRow(migrator, 'object_key_claims', claimRow(o, imageId, key));
      await insertRow(migrator, 'pending_images', imageRow(o, imageId, { object_key: key }));
      return o;
    };

    it('keeps existing B1.1 data and ends with the same schema as a fresh apply', async () => {
      await applyMigrationsUpTo(migrator, B1_1_HEAD);
      expect(await appliedCount()).toBe(journalTags().indexOf(B1_1_HEAD) + 1);
      const o = await seedB1_1Rows();

      // B1.2 and later slices land here: they must apply on top without touching B1.1 data.
      await applyMigrations(migrator);
      expect(await appliedCount()).toBe(journalTags().length);
      for (const table of ['capture_generation_fence', 'pending_submissions', 'pending_images']) {
        expect(await countRows(migrator, table, o)).toBe(1);
      }
      const upgraded = await schemaSnapshot(migrator);

      await reset();
      await applyMigrations(migrator);
      expect(await schemaSnapshot(migrator)).toBe(upgraded);
    });

    it('upgrades from the first B1.1 head with existing fence rows and claims, which keep their data', async () => {
      await applyMigrationsUpTo(migrator, B1_1_FIRST_HEAD);
      const o = newOwner();
      await insertRow(migrator, 'capture_generation_fence', fenceRow(o));
      await applyMigrations(migrator);
      expect(await countRows(migrator, 'capture_generation_fence', o)).toBe(1);
      const { rows } = await migrator.query('SELECT expired_at FROM capture_generation_fence');
      expect(rows[0].expired_at).toBeNull();
    });

    it('upgrades from the merged B1.1 head (0006) with existing rows in all four tables to the B1.2 head', async () => {
      await applyMigrationsUpTo(migrator, B1_1_HEAD);
      const o = await seedB1_1Rows();
      // an expired fence row WITHOUT expired_at, as left behind before migration 0007: it must survive it
      const legacy = newOwner();
      await insertRow(migrator, 'capture_generation_fence', fenceRow(legacy));
      await migrator.query(
        `UPDATE capture_generation_fence SET last_state = 'expired' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        [legacy.userId, legacy.resourceType, legacy.clientId],
      );

      await applyMigrations(migrator);
      expect(await appliedCount()).toBe(journalTags().length);
      for (const table of ['capture_generation_fence', 'pending_submissions', 'pending_images']) {
        expect(await countRows(migrator, table, o)).toBe(1);
      }
      // the violating legacy row made the new CHECK NOT VALID: it was not validated, and it still binds new writes
      const { rows } = await migrator.query(
        `SELECT convalidated FROM pg_constraint WHERE conname = 'capture_generation_fence_expired_at_required_ck'`,
      );
      expect(rows).toEqual([{ convalidated: false }]);
      await expect(
        migrator.query(`UPDATE capture_generation_fence SET last_state = 'expired' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`, [o.userId, o.resourceType, o.clientId]),
      ).rejects.toMatchObject({ code: '23514' });
      // the new table works on top of the upgraded data
      await insertRow(migrator, 'idempotency_entries', {
        user_id: o.userId,
        operation: 'create',
        idempotency_key: randomUUID(),
        fingerprint: sha256Of('upgrade'),
        state: 'reserved',
        owner_epoch: 1,
        lease_until: '2099-01-01T00:00:00Z',
        client_id: o.clientId,
        retain_until: '2099-01-15T00:00:00Z',
      });
    });

    it('upgrades from the B1.2 head with existing rows (including finalized-looking fence rows) to the B1.3 head', async () => {
      await applyMigrationsUpTo(migrator, B1_2_HEAD);
      expect(await appliedCount()).toBe(journalTags().indexOf(B1_2_HEAD) + 1);
      const o = await seedB1_1Rows();
      const idemKey = randomUUID();
      await insertRow(migrator, 'idempotency_entries', {
        user_id: o.userId, operation: 'create', idempotency_key: idemKey, fingerprint: sha256Of('b13'), state: 'reserved',
        owner_epoch: 1, lease_until: '2099-01-01T00:00:00Z', client_id: o.clientId, retain_until: '2099-01-15T00:00:00Z',
      });
      // a finalized-looking fence row whose observation_id points at no observation (only a B1.2 database can hold one)
      const legacy = newOwner();
      await insertRow(migrator, 'capture_generation_fence', fenceRow(legacy));
      await migrator.query(
        `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        [legacy.userId, legacy.resourceType, legacy.clientId, randomUUID()],
      );

      await applyMigrations(migrator);
      expect(await appliedCount()).toBe(journalTags().length);
      // nothing existing was deleted or rewritten
      for (const table of ['capture_generation_fence', 'pending_submissions', 'pending_images', 'object_key_claims']) {
        expect(await countRows(migrator, table, o)).toBe(1);
      }
      expect(await countRows(migrator, 'capture_generation_fence', legacy)).toBe(1);
      expect((await migrator.query('SELECT count(*)::int AS n FROM idempotency_entries')).rows[0].n).toBe(1);
      // the legacy row made the new foreign key NOT VALID: unvalidated, but it binds every new and updated row
      const { rows } = await migrator.query(
        `SELECT convalidated FROM pg_constraint WHERE conname = 'capture_generation_fence_observation_fk'`,
      );
      expect(rows).toEqual([{ convalidated: false }]);
      const fresh = newOwner();
      await insertRow(migrator, 'capture_generation_fence', fenceRow(fresh));
      await expect(
        migrator.query(
          `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4
            WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          [fresh.userId, fresh.resourceType, fresh.clientId, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      // the new tables work on top of the upgraded data
      await seedObservation(migrator, o);
      // and the schema equals a fresh apply, apart from the (data dependent) NOT VALID flag
      const upgraded = (await schemaSnapshot(migrator)).replace(/ NOT VALID/g, '');
      await reset();
      await applyMigrations(migrator);
      expect((await schemaSnapshot(migrator)).replace(/ NOT VALID/g, '')).toBe(upgraded);
    });

    it('upgrades from the B1.3 head with existing observations to the B1.4 head (index fixed, quarantine added)', async () => {
      await applyMigrationsUpTo(migrator, B1_3_HEAD);
      expect(await appliedCount()).toBe(journalTags().indexOf(B1_3_HEAD) + 1);
      const o = newOwner();
      await insertRow(migrator, 'capture_generation_fence', fenceRow(o));
      const ids = await seedObservation(migrator, o);
      await migrator.query(
        `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        [o.userId, o.resourceType, o.clientId, ids.observationId],
      );
      const before = (await migrator.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'observations_user_submitted_idx'`)).rows[0].indexdef;
      expect(before).toContain('DESC NULLS LAST');

      await applyMigrations(migrator);
      expect(await appliedCount()).toBe(journalTags().length);
      expect(await countRows(migrator, 'observations', o)).toBe(1);
      expect(await countRows(migrator, 'capture_generation_fence', o)).toBe(1);
      const after = (await migrator.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'observations_user_submitted_idx'`)).rows[0].indexdef;
      expect(after).toContain('(user_id, submitted_at DESC, id)');
      expect(after).not.toContain('NULLS');
      const upgraded = await schemaSnapshot(migrator);
      await reset();
      await applyMigrations(migrator);
      expect(await schemaSnapshot(migrator)).toBe(upgraded);
    });

    it('a fresh database gets the fence -> observations foreign key fully validated', async () => {
      await applyMigrations(migrator);
      const { rows } = await migrator.query(
        `SELECT convalidated FROM pg_constraint WHERE conname = 'capture_generation_fence_observation_fk'`,
      );
      expect(rows).toEqual([{ convalidated: true }]);
    });

    it('a fresh database gets the expired_at CHECK fully validated', async () => {
      await applyMigrations(migrator);
      const { rows } = await migrator.query(
        `SELECT convalidated FROM pg_constraint WHERE conname = 'capture_generation_fence_expired_at_required_ck'`,
      );
      expect(rows).toEqual([{ convalidated: true }]);
    });

    it('applies the head again without error after the upgrade', async () => {
      await applyMigrationsUpTo(migrator, B1_1_HEAD);
      await applyMigrations(migrator);
      await expect(applyMigrations(migrator)).resolves.toBeUndefined();
    });
  });
});
