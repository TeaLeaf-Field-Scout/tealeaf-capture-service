import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  TEST_DB,
  applyMigrations,
  expectCode,
  fenceOf,
  newOwner,
  openPool,
  requireEnv,
  seedImageWithClaim,
  whereParams,
  type Owner,
} from './support/capture-db';
import { finalizeSubmission } from './support/finalize-sql';
import { isRowLocked, newEntryKey, reserve, sleep } from './support/idempotency-sql';
import { createSubmission, restartSubmission } from './support/restart-sql';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;

jest.setTimeout(40_000);

/**
 * Team Leader conditions 8, 9 and 10: the jsonb reconciliation, lock-order evidence for the finalize and restart
 * statement shapes (row-lock probes at every step, and the two operations in both orders), and the forbidden
 * statements as the application role on every B1 table. Real operations of B2 are not tested here.
 */
suite('Capture B1.4 acceptance evidence: conditions 8, 9, 10 (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;

  const B1_TABLES = [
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

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });
  afterAll(async () => {
    if (runtime) {
      await runtime.query(`DELETE FROM pending_submissions WHERE resource_type = 'synthetic_resource' AND state <> 'finalized'`);
      await runtime.end();
    }
    await migrator?.end();
  });

  // ---------------------------------------------------------------------------------------
  describe('condition 8: jsonb', () => {
    it('lists every jsonb column of the schema and asserts exactly the allowed set', async () => {
      const { rows } = await migrator.query(
        `SELECT table_name || '.' || column_name AS col FROM information_schema.columns
          WHERE table_schema = 'public' AND (data_type = 'jsonb' OR udt_name IN ('jsonb', '_jsonb', 'json', '_json'))
          ORDER BY 1`,
      );
      expect(rows.map((r) => r.col)).toEqual([
        'idempotency_entries.stored_body',
        'observation_revisions.snapshot',
        'observations.details',
        'pending_submissions.details',
      ]);
    });

    it('symptom_ids is a text array, not jsonb, on both tables', async () => {
      const { rows } = await migrator.query(
        `SELECT table_name, data_type, udt_name FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'symptom_ids' ORDER BY 1`,
      );
      expect(rows).toEqual([
        { table_name: 'observations', data_type: 'ARRAY', udt_name: '_text' },
        { table_name: 'pending_submissions', data_type: 'ARRAY', udt_name: '_text' },
      ]);
    });

    it('every table of the schema is one of the audited B1 tables (plus the migration fixture)', async () => {
      const { rows } = await migrator.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
      expect(rows.map((r) => r.tablename as string)).toEqual([...B1_TABLES, 'fixture_healthcheck'].sort((a, b) => a.localeCompare(b)));
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('condition 9: lock order of the finalize and restart statement shapes', () => {
    const where = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
    /** A submission ready to finalize (validated images) or to restart (expired pending row). */
    const prepare = async (opts: { expired?: boolean; photos?: number; validated?: boolean } = {}) => {
      const owner = newOwner();
      await createSubmission(runtime, owner, {
        pendingOverrides: opts.expired ? { expires_at: '2020-01-01T00:00:00Z', last_activity_at: '2020-01-01T00:00:00Z' } : {},
      });
      const keys: string[] = [];
      for (let i = 0; i < (opts.photos ?? 2); i += 1) {
        const imageId = randomUUID();
        keys.push(await seedImageWithClaim(runtime, owner, imageId));
        if (opts.validated !== false) {
          await runtime.query(`UPDATE pending_images SET status = 'validated', validated_at = now(), updated_at = now() WHERE client_image_id = $1 AND user_id = $2`, [imageId, owner.userId]);
        }
      }
      return { owner, keys };
    };
    const entry = async (owner: Owner, operation: string) => {
      const key = newEntryKey(owner.userId, operation);
      expect(await reserve(runtime, key, { clientId: owner.clientId })).toBe(true);
      return key;
    };
    /** Which of the five lock levels is held by the current transaction (probed from other connections). */
    const levels = async (owner: Owner, key: { userId: string; operation: string; idempotencyKey: string }, keys: string[]) => [
      await isRowLocked(runtime, 'idempotency_entries', 'user_id = $1 AND operation = $2 AND idempotency_key = $3', [key.userId, key.operation, key.idempotencyKey]),
      await isRowLocked(runtime, 'capture_generation_fence', where, whereParams(owner)),
      await isRowLocked(runtime, 'pending_submissions', where, whereParams(owner)),
      await isRowLocked(runtime, 'pending_images', where, whereParams(owner)),
      await isRowLocked(runtime, 'object_key_claims', 'object_key = ANY($1)', [keys]),
    ];

    it('finalize takes lock 0, fence, pending, images, claims in that order: at every step exactly the levels up to it are held', async () => {
      const { owner, keys } = await prepare();
      const key = await entry(owner, 'finalize');
      const seen: Record<string, boolean[]> = {};
      const result = await finalizeSubmission(runtime, key, 1, owner, {
        onStep: async (step) => {
          if (['lock0', 'fence', 'pending', 'images', 'claims'].includes(step)) seen[step] = await levels(owner, key, keys);
        },
      });
      expect(result.outcome).toBe('committed');
      expect(seen).toEqual({
        lock0: [true, false, false, false, false],
        fence: [true, true, false, false, false],
        pending: [true, true, true, false, false],
        images: [true, true, true, true, false],
        claims: [true, true, true, true, true],
      });
    });

    it('restart (case A) takes the same levels in the same order', async () => {
      const { owner, keys } = await prepare({ expired: true, validated: false });
      const key = await entry(owner, 'restart');
      const seen: Record<string, boolean[]> = {};
      const result = await restartSubmission(runtime, key, 1, owner, 1, {
        onStep: async (step) => {
          if (['lock0', 'fence', 'pending', 'images', 'claims'].includes(step)) seen[step] = await levels(owner, key, keys);
        },
      });
      expect(result.outcome).toBe('committed');
      expect(seen).toEqual({
        lock0: [true, false, false, false, false],
        fence: [true, true, false, false, false],
        pending: [true, true, true, false, false],
        images: [true, true, true, true, false],
        claims: [true, true, true, true, true],
      });
    });

    it('restart and finalize on the same submission, restart first: no deadlock, the finalize finds a new empty generation', async () => {
      const { owner } = await prepare({ expired: true });
      const restartKey = await entry(owner, 'restart');
      const finalizeKey = await entry(owner, 'finalize');
      let fin: ReturnType<typeof finalizeSubmission> | undefined;
      const restart = restartSubmission(runtime, restartKey, 1, owner, 1, {
        onStep: async (step) => {
          if (step !== 'fence') return;
          fin = finalizeSubmission(runtime, finalizeKey, 1, owner, { lockTimeoutMs: 8000 }); // queues behind the fence lock
          await sleep(500);
        },
      });
      expect((await restart).outcome).toBe('committed');
      expect((await (fin as NonNullable<typeof fin>)).outcome).toBe('incomplete');
      expect((await fenceOf(runtime, owner)).generation).toBe(2);
    });

    it('finalize first, restart second: no deadlock, the restart finds the observation and stops', async () => {
      const { owner } = await prepare({ expired: true });
      const restartKey = await entry(owner, 'restart');
      const finalizeKey = await entry(owner, 'finalize');
      let restart: ReturnType<typeof restartSubmission> | undefined;
      const fin = finalizeSubmission(runtime, finalizeKey, 1, owner, {
        onStep: async (step) => {
          if (step !== 'fence') return;
          restart = restartSubmission(runtime, restartKey, 1, owner, 1, { lockTimeoutMs: 8000 });
          await sleep(500);
        },
      });
      expect((await fin).outcome).toBe('committed');
      expect((await (restart as NonNullable<typeof restart>)).outcome).toBe('finalized');
      expect(await fenceOf(runtime, owner)).toMatchObject({ generation: 1, last_state: 'finalized' });
    });

    it('a client that takes the fence before lock 0 can be told apart by the probes (the detector is not blind)', async () => {
      const { owner } = await prepare({ photos: 0 });
      const key = await entry(owner, 'finalize');
      const c: PoolClient = await runtime.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT 1 FROM capture_generation_fence WHERE ${where} FOR UPDATE`, whereParams(owner));
        const held = await levels(owner, key, []);
        expect(held.slice(0, 2)).toEqual([false, true]); // fence held without lock 0: the wrong order shows
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('condition 10: forbidden statements as the application role, on every B1 table', () => {
    it.each(B1_TABLES)('%s: no TRUNCATE, no DDL, no trigger changes', async (table) => {
      await expectCode(runtime.query(`TRUNCATE ${table}`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} ADD COLUMN should_not_exist int`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} ENABLE TRIGGER ALL`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`), '42501');
      await expectCode(runtime.query(`DROP TABLE ${table}`), '42501');
    });

    it.each([
      'capture_generation_fence',
      'object_key_claims',
      'observations',
      'observation_revisions',
      'observation_images',
    ])('%s: DELETE is refused by privilege (fence, claims, observations, revisions, observation images)', async (table) => {
      await expectCode(runtime.query(`DELETE FROM ${table}`), '42501');
      await expectCode(runtime.query(`DELETE FROM ${table} WHERE false`), '42501');
    });

    it('cannot bypass the triggers or take another identity', async () => {
      await expectCode(runtime.query('SET session_replication_role = replica'), '42501');
      await expectCode(runtime.query(`SELECT set_config('session_replication_role', 'replica', true)`), '42501');
      await expectCode(runtime.query('SET ROLE capture_migrator'), '42501');
      await expectCode(runtime.query('SET SESSION AUTHORIZATION capture_migrator'), '42501');
      await expectCode(runtime.query('CREATE TABLE public.should_not_exist (id int)'), '42501');
      await expectCode(runtime.query('CREATE SCHEMA should_not_exist'), '42501');
      // GRANT by a role without grant options only warns ("no privileges were granted"): prove that nothing was granted
      await runtime.query('GRANT ALL ON TABLE observations TO PUBLIC');
      const { rows } = await migrator.query(
        `SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE table_name = 'observations' AND grantee = 'PUBLIC'`,
      );
      expect(rows[0].n).toBe(0);
      await expectCode(runtime.query('DROP TRIGGER observations_pointer_ct ON observations'), '42501');
      await expectCode(runtime.query('ALTER FUNCTION capture_obs_before_update() SECURITY DEFINER'), '42501');
    });

    it('owns nothing in the schema (no ownership means no DDL, no GRANT, no trigger changes)', async () => {
      const { rows } = await migrator.query(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
          WHERE c.relnamespace = 'public'::regnamespace AND r.rolname = 'capture_runtime'`,
      );
      expect(rows[0].n).toBe(0);
    });
  });
});
