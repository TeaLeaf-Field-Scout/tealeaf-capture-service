import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  OTHER_ESTATE_ID,
  TEST_DB,
  applyMigrations,
  claimRow,
  expectCode,
  expectRule,
  fenceOf,
  fenceRow,
  imageRow,
  inTx,
  insertRow,
  newObjectKey,
  newOwner,
  observationRow,
  openPool,
  pendingRow,
  requireEnv,
  revisionRow,
  seedFinalized,
  seedObservation,
  sha256Of,
  whereParams,
  type Owner,
} from './support/capture-db';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;

jest.setTimeout(40_000);

/**
 * B1.3 (observations, revisions, images). Team Leader conditions 5 and 7 (immutability of finalized evidence).
 * No revision-creating code exists in B1 (revisions are P1): the tests that insert revision 2 only prove that the
 * door stays open and is guarded. Everything runs on capture_test_db with synthetic data. The runtime role is used
 * wherever privileges matter; the migration role is used where only a trigger can refuse (the runtime role would
 * be stopped earlier by a privilege).
 */
suite('Capture B1.3 observations (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });
  afterAll(async () => {
    if (runtime) {
      await runtime.query(`DELETE FROM pending_submissions WHERE resource_type = 'synthetic_resource'`);
      await runtime.end();
    }
    await migrator?.end();
  });

  /** A fence row (evidence_pending) for a new owner. */
  const withFence = async (): Promise<Owner> => {
    const o = newOwner();
    await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
    return o;
  };
  const obsWhere = 'id = $1';
  const revOf = async (observationId: string) =>
    (await runtime.query('SELECT current_revision_id, revision_number FROM observations WHERE id = $1', [observationId])).rows[0];
  const refusedAtCommitOrStatement = async (promise: Promise<unknown>) => {
    await expect(promise).rejects.toThrow(/capture_rule:|violates foreign key|23503/);
  };

  // ---------------------------------------------------------------------------------------
  describe('a. constraints (observations)', () => {
    const insertWith = async (over: Record<string, unknown>) => {
      const o = await withFence();
      return seedObservation(runtime, o, over);
    };

    it('accepts a complete synthetic observation and the boundary values', async () => {
      await insertWith({});
      await insertWith({ latitude: 90, longitude: -180, location_accuracy_meters: 0, captured_at_utc_offset_minutes: -840, notes: 'n'.repeat(500) });
      await insertWith({ latitude: -90, longitude: 180, captured_at_utc_offset_minutes: 840, details: { synthetic: true }, symptom_ids: [] });
    });

    it.each<[string, Record<string, unknown>]>([
      ['state other than evidence_complete', { state: 'draft' }],
      ['latitude above 90', { latitude: 90.5 }],
      ['latitude NaN', { latitude: 'NaN' }],
      ['longitude below -180', { longitude: -180.5 }],
      ['longitude Infinity', { longitude: 'Infinity' }],
      ['negative accuracy', { location_accuracy_meters: -0.1 }],
      ['accuracy NaN', { location_accuracy_meters: 'NaN' }],
      ['location_source other than device', { location_source: 'manual' }],
      ['utc offset above 840', { captured_at_utc_offset_minutes: 841 }],
      ['utc offset below -840', { captured_at_utc_offset_minutes: -841 }],
      ['symptom_ids with a null element', { symptom_ids: ['a', null] }],
      ['details that is an array', { details: '[1]' }],
      ['details that is a scalar', { details: '"text"' }],
      ['details above the provisional size guard', { details: JSON.stringify({ x: randomBytes(40_000).toString('hex') }) }],
      ['notes above 500 characters', { notes: 'n'.repeat(501) }],
      ['client_id that is not a version-4 uuid', { client_id: 'not-a-uuid' }],
    ])('refuses %s', async (_label, over) => {
      await expectCode(insertWith(over), '23514');
    });

    it.each(['captured_at', 'latitude', 'longitude', 'location_accuracy_meters', 'catalog_version', 'suspected_disease_id', 'severity', 'symptom_ids', 'submitted_at', 'estate_id', 'division_id'])(
      'refuses NULL in %s',
      async (column) => {
        await expectCode(insertWith({ [column]: null }), '23502');
      },
    );

    it('the revision_number >= 1 CHECK exists (the initial-revision rule stops 0 and 2 earlier)', async () => {
      const { rows } = await migrator.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'observations_revision_number_ck'`,
      );
      expect(rows[0].def).toContain('revision_number >= 1');
      await expectRule(insertWith({ revision_number: 0 }), 'observation_initial_revision_invalid');
      await expectRule(insertWith({ revision_number: 2 }), 'observation_initial_revision_invalid');
    });

    it('UNIQUE (user_id, resource_type, client_id): a second observation for the same submission is refused', async () => {
      const o = await withFence();
      await seedObservation(runtime, o);
      await expectCode(seedObservation(runtime, o), '23505');
    });

    it('the business id is unique and comes from a sequence default (never MAX+1)', async () => {
      const { rows } = await migrator.query(
        `SELECT table_name, column_default FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'business_id'
            AND table_name IN ('observations','observation_revisions','observation_images') ORDER BY 1`,
      );
      expect(rows).toEqual([
        { table_name: 'observation_images', column_default: "nextval('observation_images_business_id_seq'::regclass)" },
        { table_name: 'observation_revisions', column_default: "nextval('observation_revisions_business_id_seq'::regclass)" },
        { table_name: 'observations', column_default: "nextval('observations_business_id_seq'::regclass)" },
      ]);
      const a = await seedObservation(runtime, await withFence());
      const taken = (await runtime.query('SELECT business_id::text AS n FROM observations WHERE id = $1', [a.observationId])).rows[0].n;
      await expectCode(seedObservation(runtime, await withFence(), { business_id: taken }), '23505');
    });

    it('a rolled-back insert leaves a gap: business numbers are never reused', async () => {
      const o = await withFence();
      const before = BigInt((await runtime.query('SELECT business_id::bigint AS n FROM observations ORDER BY business_id DESC LIMIT 1')).rows[0]?.n ?? 0);
      await expect(
        inTx(runtime, async (c) => {
          await insertRow(c, 'observations', observationRow(o, { observationId: randomUUID(), revisionId: randomUUID() }));
          throw new Error('rollback on purpose');
        }),
      ).rejects.toThrow('rollback on purpose');
      const after = await seedObservation(runtime, o);
      const n = BigInt((await runtime.query('SELECT business_id::bigint AS n FROM observations WHERE id = $1', [after.observationId])).rows[0].n);
      expect(n - before >= 2n).toBe(true);
    });

    it('the estate/division pair must equal the fence pair (composite foreign key)', async () => {
      const o = await withFence();
      await expectCode(seedObservation(runtime, o, { estate_id: OTHER_ESTATE_ID }), '23503');
      await expectCode(seedObservation(runtime, o, { division_id: OTHER_ESTATE_ID }), '23503');
      await seedObservation(runtime, o); // the matching pair works
    });

    it('an observation needs a fence row of the same submission', async () => {
      await expectCode(seedObservation(runtime, newOwner()), '23503');
    });

    it('has the two indexes the design lists', async () => {
      const { rows } = await migrator.query(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'observations' AND indexname LIKE 'observations\\_%idx' ORDER BY 1`,
      );
      expect(rows.map((r) => r.indexname)).toEqual(['observations_scope_idx', 'observations_user_submitted_idx']);
      expect(rows[0].indexdef).toContain('(estate_id, division_id)');
      expect(rows[1].indexdef).toContain('(user_id, submitted_at DESC NULLS LAST, id)');
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('a. constraints (revisions and images)', () => {
    it('revision CHECKs: snapshot must be a JSON object within the provisional size guard; number >= 1', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      const revision2 = (over: Record<string, unknown>) =>
        insertRow(runtime, 'observation_revisions', revisionRow(observationId, randomUUID(), 2, over));
      await expectCode(revision2({ snapshot: '[1]' }), '23514');
      await expectCode(revision2({ snapshot: '"text"' }), '23514');
      await expectCode(revision2({ snapshot: JSON.stringify({ x: randomBytes(40_000).toString('hex') }) }), '23514');
      await expectCode(revision2({ snapshot: null }), '23502');
      await expectCode(revision2({ applied_at: null }), '23502');
      const { rows } = await migrator.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'observation_revisions_number_ck'`,
      );
      expect(rows[0].def).toContain('revision_number >= 1');
    });

    it('revision numbers are consecutive and unique per observation; a revision needs its observation', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      const insertNumber = (n: number) =>
        insertRow(runtime, 'observation_revisions', revisionRow(observationId, randomUUID(), n));
      await expectRule(insertNumber(1), 'revision_number_not_consecutive'); // duplicate number
      await expectRule(insertNumber(3), 'revision_number_not_consecutive'); // gap
      await expectRule(insertNumber(0), 'revision_number_not_consecutive');
      await insertNumber(2); // the next number: the door stays open
      await expectCode(
        insertRow(runtime, 'observation_revisions', revisionRow(randomUUID(), randomUUID(), 1)),
        '23503',
      );
      const { rows } = await migrator.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'observation_revisions_number_uq'`,
      );
      expect(rows[0].def).toBe('UNIQUE (observation_id, revision_number)');
    });

    it.each<[string, Record<string, unknown>]>([
      ['size_bytes of 0', { size_bytes: 0 }],
      ['negative size_bytes', { size_bytes: -1 }],
      ['sha256 of the wrong shape', { sha256: 'ABC' }],
      ['sha256 in upper case', { sha256: sha256Of('x').toUpperCase() }],
      ['client_image_id that is not a version-4 uuid', { client_image_id: 'nope' }],
      ['generation 0', { generation: 0 }],
    ])('image CHECK: refuses %s', async (_label, over) => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      const base = imageRow(o, randomUUID(), { object_key: newObjectKey(), ...over });
      const columns = Object.fromEntries(
        Object.entries(base).filter(([name]) => !['manifest_version', 'status', 'validated_at'].includes(name)),
      );
      await expectCode(insertRow(runtime, 'observation_images', { ...columns, observation_id: observationId }), '23514');
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('d. images and claims', () => {
    /** An observation for a fresh owner, plus a way to build an image row for it. */
    const setup = async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      return { o, observationId };
    };
    const claim = async (o: Owner, imageId: string, over: Record<string, unknown> = {}, finalize = false) => {
      const key = newObjectKey();
      await insertRow(runtime, 'object_key_claims', claimRow(o, imageId, key, over));
      if (finalize) await runtime.query('UPDATE object_key_claims SET finalized = true WHERE object_key = $1', [key]);
      return key;
    };
    const attach = (observationId: string, o: Owner, imageId: string, key: string, over: Record<string, unknown> = {}) =>
      insertRow(runtime, 'observation_images', {
        observation_id: observationId,
        user_id: o.userId,
        resource_type: o.resourceType,
        client_id: o.clientId,
        client_image_id: imageId,
        generation: 1,
        object_key: key,
        content_type: 'image/synthetic',
        size_bytes: 1000,
        sha256: sha256Of(`img-${imageId}`),
        ...over,
      });

    it('accepts an image whose claim is a finalized evidence claim of the same owner, image and generation', async () => {
      const { o, observationId } = await setup();
      const id = randomUUID();
      await attach(observationId, o, id, await claim(o, id, {}, true));
      const { rows } = await runtime.query('SELECT business_id::text AS n FROM observation_images WHERE observation_id = $1', [observationId]);
      expect(rows).toHaveLength(1);
    });

    it('refuses a claim that is not finalized', async () => {
      const { o, observationId } = await setup();
      const id = randomUUID();
      await expectRule(attach(observationId, o, id, await claim(o, id)), 'observation_image_claim_not_finalized_evidence');
    });

    it('refuses a deletion claim', async () => {
      const { o, observationId } = await setup();
      const id = randomUUID();
      await expectRule(
        attach(observationId, o, id, await claim(o, id, { kind: 'deletion' })),
        'observation_image_claim_not_finalized_evidence',
      );
    });

    it('refuses a finalized claim owned by someone else (composite foreign key)', async () => {
      const { o, observationId } = await setup();
      const other = newOwner();
      const id = randomUUID();
      const key = await claim(other, id, {}, true);
      await expectCode(attach(observationId, o, id, key), '23503');
    });

    it('refuses a finalized claim of another image id, or of another generation, of the same owner', async () => {
      const { o, observationId } = await setup();
      const claimed = randomUUID();
      const key = await claim(o, claimed, {}, true);
      await expectCode(attach(observationId, o, randomUUID(), key), '23503');
      await expectCode(attach(observationId, o, claimed, key, { generation: 2 }), '23503');
    });

    it('refuses an object key that has no claim at all', async () => {
      const { o, observationId } = await setup();
      await expectCode(attach(observationId, o, randomUUID(), newObjectKey()), '23503');
    });

    it('one object key cannot serve two observation images', async () => {
      const a = await setup();
      const b = await setup();
      const id = randomUUID();
      const key = await claim(a.o, id, {}, true);
      await attach(a.observationId, a.o, id, key);
      await expectCode(attach(b.observationId, b.o, id, key), '23505');
      // nor a second image of the same observation
      await expectCode(attach(a.observationId, a.o, randomUUID(), key), '23505');
    });

    it('an image must belong to an observation of the same owner (composite foreign key)', async () => {
      const a = await setup();
      const b = await setup();
      const id = randomUUID();
      const key = await claim(b.o, id, {}, true);
      await expectCode(attach(a.observationId, b.o, id, key), '23503');
    });

    it('the pending image of the same photo and the observation image share one key; no other owner can take it', async () => {
      // This is how finalize works (the same claim and key carry over). The key stays attached to one owner and image id.
      const o = await withFence();
      await insertRow(runtime, 'pending_submissions', pendingRow(o));
      const id = randomUUID();
      const key = await claim(o, id);
      await insertRow(runtime, 'pending_images', imageRow(o, id, { object_key: key }));
      await runtime.query('UPDATE object_key_claims SET finalized = true WHERE object_key = $1', [key]);
      const { observationId } = await seedObservation(runtime, o);
      await attach(observationId, o, id, key); // the same photo: allowed
      // another owner's pending image cannot use this key
      const thief = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(thief));
      await insertRow(runtime, 'pending_submissions', pendingRow(thief));
      await expect(
        insertRow(runtime, 'pending_images', imageRow(thief, randomUUID(), { object_key: key })),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(23503|23505)$/) });
    });

    it('is immutable: UPDATE, DELETE and TRUNCATE are refused (migration role: only the trigger can refuse)', async () => {
      const { o, observationId } = await setup();
      const id = randomUUID();
      await attach(observationId, o, id, await claim(o, id, {}, true));
      await expectRule(migrator.query('UPDATE observation_images SET size_bytes = 5 WHERE observation_id = $1', [observationId]), 'observation_image_immutable');
      await expectRule(migrator.query('UPDATE observation_images SET object_key = $2 WHERE observation_id = $1', [observationId, newObjectKey()]), 'observation_image_immutable');
      await expectRule(migrator.query('DELETE FROM observation_images WHERE observation_id = $1', [observationId]), 'observation_image_immutable');
      await expectRule(migrator.query('TRUNCATE observation_images'), 'observation_image_immutable');
      expect((await runtime.query('SELECT count(*)::int AS n FROM observation_images WHERE observation_id = $1', [observationId])).rows[0].n).toBe(1);
    });

    it('a finalized claim can no longer change or be deleted (the claim side of immutability)', async () => {
      const { o } = await setup();
      const id = randomUUID();
      const key = await claim(o, id, {}, true);
      await expectRule(runtime.query(`UPDATE object_key_claims SET kind = 'deletion' WHERE object_key = $1`, [key]), 'claim_finalized_immutable');
      await expectRule(runtime.query('UPDATE object_key_claims SET reappeared = 1 WHERE object_key = $1', [key]), 'claim_finalized_immutable');
      await expectCode(runtime.query('DELETE FROM object_key_claims WHERE object_key = $1', [key]), '42501');
      await expect(migrator.query('DELETE FROM object_key_claims WHERE object_key = $1', [key])).rejects.toThrow(/capture_rule:claim_/);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('c. immutability of finalized evidence (Team Leader condition 7)', () => {
    it('revisions are append-only: UPDATE, DELETE and TRUNCATE are refused', async () => {
      const o = await withFence();
      const { observationId, revisionId } = await seedObservation(runtime, o);
      await expectRule(migrator.query(`UPDATE observation_revisions SET snapshot = '{}'::jsonb WHERE id = $1`, [revisionId]), 'revision_append_only');
      await expectRule(migrator.query('UPDATE observation_revisions SET revision_number = 9 WHERE id = $1', [revisionId]), 'revision_append_only');
      await expectRule(migrator.query('DELETE FROM observation_revisions WHERE id = $1', [revisionId]), 'revision_append_only');
      // TRUNCATE: every referencing table is listed, so only a trigger can refuse (the first trigger to fire wins)
      await expect(
        migrator.query('TRUNCATE observation_revisions, observations, observation_images, capture_generation_fence, pending_submissions, pending_images, object_key_claims'),
      ).rejects.toThrow(/capture_rule:(revision_append_only|observation_truncate_forbidden|observation_image_immutable|fence_truncate_forbidden)/);
      await expectRule(migrator.query('TRUNCATE observation_revisions, observations, observation_images, capture_generation_fence, pending_submissions, pending_images, object_key_claims'), 'revision_append_only');
      // the runtime role is stopped by privileges before any trigger
      await expectCode(runtime.query(`UPDATE observation_revisions SET snapshot = '{}'::jsonb WHERE id = $1`, [revisionId]), '42501');
      await expectCode(runtime.query('DELETE FROM observation_revisions WHERE id = $1', [revisionId]), '42501');
      expect((await runtime.query('SELECT count(*)::int AS n FROM observation_revisions WHERE observation_id = $1', [observationId])).rows[0].n).toBe(1);
    });

    it('the fence observation_id is immutable once set: no change, no unsetting, no restart', async () => {
      const o = newOwner();
      const { observationId } = await seedFinalized(runtime, o);
      const other = await seedObservation(runtime, await withFence());
      const upd = (set: string, params: unknown[] = []) =>
        runtime.query(
          `UPDATE capture_generation_fence SET ${set} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          [...whereParams(o), ...params],
        );
      await expectRule(upd('observation_id = $4', [other.observationId]), 'fence_finalized_immutable');
      await expectRule(upd('observation_id = NULL'), 'fence_finalized_immutable');
      await expectRule(upd(`last_state = 'evidence_pending'`), 'fence_finalized_immutable');
      await expectCode(runtime.query('DELETE FROM capture_generation_fence WHERE client_id = $1', [o.clientId]), '42501');
      expect((await fenceOf(runtime, o)).observation_id).toBe(observationId);
    });

    it('observations: DELETE and TRUNCATE are refused', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      await expectRule(migrator.query(`DELETE FROM observations WHERE ${obsWhere}`, [observationId]), 'observation_delete_forbidden');
      await expectCode(runtime.query(`DELETE FROM observations WHERE ${obsWhere}`, [observationId]), '42501');
      await expectCode(runtime.query('TRUNCATE observations'), '42501');
      await expectRule(
        migrator.query('TRUNCATE observations, observation_revisions, observation_images, capture_generation_fence, pending_submissions, pending_images, object_key_claims'),
        'observation_truncate_forbidden',
      );
    });

    it.each<[string, string, unknown]>([
      ['notes', 'notes', 'changed'],
      ['latitude', 'latitude', 1],
      ['submitted_at', 'submitted_at', '2030-01-01T00:00:00Z'],
      ['estate_id', 'estate_id', OTHER_ESTATE_ID],
      ['created_at', 'created_at', '2030-01-01T00:00:00Z'],
      ['business_id', 'business_id', 999999999],
    ])('observations: %s cannot change (only the pointer may)', async (_label, column, value) => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      await expectRule(migrator.query(`UPDATE observations SET ${column} = $2 WHERE id = $1`, [observationId, value]), 'observation_immutable');
    });

    it('observations: the identity (id, owner, client_id) and the pair cannot change', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      await expectRule(migrator.query('UPDATE observations SET id = $2 WHERE id = $1', [observationId, randomUUID()]), 'observation_immutable');
      await expectRule(migrator.query('UPDATE observations SET user_id = $2 WHERE id = $1', [observationId, 'someone']), 'observation_immutable');
      await expectRule(migrator.query('UPDATE observations SET division_id = $2 WHERE id = $1', [observationId, OTHER_ESTATE_ID]), 'observation_immutable');
    });

    it('a legitimate pointer move (new revision in the same transaction, number + 1) succeeds', async () => {
      const o = await withFence();
      const { observationId, revisionId } = await seedObservation(runtime, o);
      const second = randomUUID();
      await inTx(runtime, async (c: PoolClient) => {
        await insertRow(c, 'observation_revisions', revisionRow(observationId, second, 2));
        await c.query('UPDATE observations SET current_revision_id = $2, revision_number = 2 WHERE id = $1', [observationId, second]);
      });
      expect(await revOf(observationId)).toEqual({ current_revision_id: second, revision_number: 2 });
      // revision 1 is untouched and still there
      const { rows } = await runtime.query('SELECT id FROM observation_revisions WHERE observation_id = $1 ORDER BY revision_number', [observationId]);
      expect(rows.map((r) => r.id)).toEqual([revisionId, second]);
      // and again: 2 -> 3
      const third = randomUUID();
      await inTx(runtime, async (c: PoolClient) => {
        await insertRow(c, 'observation_revisions', revisionRow(observationId, third, 3));
        await c.query('UPDATE observations SET current_revision_id = $2, revision_number = 3 WHERE id = $1', [observationId, third]);
      });
      expect(await revOf(observationId)).toEqual({ current_revision_id: third, revision_number: 3 });
    });

    it('a pointer moved without a matching new revision is refused at COMMIT', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      const foreign = await seedObservation(runtime, await withFence()); // an existing revision of another observation
      await expect(
        inTx(runtime, (c: PoolClient) =>
          c.query('UPDATE observations SET current_revision_id = $2, revision_number = 2 WHERE id = $1', [observationId, foreign.revisionId]),
        ),
      ).rejects.toThrow(/capture_rule:observation_pointer_inconsistent/);
      // a revision of the right observation but the wrong number (number 2 pointer at revision 1 of itself is a no-move, so use a 2-revision case)
      const second = randomUUID();
      await expect(
        inTx(runtime, async (c: PoolClient) => {
          await insertRow(c, 'observation_revisions', revisionRow(observationId, second, 2));
          // pointer at the new revision, but the number says 3 (a step of 2)
          await c.query('UPDATE observations SET current_revision_id = $2, revision_number = 3 WHERE id = $1', [observationId, second]);
        }),
      ).rejects.toThrow(/capture_rule:observation_revision_step_invalid/);
      expect((await revOf(observationId)).revision_number).toBe(1);
    });

    it('a pointer moved by 2 is refused', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      const second = randomUUID();
      const third = randomUUID();
      await expect(
        inTx(runtime, async (c: PoolClient) => {
          await insertRow(c, 'observation_revisions', revisionRow(observationId, second, 2));
          await insertRow(c, 'observation_revisions', revisionRow(observationId, third, 3));
          await c.query('UPDATE observations SET current_revision_id = $2, revision_number = 3 WHERE id = $1', [observationId, third]);
        }),
      ).rejects.toThrow(/capture_rule:observation_revision_step_invalid/);
      expect((await revOf(observationId)).revision_number).toBe(1);
    });

    it('moving backwards, sideways or only half of the pair is refused', async () => {
      const o = await withFence();
      const { observationId, revisionId } = await seedObservation(runtime, o);
      const second = randomUUID();
      await inTx(runtime, async (c: PoolClient) => {
        await insertRow(c, 'observation_revisions', revisionRow(observationId, second, 2));
        await c.query('UPDATE observations SET current_revision_id = $2, revision_number = 2 WHERE id = $1', [observationId, second]);
      });
      const move = (set: string, params: unknown[] = []) =>
        runtime.query(`UPDATE observations SET ${set} WHERE id = $1`, [observationId, ...params]);
      await expectRule(move('current_revision_id = $2, revision_number = 1', [revisionId]), 'observation_revision_step_invalid');
      await expectRule(move('revision_number = 1'), 'observation_revision_step_invalid');
      await expectRule(move('revision_number = 3'), 'observation_revision_step_invalid'); // number without the pointer
      await expectRule(move('current_revision_id = $2', [revisionId]), 'observation_revision_step_invalid'); // pointer without the number
      await expectRule(move('revision_number = revision_number'), 'observation_revision_step_invalid'); // a no-op move
      expect(await revOf(observationId)).toEqual({ current_revision_id: second, revision_number: 2 });
    });

    it('the runtime role can change nothing but the pointer (column grants)', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      await expectCode(runtime.query(`UPDATE observations SET notes = 'x' WHERE id = $1`, [observationId]), '42501');
      await expectCode(runtime.query(`UPDATE observations SET state = 'evidence_complete' WHERE id = $1`, [observationId]), '42501');
    });

    it('an observation cannot be inserted without its first revision (refused at COMMIT)', async () => {
      const o = await withFence();
      await refusedAtCommitOrStatement(
        inTx(runtime, (c: PoolClient) =>
          insertRow(c, 'observations', observationRow(o, { observationId: randomUUID(), revisionId: randomUUID() })),
        ),
      );
    });

    it('an unreferenced revision may be inserted ahead of time (it must be the next number); the pointer still needs its own move', async () => {
      // Documents the boundary: B1 has no code that creates revisions. This only shows what the schema allows.
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      await insertRow(runtime, 'observation_revisions', revisionRow(observationId, randomUUID(), 2));
      expect((await revOf(observationId)).revision_number).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('e. a finalized submission cannot be restarted (with the real foreign key present)', () => {
    it('generation + 1 is refused once observation_id is set, with or without clearing it', async () => {
      const o = newOwner();
      await seedFinalized(runtime, o);
      const restart = (set: string) =>
        runtime.query(`UPDATE capture_generation_fence SET ${set} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`, whereParams(o));
      await expectRule(restart(`generation = 2, last_state = 'evidence_pending'`), 'fence_finalized_immutable');
      await expectRule(restart(`generation = 2, last_state = 'evidence_pending', observation_id = NULL`), 'fence_finalized_immutable');
      await expectRule(restart('generation = 2'), 'fence_finalized_immutable');
      expect(await fenceOf(runtime, o)).toMatchObject({ generation: 1, last_state: 'finalized' });
    });

    it('the fence foreign key to observations exists (NOT VALID only when leftover rows predate it)', async () => {
      const { rows } = await migrator.query(
        `SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname = 'capture_generation_fence_observation_fk'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].def).toContain('FOREIGN KEY (user_id, resource_type, client_id, observation_id)');
      // whatever the flag, a new row is checked
      const o = await withFence();
      await expectCode(
        runtime.query(
          `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          [...whereParams(o), randomUUID()],
        ),
        '23503',
      );
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('f. privileges (application role capture_runtime)', () => {
    const TABLES = ['observations', 'observation_revisions', 'observation_images'];

    it('holds exactly INSERT and SELECT on the three tables, and UPDATE only on the two pointer columns', async () => {
      const { rows } = await migrator.query(
        `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
           FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND grantee = 'capture_runtime' AND table_name = ANY($1)
          GROUP BY table_name ORDER BY table_name`,
        [TABLES],
      );
      expect(rows).toEqual([
        { table_name: 'observation_images', privileges: 'INSERT,SELECT' },
        { table_name: 'observation_revisions', privileges: 'INSERT,SELECT' },
        { table_name: 'observations', privileges: 'INSERT,SELECT' },
      ]);
      const { rows: cols } = await migrator.query(
        `SELECT table_name, column_name FROM information_schema.column_privileges
          WHERE table_schema = 'public' AND grantee = 'capture_runtime' AND privilege_type = 'UPDATE' AND table_name = ANY($1)
          ORDER BY 1, 2`,
        [TABLES],
      );
      expect(cols).toEqual([
        { table_name: 'observations', column_name: 'current_revision_id' },
        { table_name: 'observations', column_name: 'revision_number' },
      ]);
    });

    it('the read-only role has SELECT only on the three tables; PUBLIC has nothing', async () => {
      const { rows } = await migrator.query(
        `SELECT DISTINCT grantee, privilege_type FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND table_name = ANY($1) AND grantee IN ('capture_readonly', 'PUBLIC')`,
        [TABLES],
      );
      expect(rows).toEqual([{ grantee: 'capture_readonly', privilege_type: 'SELECT' }]);
    });

    it('may use the business-id sequences (USAGE) but not set them', async () => {
      for (const seq of ['observations_business_id_seq', 'observation_revisions_business_id_seq', 'observation_images_business_id_seq']) {
        const { rows } = await migrator.query(
          `SELECT has_sequence_privilege('capture_runtime', $1, 'USAGE') AS usage,
                  has_sequence_privilege('capture_runtime', $1, 'UPDATE') AS upd,
                  has_sequence_privilege('capture_readonly', $1, 'USAGE') AS ro_usage`,
          [`public.${seq}`],
        );
        expect(rows[0]).toEqual({ usage: true, upd: false, ro_usage: false });
      }
      await expectCode(runtime.query(`SELECT setval('observations_business_id_seq', 1)`), '42501');
    });

    it.each(TABLES)('no DELETE and no TRUNCATE on %s', async (table) => {
      await expectCode(runtime.query(`DELETE FROM ${table}`), '42501');
      await expectCode(runtime.query(`TRUNCATE ${table}`), '42501');
    });

    it.each([
      ['ALTER TABLE ADD COLUMN', 'ALTER TABLE observations ADD COLUMN x int'],
      ['ALTER TABLE DROP CONSTRAINT', 'ALTER TABLE observation_images DROP CONSTRAINT observation_images_claim_fk'],
      ['DROP TABLE', 'DROP TABLE observation_revisions'],
      ['DROP TRIGGER', 'DROP TRIGGER observations_pointer_ct ON observations'],
      ['CREATE INDEX', 'CREATE INDEX should_not_exist ON observations (notes)'],
      ['ALTER SEQUENCE', 'ALTER SEQUENCE observations_business_id_seq RESTART'],
    ])('no DDL: %s', async (_label, statement) => {
      await expectCode(runtime.query(statement), '42501');
    });

    it.each(TABLES)('cannot disable or enable triggers on %s', async (table) => {
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`), '42501');
      await expectCode(runtime.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`), '42501');
    });

    it('cannot change session_replication_role (the trigger bypass), so the rules cannot be skipped', async () => {
      await expectCode(runtime.query('SET session_replication_role = replica'), '42501');
      await expectCode(runtime.query(`SET LOCAL session_replication_role = replica`), '42501');
    });

    it.each([
      ['observations', 'notes', `'x'`],
      ['observations', 'latitude', '1'],
      ['observations', 'user_id', `'someone'`],
      ['observations', 'submitted_at', 'now()'],
      ['observations', 'business_id', '1'],
      ['observation_revisions', 'snapshot', `'{}'::jsonb`],
      ['observation_revisions', 'revision_number', '9'],
      ['observation_images', 'size_bytes', '1'],
      ['observation_images', 'object_key', `'x'`],
      ['observation_images', 'sha256', `'${'0'.repeat(64)}'`],
    ])('column-level grants: no UPDATE of %s.%s', async (table, column, value) => {
      await expectCode(runtime.query(`UPDATE ${table} SET ${column} = ${value} WHERE false`), '42501');
    });

    it('the allowed statements work: INSERT, SELECT, and the pointer UPDATE', async () => {
      const o = await withFence();
      const { observationId } = await seedObservation(runtime, o);
      expect((await runtime.query('SELECT count(*)::int AS n FROM observations WHERE id = $1', [observationId])).rows[0].n).toBe(1);
      const second = randomUUID();
      await inTx(runtime, async (c: PoolClient) => {
        await insertRow(c, 'observation_revisions', revisionRow(observationId, second, 2));
        const r = await c.query('UPDATE observations SET current_revision_id = $2, revision_number = 2 WHERE id = $1', [observationId, second]);
        expect(r.rowCount).toBe(1);
      });
    });

    it('the new trigger functions are owned by the migration role with a fixed search_path', async () => {
      const { rows } = await migrator.query(
        `SELECT proname, pg_get_userbyid(proowner) AS owner, proconfig::text AS config FROM pg_proc
          WHERE pronamespace = 'public'::regnamespace AND (proname LIKE 'capture\\_obs%') ORDER BY 1`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(9);
      for (const r of rows) {
        expect(r.owner).toBe('capture_migrator');
        expect(r.config).toContain('search_path=pg_catalog, public');
      }
    });

    it('the read-only role can read but not write', async () => {
      // the read-only role is a NOLOGIN group role: check the privileges through the catalog instead of a login
      const { rows } = await migrator.query(
        `SELECT has_table_privilege('capture_readonly', 'observations', 'SELECT') AS sel,
                has_table_privilege('capture_readonly', 'observations', 'INSERT') AS ins,
                has_table_privilege('capture_readonly', 'observation_images', 'UPDATE') AS upd`,
      );
      expect(rows[0]).toEqual({ sel: true, ins: false, upd: false });
    });
  });
});
