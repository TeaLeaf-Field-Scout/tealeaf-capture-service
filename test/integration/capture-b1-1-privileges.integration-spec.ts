import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  SCRATCH_DB,
  TEST_DB,
  applyMigrations,
  cleanPending,
  claimRow,
  countRows,
  expectCode,
  fenceOf,
  fenceRow,
  imageRow,
  inTx,
  insertRow,
  pendingRow,
  integrationEnabled,
  newObjectKey,
  newOwner,
  openPool,
  requireEnv,
  seedImageWithClaim,
  seedSubmission,
  urlForDatabase,
  whereParams,
} from './support/capture-db';

const suite = integrationEnabled ? describe : describe.skip;

const TABLES = ['capture_generation_fence', 'pending_submissions', 'pending_images', 'object_key_claims'];

/** Every statement below runs AS THE APPLICATION ROLE (capture_runtime). */
jest.setTimeout(30_000);

suite('Capture B1.1 privileges (application role capture_runtime)', () => {
  let runtime: Pool;
  let migrator: Pool;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });

  afterAll(async () => {
    if (runtime) {
      await cleanPending(runtime);
      await runtime.end();
    }
    await migrator?.end();
  });

  it('is not a superuser and has none of the powerful role attributes', async () => {
    const { rows } = await runtime.query(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
    });
  });

  describe('forbidden statements', () => {
    it.each([
      ['CREATE TABLE', 'CREATE TABLE should_not_exist (id int)'],
      ['CREATE TABLE in a new schema', 'CREATE SCHEMA should_not_exist'],
      ['CREATE FUNCTION', 'CREATE FUNCTION public.should_not_exist() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$'],
      ['ALTER TABLE ADD COLUMN', 'ALTER TABLE capture_generation_fence ADD COLUMN x int'],
      ['ALTER TABLE DROP CONSTRAINT', 'ALTER TABLE pending_images DROP CONSTRAINT pending_images_pending_fk'],
      ['DROP TABLE', 'DROP TABLE pending_submissions'],
      ['DROP TRIGGER', 'DROP TRIGGER capture_generation_fence_c_no_delete ON capture_generation_fence'],
      ['CREATE TRIGGER', 'CREATE TRIGGER x BEFORE INSERT ON pending_images FOR EACH ROW EXECUTE FUNCTION public.capture_image_before_insert()'],
      ['CREATE INDEX', 'CREATE INDEX should_not_exist ON pending_images (status)'],
      ['DROP FUNCTION', 'DROP FUNCTION public.capture_fence_forbid_delete()'],
    ])('no DDL: %s', async (_label, statement) => {
      await expectCode(runtime.query(statement), '42501');
    });

    it.each(TABLES)('no TRUNCATE on %s', async (table) => {
      await expectCode(runtime.query(`TRUNCATE ${table}`), '42501');
    });

    it.each(TABLES)('cannot disable or enable triggers on %s', async (table) => {
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} ENABLE TRIGGER ALL`), '42501');
    });

    it('cannot change session_replication_role (the trigger bypass)', async () => {
      await expectCode(runtime.query(`SET session_replication_role = replica`), '42501');
      await expectCode(runtime.query(`SET LOCAL session_replication_role = replica`), '42501');
      await expectCode(runtime.query(`SELECT set_config('session_replication_role', 'replica', false)`), '42501');
      const { rows } = await runtime.query('SHOW session_replication_role');
      expect(rows[0].session_replication_role).toBe('origin');
    });

    it('cannot change its own role attributes or take another role', async () => {
      await expectCode(runtime.query('ALTER ROLE capture_runtime SUPERUSER'), '42501');
      await expectCode(runtime.query('SET ROLE capture_migrator'), '42501');
    });

    it('no DELETE on the fence, whatever the state', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(
        runtime.query('DELETE FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(o)),
        '42501',
      );
      await expectCode(runtime.query('DELETE FROM capture_generation_fence'), '42501');
    });

    it('no DELETE on claims (finalized or not): removal belongs to the cleanup worker (B5)', async () => {
      const key = newObjectKey();
      await insertRow(runtime, 'object_key_claims', claimRow(newOwner(), randomUUID(), key));
      await expectCode(runtime.query('DELETE FROM object_key_claims WHERE object_key = $1', [key]), '42501');
    });

    it.each<[string, string, unknown[]]>([
      ['fence estate_id', 'UPDATE capture_generation_fence SET estate_id = $1', ['5b1c3f0a-2d4e-4b6a-8c7d-9e0f1a2b3c4d']],
      ['fence division_id', 'UPDATE capture_generation_fence SET division_id = $1', ['5b1c3f0a-2d4e-4b6a-8c7d-9e0f1a2b3c4d']],
      ['fence client_id', 'UPDATE capture_generation_fence SET client_id = $1', [randomUUID()]],
      ['fence created_at', 'UPDATE capture_generation_fence SET created_at = now() WHERE $1::int = 1', [1]],
      ['pending generation', 'UPDATE pending_submissions SET generation = 2 WHERE $1::int = 1', [1]],
      ['pending user_id', 'UPDATE pending_submissions SET user_id = $1', ['someone']],
      ['image size_bytes', 'UPDATE pending_images SET size_bytes = 1 WHERE $1::int = 1', [1]],
      ['image sha256', 'UPDATE pending_images SET sha256 = $1', ['0'.repeat(64)]],
      ['image content_type', 'UPDATE pending_images SET content_type = $1', ['x']],
      ['image generation', 'UPDATE pending_images SET generation = 2 WHERE $1::int = 1', [1]],
      ['claim user_id', 'UPDATE object_key_claims SET user_id = $1', ['someone']],
      ['claim generation', 'UPDATE object_key_claims SET generation = 2 WHERE $1::int = 1', [1]],
      ['claim object_key', 'UPDATE object_key_claims SET object_key = $1', ['x']],
    ])('column-level grants: no UPDATE of %s', async (_label, statement, params) => {
      await expectCode(runtime.query(statement, params), '42501');
    });

    it('cannot reach another database', async () => {
      for (const database of ['postgres', 'template1', SCRATCH_DB]) {
        const pool = new Pool({ connectionString: urlForDatabase(requireEnv('TEST_DATABASE_URL'), database), max: 1 });
        pool.on('error', () => undefined);
        try {
          await expect(pool.query('SELECT 1')).rejects.toMatchObject({ code: '42501' });
        } finally {
          await pool.end();
        }
      }
      // PostgreSQL has no cross-database query: a table of another database cannot be named.
      await expectCode(runtime.query('SELECT * FROM capture_db.public.pending_submissions'), '0A000');
    });

    it('PUBLIC has no CONNECT on the databases of this server and no privileges on the Capture tables', async () => {
      const { rows } = await runtime.query(
        `SELECT d.datname FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
          WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT'
            AND d.datname IN ('postgres', 'template1', 'capture_db', 'capture_test_db', 'capture_migration_test_db')`,
      );
      expect(rows).toEqual([]);
      const { rows: grants } = await runtime.query(
        `SELECT table_name, privilege_type FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND grantee = 'PUBLIC'`,
      );
      expect(grants).toEqual([]);
    });
  });

  describe('allowed statements still work', () => {
    it('insert, select, column-level update and delete of pending rows and images', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      const imageId = randomUUID();
      const key = await seedImageWithClaim(runtime, o, imageId);

      // fence: allowed columns
      await runtime.query(
        `UPDATE capture_generation_fence SET last_submission_version = 2, updated_at = now()
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        whereParams(o),
      );
      expect((await fenceOf(runtime, o)).last_submission_version).toBe(2);

      // pending: metadata and state columns
      await runtime.query(
        `UPDATE pending_submissions SET submission_version = 2, notes = 'synthetic', last_activity_at = now(), updated_at = now()
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        whereParams(o),
      );
      // image: status, object_key, validated_at
      await runtime.query(
        `UPDATE pending_images SET status = 'validated', validated_at = now(), updated_at = now()
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
        [o.userId, o.resourceType, o.clientId, imageId],
      );
      // claim: kind, finalized
      await runtime.query(`UPDATE object_key_claims SET finalized = true, updated_at = now() WHERE object_key = $1`, [key]);
      expect((await runtime.query('SELECT finalized FROM object_key_claims WHERE object_key = $1', [key])).rows[0].finalized).toBe(true);

      // delete of the pending row cascades to its images
      await runtime.query(
        'DELETE FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
        whereParams(o),
      );
      expect(await countRows(runtime, 'pending_submissions', o)).toBe(0);
      expect(await countRows(runtime, 'pending_images', o)).toBe(0);
    });

    it('updates the new columns: fence expired_at (sweep, then restart) and the location, accuracy and offset columns (replace)', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      const key = whereParams(o);
      // expiry sweep: the fence first, then the pending row, in one transaction
      await inTx(runtime, async (c) => {
        await c.query(
          `UPDATE capture_generation_fence SET last_state = 'expired', expired_at = now() WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          key,
        );
        await c.query('DELETE FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', key);
      });
      expect((await fenceOf(runtime, o)).expired_at).toBeInstanceOf(Date);
      // restart: clears expired_at
      await inTx(runtime, async (c) => {
        await c.query(
          `UPDATE capture_generation_fence SET generation = 2, last_state = 'evidence_pending', expired_at = NULL WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          key,
        );
        await insertRow(c, 'pending_submissions', pendingRow(o, { generation: 2 }));
      });
      expect((await fenceOf(runtime, o)).expired_at).toBeNull();
      // replace: rewrites the location, accuracy and offset
      await runtime.query(
        `UPDATE pending_submissions SET location_accuracy_meters = 1, location_source = 'device', captured_at_utc_offset_minutes = 60, latitude = 3, longitude = 4
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        key,
      );
      const { rows } = await runtime.query(
        'SELECT captured_at_utc_offset_minutes AS m FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
        key,
      );
      expect(rows[0].m).toBe(60);
    });

    it('deletes a pending image on its own', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      const imageId = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(o, imageId));
      await runtime.query('DELETE FROM pending_images WHERE client_image_id = $1 AND user_id = $2', [imageId, o.userId]);
      expect(await countRows(runtime, 'pending_images', o)).toBe(0);
    });

    it('keeps the fixture table access it had before B1.1', async () => {
      const { rows } = await runtime.query(`SELECT 1 FROM fixture_healthcheck LIMIT 1`);
      expect(Array.isArray(rows)).toBe(true);
    });
  });

  describe('catalog checks (privileges, ownership, jsonb)', () => {
    it('the application role holds exactly the intended table privileges', async () => {
      const { rows } = await migrator.query(
        `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
           FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND grantee = 'capture_runtime' AND table_name = ANY($1)
          GROUP BY table_name ORDER BY table_name`,
        [TABLES],
      );
      expect(rows).toEqual([
        { table_name: 'capture_generation_fence', privileges: 'INSERT,SELECT' },
        { table_name: 'object_key_claims', privileges: 'INSERT,SELECT' },
        { table_name: 'pending_images', privileges: 'DELETE,INSERT,SELECT' },
        { table_name: 'pending_submissions', privileges: 'DELETE,INSERT,SELECT' },
      ]);
    });

    it('the read-only role has SELECT only', async () => {
      const { rows } = await migrator.query(
        `SELECT DISTINCT privilege_type FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND grantee = 'capture_readonly' AND table_name = ANY($1)`,
        [TABLES],
      );
      expect(rows).toEqual([{ privilege_type: 'SELECT' }]);
      const { rows: login } = await migrator.query(
        `SELECT rolcanlogin, rolsuper FROM pg_roles WHERE rolname = 'capture_readonly'`,
      );
      expect(login[0]).toEqual({ rolcanlogin: false, rolsuper: false });
    });

    it('tables and trigger functions are owned by the migration role; functions pin their search_path', async () => {
      const { rows: tables } = await migrator.query(
        `SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
        [TABLES],
      );
      expect(tables).toEqual([{ tableowner: 'capture_migrator' }]);
      const { rows: functions } = await migrator.query(
        `SELECT proname, pg_get_userbyid(proowner) AS owner, proconfig::text AS config
           FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'capture\\_%' ORDER BY 1`,
      );
      expect(functions.length).toBeGreaterThanOrEqual(15);
      for (const fn of functions) {
        expect(fn.owner).toBe('capture_migrator');
        expect(fn.config).toContain('search_path=pg_catalog, public');
      }
    });

    it('jsonb is allowed only in the listed columns (opaque payloads and snapshots)', async () => {
      const { rows } = await migrator.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND data_type = 'jsonb' ORDER BY 1, 2`,
      );
      expect(rows).toEqual([
        { table_name: 'idempotency_entries', column_name: 'stored_body' },
        { table_name: 'observation_revisions', column_name: 'snapshot' },
        { table_name: 'observations', column_name: 'details' },
        { table_name: 'pending_submissions', column_name: 'details' },
      ]);
    });
  });
});
