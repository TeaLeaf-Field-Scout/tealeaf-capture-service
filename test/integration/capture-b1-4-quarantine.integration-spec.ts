import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  TEST_DB,
  applyMigrations,
  expectCode,
  expectRule,
  insertRow,
  openPool,
  requireEnv,
  sha256Of,
} from './support/capture-db';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;

jest.setTimeout(30_000);

/**
 * B1.4: Capture photo quarantine (quarantine_records; not Review's quarantine). Synthetic data only.
 * The 30-day and 90-day periods belong to the application: the database only orders the three timestamps.
 * A record whose retention has not passed can never be deleted, so tests that keep rows use a few future rows and
 * delete only rows whose record_delete_after is in the past.
 */
suite('Capture B1.4 photo quarantine (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });
  afterAll(async () => {
    await runtime?.end();
    await migrator?.end();
  });

  const PAST = { quarantined_at: '2020-01-01T00:00:00Z', files_delete_after: '2020-01-31T00:00:00Z', record_delete_after: '2020-03-31T00:00:00Z' };
  const FUTURE = { quarantined_at: '2026-12-20T00:00:00Z', files_delete_after: '2027-01-19T00:00:00Z', record_delete_after: '2027-03-20T00:00:00Z' };
  const record = (over: Record<string, unknown> = {}) => ({
    user_id: `synthetic-user-${randomUUID()}`,
    client_id: randomUUID(),
    sha256: sha256Of(randomUUID()),
    generation: 1,
    ...PAST,
    ...over,
  });
  const keyOf = (r: Record<string, unknown>) => [r.user_id, r.client_id, r.sha256];
  const countOf = async (r: Record<string, unknown>) =>
    (await runtime.query('SELECT count(*)::int AS n FROM quarantine_records WHERE user_id = $1 AND client_id = $2 AND sha256 = $3', keyOf(r))).rows[0].n as number;

  describe('constraints', () => {
    it('accepts a record, with no foreign key to the fence and no check of the 30/90-day values', async () => {
      const r = record({ ...FUTURE });
      await insertRow(runtime, 'quarantine_records', r);
      expect(await countOf(r)).toBe(1);
      // any ordering-respecting periods are accepted: the application chooses them
      await insertRow(runtime, 'quarantine_records', record({ quarantined_at: '2020-01-01T00:00:00Z', files_delete_after: '2020-01-01T00:00:01Z', record_delete_after: '2020-01-01T00:00:01Z' }));
      const { rows } = await migrator.query(`SELECT 1 FROM pg_constraint WHERE contype = 'f' AND conrelid = 'quarantine_records'::regclass`);
      expect(rows).toHaveLength(0);
    });

    it.each<[string, Record<string, unknown>]>([
      ['client_id that is not a version-4 uuid', { client_id: 'not-a-uuid' }],
      ['upper-case client_id', { client_id: randomUUID().toUpperCase() }],
      ['sha256 of the wrong shape', { sha256: 'abc' }],
      ['upper-case sha256', { sha256: sha256Of('x').toUpperCase() }],
      ['generation 0', { generation: 0 }],
      ['files_delete_after equal to quarantined_at', { files_delete_after: PAST.quarantined_at }],
      ['files_delete_after before quarantined_at', { files_delete_after: '2019-12-31T00:00:00Z' }],
      ['record_delete_after before files_delete_after', { record_delete_after: '2020-01-15T00:00:00Z' }],
    ])('refuses %s', async (_label, over) => {
      await expectCode(insertRow(runtime, 'quarantine_records', record(over)), '23514');
    });

    it.each(['quarantined_at', 'files_delete_after', 'record_delete_after', 'generation', 'sha256', 'client_id', 'user_id'])(
      'refuses NULL in %s',
      async (column) => {
        await expectCode(insertRow(runtime, 'quarantine_records', record({ [column]: null })), '23502');
      },
    );

    it('the key is (user_id, client_id, sha256): the same photo twice is refused, another photo or user is fine', async () => {
      const r = record();
      await insertRow(runtime, 'quarantine_records', r);
      await expectCode(insertRow(runtime, 'quarantine_records', { ...r, generation: 2 }), '23505');
      await insertRow(runtime, 'quarantine_records', { ...r, sha256: sha256Of(randomUUID()) });
      await insertRow(runtime, 'quarantine_records', { ...r, user_id: `synthetic-user-${randomUUID()}` });
    });
  });

  describe('append-only and retention', () => {
    it('UPDATE is refused: by the trigger (migration role) and by privilege (application role)', async () => {
      const r = record();
      await insertRow(runtime, 'quarantine_records', r);
      await expectRule(migrator.query('UPDATE quarantine_records SET generation = 2 WHERE user_id = $1 AND client_id = $2 AND sha256 = $3', keyOf(r)), 'quarantine_record_append_only');
      await expectRule(migrator.query(`UPDATE quarantine_records SET record_delete_after = '2099-01-01T00:00:00Z' WHERE user_id = $1 AND client_id = $2 AND sha256 = $3`, keyOf(r)), 'quarantine_record_append_only');
      await expectCode(runtime.query('UPDATE quarantine_records SET generation = 2 WHERE user_id = $1 AND client_id = $2 AND sha256 = $3', keyOf(r)), '42501');
      expect(await countOf(r)).toBe(1);
    });

    it('TRUNCATE is refused: by the trigger (migration role) and by privilege (application role)', async () => {
      await expectRule(migrator.query('TRUNCATE quarantine_records'), 'quarantine_record_append_only');
      await expectCode(runtime.query('TRUNCATE quarantine_records'), '42501');
    });

    it('DELETE is refused while record_delete_after is in the future, whoever asks', async () => {
      const r = record({ ...FUTURE });
      await insertRow(runtime, 'quarantine_records', r);
      await expectRule(runtime.query('DELETE FROM quarantine_records WHERE user_id = $1 AND client_id = $2 AND sha256 = $3', keyOf(r)), 'quarantine_record_delete_before_retention');
      await expectRule(migrator.query('DELETE FROM quarantine_records WHERE user_id = $1 AND client_id = $2 AND sha256 = $3', keyOf(r)), 'quarantine_record_delete_before_retention');
      await expectRule(runtime.query('DELETE FROM quarantine_records WHERE user_id = $1', [r.user_id]), 'quarantine_record_delete_before_retention');
      expect(await countOf(r)).toBe(1);
    });

    it('DELETE works once record_delete_after is earlier than clock_timestamp()', async () => {
      const r = record();
      await insertRow(runtime, 'quarantine_records', r);
      const res = await runtime.query('DELETE FROM quarantine_records WHERE user_id = $1 AND client_id = $2 AND sha256 = $3', keyOf(r));
      expect(res.rowCount).toBe(1);
      expect(await countOf(r)).toBe(0);
    });

    it('a statement that includes one record still in retention deletes none (all or nothing)', async () => {
      const user = `synthetic-user-${randomUUID()}`;
      const old = record({ user_id: user });
      const fresh = record({ user_id: user, ...FUTURE });
      await insertRow(runtime, 'quarantine_records', old);
      await insertRow(runtime, 'quarantine_records', fresh);
      await expectRule(runtime.query('DELETE FROM quarantine_records WHERE user_id = $1', [user]), 'quarantine_record_delete_before_retention');
      expect(await countOf(old)).toBe(1);
    });
  });

  describe('privileges', () => {
    it('the runtime role holds INSERT, SELECT and DELETE only; no column UPDATE; the read-only role SELECT', async () => {
      const { rows } = await migrator.query(
        `SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
           FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND table_name = 'quarantine_records'
            AND grantee IN ('capture_runtime', 'capture_readonly', 'PUBLIC')
          GROUP BY grantee ORDER BY grantee`,
      );
      expect(rows).toEqual([
        { grantee: 'capture_readonly', privileges: 'SELECT' },
        { grantee: 'capture_runtime', privileges: 'DELETE,INSERT,SELECT' },
      ]);
      const { rows: cols } = await migrator.query(
        `SELECT column_name FROM information_schema.column_privileges
          WHERE table_schema = 'public' AND table_name = 'quarantine_records' AND privilege_type = 'UPDATE'
            AND grantee IN ('capture_runtime', 'capture_readonly', 'PUBLIC')`,
      );
      expect(cols).toEqual([]);
    });

    it.each([
      ['DDL: ALTER TABLE', 'ALTER TABLE quarantine_records ADD COLUMN x int'],
      ['DDL: DROP TABLE', 'DROP TABLE quarantine_records'],
      ['DDL: DROP TRIGGER', 'DROP TRIGGER quarantine_records_b_before_delete ON quarantine_records'],
      ['disable triggers', 'ALTER TABLE quarantine_records DISABLE TRIGGER ALL'],
    ])('the runtime role cannot: %s', async (_label, statement) => {
      await expectCode(runtime.query(statement), '42501');
    });
  });
});
