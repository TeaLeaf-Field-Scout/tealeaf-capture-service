import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  TEST_DB,
  applyMigrations,
  expectCode,
  expectRule,
  insertRow,
  integrationEnabled,
  openPool,
  requireEnv,
  sha256Of,
} from './support/capture-db';
import { keyParams, newEntryKey, reserve, type EntryKey } from './support/idempotency-sql';

jest.setTimeout(30_000);

const suite = integrationEnabled ? describe : describe.skip;
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

type Row = Record<string, unknown>;

/** idempotency_entries: constraints, transitions and privileges. Runs as capture_runtime (migrator where noted). */
suite('Capture B1.2 idempotency_entries (capture_test_db)', () => {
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

  const entryRow = (key: EntryKey, over: Row = {}): Row => ({
    user_id: key.userId,
    operation: key.operation,
    idempotency_key: key.idempotencyKey,
    fingerprint: sha256Of(`fp-${key.idempotencyKey}`),
    state: 'reserved',
    owner_epoch: 1,
    lease_until: inDays(1),
    client_id: randomUUID(),
    retain_until: inDays(14),
    ...over,
  });
  const insertEntry = (key: EntryKey, over: Row = {}, pool: Pool = runtime) =>
    insertRow(pool, 'idempotency_entries', entryRow(key, over));
  const update = (pool: Pool, key: EntryKey, set: string, params: unknown[] = []) =>
    pool.query(
      `UPDATE idempotency_entries SET ${set} WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3`,
      [...keyParams(key), ...params],
    );
  const remove = (pool: Pool, key: EntryKey) =>
    pool.query('DELETE FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3', keyParams(key));
  const rowOf = async (key: EntryKey) =>
    (
      await runtime.query(
        'SELECT * FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3',
        keyParams(key),
      )
    ).rows[0];
  const COMPLETE = `state = 'completed', stored_status = 201, stored_body = '{"ok": true}'::jsonb, resulting_generation = 1, resulting_submission_version = 1, resulting_manifest_version = 1`;
  /** A reserved entry whose lease already ran out (takeover allowed). */
  const expiredLease = async () => {
    const key = newEntryKey();
    await insertEntry(key, { lease_until: inDays(-1) });
    return key;
  };
  const completed = async () => {
    const key = newEntryKey();
    await insertEntry(key);
    await update(runtime, key, COMPLETE);
    return key;
  };

  describe('constraints', () => {
    it.each([
      ['uppercase key', { idempotency_key: randomUUID().toUpperCase() }],
      ['version 1 key', { idempotency_key: '7f3b2c1e-4a5d-1e6f-8a9b-0c1d2e3f4a5b' }],
      ['non-uuid key', { idempotency_key: 'not-a-key' }],
      ['bad client_id', { client_id: 'BAD' }],
      ['fingerprint 63 chars', { fingerprint: 'a'.repeat(63) }],
      ['fingerprint uppercase', { fingerprint: 'A'.repeat(64) }],
      ['bad operation', { operation: 'delete' }],
      ['empty operation', { operation: '' }],
      ['owner_epoch 0', { owner_epoch: 0 }],
      ['owner_epoch -1', { owner_epoch: -1 }],
      ['stored_body not an object (array)', { stored_body: '[1]' }],
      ['stored_body not an object (string)', { stored_body: '"x"' }],
      ['reserved with stored_status', { stored_status: 200 }],
      ['reserved with stored_body', { stored_body: '{}' }],
      ['reserved with resulting_generation', { resulting_generation: 1 }],
      ['reserved with resulting_submission_version', { resulting_submission_version: 1 }],
      ['reserved with resulting_manifest_version', { resulting_manifest_version: 1 }],
      ['retain_until not after created_at', { retain_until: inDays(-1), created_at: inDays(0) }],
      ['retain_until equal to created_at', { retain_until: '2026-12-20T00:00:00Z', created_at: '2026-12-20T00:00:00Z' }],
    ])('refuses %s', async (_label, over) => {
      await expect(insertEntry(newEntryKey(), over as Row)).rejects.toThrow(/violates check constraint/);
    });

    // A completed entry cannot be inserted (trigger), so the completion CHECKs are exercised by the UPDATE.
    it.each([
      ['without stored_status', `state = 'completed', stored_body = '{}'::jsonb`],
      ['without stored_body', `state = 'completed', stored_status = 200`],
      ['with stored_body an array', `state = 'completed', stored_status = 200, stored_body = '[1]'::jsonb`],
      ['with resulting_generation 0', `state = 'completed', stored_status = 200, stored_body = '{}'::jsonb, resulting_generation = 0`],
      ['with resulting_submission_version 0', `state = 'completed', stored_status = 200, stored_body = '{}'::jsonb, resulting_submission_version = 0`],
      ['with resulting_manifest_version -1', `state = 'completed', stored_status = 200, stored_body = '{}'::jsonb, resulting_manifest_version = -1`],
      ['not completed but stored_status set (reserved with stored fields)', 'stored_status = 200'],
      ['not completed but stored_body set', `stored_body = '{}'::jsonb`],
    ])('refuses completion %s (table CHECK)', async (_label, set) => {
      const key = newEntryKey();
      await insertEntry(key);
      await expectCode(update(runtime, key, set), '23514');
      expect((await rowOf(key)).state).toBe('reserved');
    });

    it.each(['create', 'replace', 'restart', 'finalize', 'upload'])('accepts operation %s', async (operation) => {
      await insertEntry(newEntryKey(undefined, operation));
    });

    it('accepts a stored_body just under the 64 KiB provisional guard and refuses one over it', async () => {
      const ok = newEntryKey();
      await insertEntry(ok);
      await update(runtime, ok, `state = 'completed', stored_status = 200, stored_body = $4::jsonb`, [
        JSON.stringify({ blob: 'x'.repeat(30_000) }),
      ]);
      const big = newEntryKey();
      await insertEntry(big);
      await expectCode(
        update(runtime, big, `state = 'completed', stored_status = 200, stored_body = $4::jsonb`, [
          JSON.stringify({ blob: 'x'.repeat(70_000) }),
        ]),
        '23514',
      );
    });

    it('accepts a completed answer with every resulting_* set, and one with them null', async () => {
      const a = newEntryKey();
      await insertEntry(a);
      await update(runtime, a, COMPLETE);
      const b = newEntryKey();
      await insertEntry(b);
      await update(runtime, b, `state = 'completed', stored_status = 409, stored_body = '{"code": "x"}'::jsonb`);
      expect((await rowOf(b)).resulting_generation).toBeNull();
    });

    it('refuses a duplicate key and allows the same key under another user or operation', async () => {
      const key = newEntryKey();
      await insertEntry(key);
      await expectCode(insertEntry(key), '23505');
      await insertEntry({ ...key, userId: `${key.userId}-other` });
      await insertEntry({ ...key, operation: 'replace' });
    });

    it('refuses a state outside (reserved, completed): the CHECK holds even when the trigger is the first to speak', async () => {
      await expect(insertEntry(newEntryKey(), { state: 'open' })).rejects.toThrow(/capture_rule:idempotency_initial_state_invalid/);
      const { rows } = await migrator.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'idempotency_entries_state_ck'`,
      );
      expect(rows[0].def).toContain(`'reserved'`);
      expect(rows[0].def).toContain(`'completed'`);
    });

    it('is born reserved only', async () => {
      await expectRule(
        insertEntry(newEntryKey(), { state: 'completed', stored_status: 200, stored_body: '{}' }),
        'idempotency_initial_state_invalid',
      );
    });

    it('has no foreign key (an entry blocks nothing)', async () => {
      const { rows } = await migrator.query(
        `SELECT 1 FROM pg_constraint WHERE contype = 'f' AND (conrelid = 'idempotency_entries'::regclass OR confrelid = 'idempotency_entries'::regclass)`,
      );
      expect(rows).toHaveLength(0);
    });

    it('has the indexes of the design', async () => {
      const { rows } = await migrator.query(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'idempotency_entries' AND indexname LIKE '%\\_idx' ORDER BY 1`,
      );
      expect(rows.map((r) => r.indexname)).toEqual(['idempotency_entries_lease_until_idx', 'idempotency_entries_retain_until_idx']);
      expect(rows[0].indexdef).toContain(`WHERE (state = 'reserved'::text)`);
    });
  });

  describe('transitions (table driven)', () => {
    it('reserved -> completed is allowed (epoch and lease unchanged)', async () => {
      const key = newEntryKey();
      await insertEntry(key);
      await update(runtime, key, COMPLETE);
      expect((await rowOf(key)).state).toBe('completed');
    });

    it.each([
      ['stored_status', 'stored_status = 500'],
      ['stored_body', `stored_body = '{"x": 1}'::jsonb`],
      ['state back to reserved', `state = 'reserved', stored_status = NULL, stored_body = NULL, resulting_generation = NULL, resulting_submission_version = NULL, resulting_manifest_version = NULL`],
      ['state completed again', COMPLETE],
      ['resulting_generation', 'resulting_generation = 2'],
      ['owner_epoch', 'owner_epoch = owner_epoch + 1'],
      ['lease_until', `lease_until = now() + interval '1 day'`],
    ])('completed -> anything is refused: %s', async (_label, set) => {
      const key = await completed();
      await expectRule(update(runtime, key, set), 'idempotency_completed_immutable');
      expect((await rowOf(key)).stored_status).toBe(201);
    });

    it('a completed entry is immutable for the migration role too (trigger, not privilege)', async () => {
      const key = await completed();
      await expectRule(update(migrator, key, 'stored_status = 500'), 'idempotency_completed_immutable');
    });

    it('takeover is allowed only when the lease has expired, with epoch + 1', async () => {
      const key = await expiredLease();
      await update(runtime, key, `owner_epoch = owner_epoch + 1, lease_until = now() + interval '1 day'`);
      expect((await rowOf(key)).owner_epoch).toBe(2);
    });

    it('takeover is refused while the lease is live', async () => {
      const key = newEntryKey();
      await insertEntry(key, { lease_until: inDays(1) });
      await expectRule(
        update(runtime, key, `owner_epoch = owner_epoch + 1, lease_until = now() + interval '2 days'`),
        'idempotency_takeover_lease_live',
      );
      expect((await rowOf(key)).owner_epoch).toBe(1);
    });

    it('takeover is judged on the OLD lease, not the new one', async () => {
      const key = newEntryKey();
      await insertEntry(key, { lease_until: inDays(1) });
      await expectRule(update(runtime, key, `owner_epoch = 2, lease_until = now() - interval '1 day'`), 'idempotency_takeover_lease_live');
    });

    it.each([
      ['skip (+2)', `owner_epoch = owner_epoch + 2, lease_until = now() + interval '1 day'`],
      ['decrease', 'owner_epoch = owner_epoch - 1'],
      ['reset to a lower value', 'owner_epoch = 0'],
    ])('epoch %s is refused', async (_label, set) => {
      const key = await expiredLease();
      await update(runtime, key, `owner_epoch = owner_epoch + 1, lease_until = now() + interval '1 day'`); // epoch 2
      await expectRule(update(runtime, key, set), 'idempotency_epoch_invalid');
      expect((await rowOf(key)).owner_epoch).toBe(2);
    });

    it('a lease change without an epoch change is refused', async () => {
      const key = newEntryKey();
      await insertEntry(key);
      await expectRule(update(runtime, key, `lease_until = now() + interval '5 days'`), 'idempotency_lease_change_requires_takeover');
    });

    it('a takeover cannot also complete (the completion never changes the epoch)', async () => {
      const key = await expiredLease();
      await expectRule(
        update(runtime, key, `${COMPLETE}, owner_epoch = owner_epoch + 1, lease_until = now() + interval '1 day'`),
        'idempotency_takeover_requires_reserved',
      );
    });

    it.each([
      ['user_id', `user_id = 'someone-else'`],
      ['operation', `operation = 'replace'`],
      ['idempotency_key', `idempotency_key = '${randomUUID()}'`],
      ['fingerprint', `fingerprint = '${sha256Of('other')}'`],
      ['client_id', `client_id = '${randomUUID()}'`],
      ['created_at', `created_at = created_at - interval '1 hour'`],
    ])('%s is immutable (trigger, as the migration role)', async (_label, set) => {
      const key = newEntryKey();
      await insertEntry(key);
      await expectRule(update(migrator, key, set), 'idempotency_identity_immutable');
    });

    it('retain_until is immutable too', async () => {
      const key = newEntryKey();
      await insertEntry(key);
      await expectRule(update(migrator, key, `retain_until = retain_until + interval '1 day'`), 'idempotency_retention_immutable');
    });

    it('DELETE before retention is refused (trigger, as the migration role and the application role)', async () => {
      const key = newEntryKey();
      await insertEntry(key);
      await expectRule(remove(migrator, key), 'idempotency_delete_before_retention');
      await expectRule(remove(runtime, key), 'idempotency_delete_before_retention');
      expect(await rowOf(key)).toBeDefined();
    });

    it('DELETE after retention is allowed (reserved or completed)', async () => {
      const past = { created_at: inDays(-20), retain_until: inDays(-6) };
      const a = newEntryKey();
      await insertEntry(a, past);
      await remove(runtime, a);
      expect(await rowOf(a)).toBeUndefined();
      const b = newEntryKey();
      await insertEntry(b, past);
      await update(runtime, b, COMPLETE);
      await remove(runtime, b);
      expect(await rowOf(b)).toBeUndefined();
    });

    it('TRUNCATE is refused: by trigger (migration role) and by privilege (application role)', async () => {
      await expectRule(migrator.query('TRUNCATE idempotency_entries'), 'idempotency_truncate_forbidden');
      await expectCode(runtime.query('TRUNCATE idempotency_entries'), '42501');
    });
  });

  describe('privileges (as the application role)', () => {
    it.each([
      ['CREATE TABLE', 'CREATE TABLE should_not_exist (id int)'],
      ['ALTER TABLE', 'ALTER TABLE idempotency_entries ADD COLUMN x int'],
      ['DROP TABLE', 'DROP TABLE idempotency_entries'],
      ['DROP TRIGGER', 'DROP TRIGGER idempotency_entries_c_before_delete ON idempotency_entries'],
      ['DISABLE TRIGGER', 'ALTER TABLE idempotency_entries DISABLE TRIGGER ALL'],
      ['ENABLE TRIGGER', 'ALTER TABLE idempotency_entries ENABLE TRIGGER ALL'],
      ['CREATE INDEX', 'CREATE INDEX should_not_exist ON idempotency_entries (client_id)'],
      ['TRUNCATE', 'TRUNCATE idempotency_entries'],
      ['session_replication_role', 'SET session_replication_role = replica'],
    ])('refuses %s', async (_label, statement) => {
      await expectCode(runtime.query(statement), '42501');
    });

    it.each([
      ['user_id', `user_id = 'x'`],
      ['operation', `operation = 'replace'`],
      ['idempotency_key', `idempotency_key = '${randomUUID()}'`],
      ['fingerprint', `fingerprint = '${sha256Of('x')}'`],
      ['client_id', `client_id = '${randomUUID()}'`],
      ['retain_until', `retain_until = now() + interval '30 days'`],
      ['created_at', 'created_at = now()'],
    ])('has no UPDATE on %s (column-level grants)', async (_label, set) => {
      await expectCode(runtime.query(`UPDATE idempotency_entries SET ${set} WHERE false`), '42501');
    });

    it('the application role holds INSERT, SELECT and DELETE, and UPDATE on exactly the intended columns', async () => {
      const { rows: table } = await migrator.query(
        `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) AS p FROM information_schema.role_table_grants
          WHERE table_name = 'idempotency_entries' AND grantee = 'capture_runtime'`,
      );
      expect(table[0].p).toBe('DELETE,INSERT,SELECT');
      const { rows: columns } = await migrator.query(
        `SELECT column_name FROM information_schema.column_privileges
          WHERE table_name = 'idempotency_entries' AND grantee = 'capture_runtime' AND privilege_type = 'UPDATE' ORDER BY 1`,
      );
      expect(columns.map((c) => c.column_name)).toEqual([
        'lease_until', 'owner_epoch', 'resulting_generation', 'resulting_manifest_version',
        'resulting_submission_version', 'state', 'stored_body', 'stored_status',
      ]);
      const { rows: readonly } = await migrator.query(
        `SELECT DISTINCT privilege_type FROM information_schema.role_table_grants
          WHERE table_name = 'idempotency_entries' AND grantee = 'capture_readonly'`,
      );
      expect(readonly).toEqual([{ privilege_type: 'SELECT' }]);
      const { rows: pub } = await migrator.query(
        `SELECT 1 FROM information_schema.role_table_grants WHERE table_name = 'idempotency_entries' AND grantee = 'PUBLIC'`,
      );
      expect(pub).toHaveLength(0);
    });

    it('allowed statements work: reserve, takeover, complete, select, delete after retention', async () => {
      const key = newEntryKey();
      expect(await reserve(runtime, key, { leaseSeconds: -5 })).toBe(true);
      await update(runtime, key, `owner_epoch = owner_epoch + 1, lease_until = clock_timestamp() + interval '30 seconds'`);
      await update(runtime, key, COMPLETE);
      expect((await rowOf(key)).owner_epoch).toBe(2);
      const old = newEntryKey();
      await insertEntry(old, { created_at: inDays(-30), retain_until: inDays(-16) });
      await remove(runtime, old);
    });

    it('the trigger functions are owned by the migration role with a fixed search_path', async () => {
      const { rows } = await migrator.query(
        `SELECT proname, pg_get_userbyid(proowner) AS owner, proconfig::text AS config FROM pg_proc
          WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'capture\\_idem\\_%' ORDER BY 1`,
      );
      expect(rows).toHaveLength(4);
      for (const fn of rows) {
        expect(fn.owner).toBe('capture_migrator');
        expect(fn.config).toContain('search_path=pg_catalog, public');
      }
    });
  });
});
