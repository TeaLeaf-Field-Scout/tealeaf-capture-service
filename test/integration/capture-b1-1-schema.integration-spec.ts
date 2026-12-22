import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  TEST_DB,
  OTHER_ESTATE_ID,
  applyMigrations,
  cleanPending,
  claimRow,
  countRows,
  expectCode,
  expectRule,
  fenceOf,
  fenceRow,
  imageRow,
  inTx,
  insertRow,
  integrationEnabled,
  newObjectKey,
  newOwner,
  openPool,
  pendingRow,
  requireEnv,
  seedImageWithClaim,
  seedSubmission,
  sha256Of,
  whereParams,
  type Owner,
  seedObservation,
} from './support/capture-db';

const suite = integrationEnabled ? describe : describe.skip;

/** The pending row's expires_at at the moment it expired (synthetic). */
const EXPIRY_TIME = '2027-01-05T00:00:00Z';

/**
 * B1.1 schema behaviour against real PostgreSQL 17. All statements run as the application role
 * (capture_runtime) unless a test says "as the migration role": that is how the trigger rules are
 * proven independently of privileges (the owner has every privilege, so only a trigger can refuse).
 * Synthetic data only. Fence rows and claims can never be deleted, so each test uses fresh random ids.
 */
jest.setTimeout(30_000);

suite('Capture B1.1 schema (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator); // idempotent: a no-op when already applied
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });

  afterAll(async () => {
    if (runtime) {
      await cleanPending(runtime);
      await runtime.end();
    }
    await migrator?.end();
  });

  const setState = (o: Owner, state: string, extra = '') =>
    runtime.query(
      `UPDATE capture_generation_fence SET last_state = $4 ${extra} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
      [o.userId, o.resourceType, o.clientId, state],
    );
  const updateFence = (o: Owner, set: string, params: unknown[] = []) =>
    runtime.query(
      `UPDATE capture_generation_fence SET ${set} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
      [o.userId, o.resourceType, o.clientId, ...params],
    );
  const updatePending = (o: Owner, set: string, params: unknown[] = []) =>
    runtime.query(
      `UPDATE pending_submissions SET ${set} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
      [o.userId, o.resourceType, o.clientId, ...params],
    );
  const newFence = async (over: Record<string, unknown> = {}) => {
    const o = newOwner();
    await insertRow(runtime, 'capture_generation_fence', fenceRow(o, over));
    return o;
  };
  /** A fence row brought to `state` through permitted updates only. */
  const fenceInState = async (state: string) => {
    const o = await newFence();
    if (state === 'quarantined') await setState(o, state);
    if (state === 'expired') await setState(o, state, `, expired_at = '${EXPIRY_TIME}'`);
    if (state === 'finalized') {
      const { observationId } = await seedObservation(runtime, o);
      await setState(o, 'finalized', `, observation_id = '${observationId}'`);
    }
    return o;
  };

  // ---------------------------------------------------------------------------------------
  describe('A. Fence protection in every state', () => {
    const states = ['evidence_pending', 'quarantined', 'expired', 'finalized'];

    it.each(states)('DELETE is refused in state %s (migration role: only the trigger can refuse)', async (state) => {
      const o = await fenceInState(state);
      await expectRule(
        migrator.query(
          'DELETE FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(o),
        ),
        'fence_delete_forbidden',
      );
      expect((await fenceOf(runtime, o)).last_state).toBe(state);
    });

    it.each(states)('DELETE is refused in state %s for the application role too (privilege)', async (state) => {
      const o = await fenceInState(state);
      await expectCode(
        runtime.query(
          'DELETE FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(o),
        ),
        '42501',
      );
    });

    it('TRUNCATE is refused by the BEFORE TRUNCATE trigger (migration role, every referencing table listed)', async () => {
      const o = await newFence();
      // All four tables are listed so the foreign-key check passes and only the trigger can refuse.
      await expectRule(
        migrator.query(
          'TRUNCATE capture_generation_fence, pending_submissions, pending_images, object_key_claims, observations, observation_revisions, observation_images',
        ),
        'fence_truncate_forbidden',
      );
      expect(await fenceOf(runtime, o)).toBeDefined();
    });

    it('TRUNCATE is refused for the application role (privilege)', async () => {
      await expectCode(runtime.query('TRUNCATE capture_generation_fence'), '42501');
    });

    it('rejects an initial row that does not start at generation 1, evidence_pending, no observation', async () => {
      await expectRule(
        insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { generation: 2 })),
        'fence_initial_row_invalid',
      );
      await expectRule(
        insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { last_state: 'quarantined' })),
        'fence_initial_row_invalid',
      );
      await expectRule(
        insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { observation_id: randomUUID() })),
        'fence_initial_row_invalid',
      );
    });

    it('allows generation n to n+1 with evidence_pending and no observation', async () => {
      const o = await newFence();
      await updateFence(o, 'generation = 2, last_state = $4', ['evidence_pending']);
      expect((await fenceOf(runtime, o)).generation).toBe(2);
    });

    it('refuses a lowered generation', async () => {
      const o = await newFence();
      await updateFence(o, 'generation = 2');
      await expectRule(updateFence(o, 'generation = 1'), 'fence_generation_lowered');
      expect((await fenceOf(runtime, o)).generation).toBe(2);
    });

    it('refuses a skipped generation (n to n+2)', async () => {
      const o = await newFence();
      await expectRule(updateFence(o, 'generation = 3'), 'fence_generation_skipped');
      expect((await fenceOf(runtime, o)).generation).toBe(1);
    });

    it('refuses a generation change that does not return to evidence_pending', async () => {
      const o = await fenceInState('quarantined');
      await expectRule(updateFence(o, 'generation = 2'), 'fence_generation_bump_invalid');
    });

    it('refuses to change estate_id or division_id, or the key (trigger, as the migration role; privilege, as the application role)', async () => {
      const o = await newFence();
      const asMigrator = (set: string, value: string) =>
        migrator.query(
          `UPDATE capture_generation_fence SET ${set} = $4 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          [...whereParams(o), value],
        );
      await expectRule(asMigrator('estate_id', OTHER_ESTATE_ID), 'fence_scope_immutable');
      await expectRule(asMigrator('division_id', OTHER_ESTATE_ID), 'fence_scope_immutable');
      await expectRule(asMigrator('client_id', randomUUID()), 'fence_key_immutable');
      await expectCode(updateFence(o, 'estate_id = $4', [OTHER_ESTATE_ID]), '42501');
      await expectCode(updateFence(o, 'division_id = $4', [OTHER_ESTATE_ID]), '42501');
    });

    it('lets last_submission_version and last_manifest_version stay or increase, never decrease', async () => {
      const o = await newFence({ last_submission_version: 3, last_manifest_version: 2 });
      await updateFence(o, 'last_submission_version = 3, last_manifest_version = 4');
      await expectRule(updateFence(o, 'last_submission_version = 2'), 'fence_version_decreased');
      await expectRule(updateFence(o, 'last_manifest_version = 3'), 'fence_version_decreased');
    });

    it('sets observation_id once, only together with last_state finalized', async () => {
      const o = await newFence();
      const { observationId } = await seedObservation(runtime, o);
      await expectRule(updateFence(o, 'observation_id = $4', [observationId]), 'fence_observation_requires_finalized');
      await updateFence(o, `last_state = 'finalized', observation_id = $4`, [observationId]);
      expect((await fenceOf(runtime, o)).last_state).toBe('finalized');
    });

    it('after observation_id is set: no UPDATE of any column, no unsetting, no generation change', async () => {
      const o = await fenceInState('finalized');
      await expectRule(updateFence(o, 'observation_id = $4', [(await fenceOf(runtime, o)).observation_id]), 'fence_finalized_immutable');
      await expectRule(updateFence(o, 'observation_id = NULL'), 'fence_finalized_immutable');
      await expectRule(updateFence(o, 'last_manifest_version = 9'), 'fence_finalized_immutable');
      await expectRule(updateFence(o, 'generation = 2'), 'fence_finalized_immutable');
      await expectRule(updateFence(o, `last_state = 'evidence_pending'`), 'fence_finalized_immutable');
    });

    it('finalized without an observation_id is refused by the table CHECK', async () => {
      const o = await newFence();
      await expectCode(setState(o, 'finalized'), '23514');
    });

    describe('fence expired_at', () => {
      const expireWithTime = (o: Owner, extra = 'last_state = $4, expired_at = now()', params: unknown[] = ['expired']) =>
        updateFence(o, extra, params);
      const expiredAtOf = async (o: Owner) => (await fenceOf(runtime, o)).expired_at as Date | null;

      it('is null on a new row and stays null while the state changes to anything but expired', async () => {
        const o = await newFence();
        expect(await expiredAtOf(o)).toBeNull();
        await setState(o, 'quarantined');
        expect(await expiredAtOf(o)).toBeNull();
      });

      it.each(['evidence_pending', 'quarantined'])('may be set when last_state changes to expired from %s, in the same UPDATE', async (from) => {
        const o = await fenceInState(from);
        await expireWithTime(o);
        expect(await expiredAtOf(o)).toBeInstanceOf(Date);
        expect((await fenceOf(runtime, o)).last_state).toBe('expired');
      });

      it('refuses to set it without a change of last_state', async () => {
        const o = await newFence();
        await expectRule(updateFence(o, 'expired_at = now()'), 'fence_expired_at_requires_expiry_change');
      });

      it('refuses to set it together with a change to a state other than expired', async () => {
        const o = await newFence();
        await expectRule(
          expireWithTime(o, 'last_state = $4, expired_at = now()', ['quarantined']),
          'fence_expired_at_requires_expiry_change',
        );
        const f = await newFence();
        const { observationId } = await seedObservation(runtime, f);
        await expectRule(
          updateFence(f, `last_state = 'finalized', observation_id = '${observationId}', expired_at = now()`),
          'fence_expired_at_requires_expiry_change',
        );
      });

      it('holds the pending row expiry time (the value of expires_at when it expired), not the time of the sweep', async () => {
        const o = await fenceInState('evidence_pending');
        await expireWithTime(o, 'last_state = $4, expired_at = $5', ['expired', EXPIRY_TIME]);
        expect((await expiredAtOf(o))?.toISOString()).toBe('2027-01-05T00:00:00.000Z');
      });

      it('is required when expired: a change to expired without it is refused (table CHECK)', async () => {
        const o = await newFence();
        await expectCode(setState(o, 'expired'), '23514');
        expect((await fenceOf(runtime, o)).last_state).toBe('evidence_pending');
        const q = await fenceInState('quarantined');
        await expectCode(setState(q, 'expired'), '23514');
      });

      it('cannot be set on an already expired row that somehow lacks it, and a new expired row cannot be inserted', async () => {
        await expectRule(
          insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { last_state: 'expired' })),
          'fence_initial_row_invalid',
        );
      });

      it('is set only once: never changed or cleared afterwards', async () => {
        const o = await newFence();
        await expireWithTime(o);
        await expectRule(updateFence(o, `expired_at = now() + interval '1 day'`), 'fence_expired_at_immutable');
        await expectRule(updateFence(o, 'expired_at = NULL'), 'fence_expired_at_immutable');
        await expectRule(updateFence(o, 'last_manifest_version = 2, expired_at = NULL'), 'fence_expired_at_immutable');
        expect(await expiredAtOf(o)).toBeInstanceOf(Date);
      });

      it('must be null in every state but expired (table CHECK)', async () => {
        await expectCode(
          insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { expired_at: '2026-12-29T00:00:00Z' })),
          '23514',
        );
        await expectRule(
          insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { last_state: 'expired', expired_at: '2026-12-29T00:00:00Z' })),
          'fence_initial_row_invalid', // a new row cannot start expired
        );
        const o = await newFence();
        await expectCode(updateFence(o, `expired_at = now(), last_state = 'evidence_pending'`), '23514'); // refused (trigger or CHECK)
      });

      it('is cleared by a restart (generation + 1, evidence_pending): the only change after it is set', async () => {
        const o = await newFence();
        await expireWithTime(o);
        await expectRule(
          updateFence(o, `generation = 2, last_state = 'evidence_pending'`),
          'fence_expired_at_not_cleared_on_restart',
        );
        await updateFence(o, `generation = 2, last_state = 'evidence_pending', expired_at = NULL`);
        const row = await fenceOf(runtime, o);
        expect(row.generation).toBe(2);
        expect(row.expired_at).toBeNull();
      });

      it('may be set again when the next generation expires, and not before', async () => {
        const o = await newFence();
        await expireWithTime(o);
        await updateFence(o, `generation = 2, last_state = 'evidence_pending', expired_at = NULL`);
        await expectRule(updateFence(o, 'expired_at = now()'), 'fence_expired_at_requires_expiry_change');
        await expireWithTime(o);
        expect(await expiredAtOf(o)).toBeInstanceOf(Date);
      });

      it('the CHECK is enforced for new and updated rows even though old rows were not validated', async () => {
        const { rows } = await migrator.query(
          `SELECT convalidated FROM pg_constraint WHERE conname = 'capture_generation_fence_expired_at_required_ck'`,
        );
        expect(rows).toHaveLength(1); // validated or NOT VALID depending on leftover rows; both enforce new writes
        const o = await newFence();
        await expectCode(setState(o, 'expired'), '23514');
      });
    });

    it('observation_id is unique across fence rows, and can only be the observation of the same submission (real FK)', async () => {
      const a = await newFence();
      const b = await newFence();
      const { observationId } = await seedObservation(runtime, a);
      await updateFence(a, `last_state = 'finalized', observation_id = $4`, [observationId]);
      // b cannot take a's observation: the composite foreign key carries b's own identity, and the unique constraint fires first.
      await expectCode(updateFence(b, `last_state = 'finalized', observation_id = $4`, [observationId]), '23505');
      // An observation of a third submission (not yet in the fence row) is refused by the foreign key.
      const c = await newFence();
      const d = await newFence();
      const dObs = await seedObservation(runtime, d);
      await expectCode(updateFence(c, `last_state = 'finalized', observation_id = $4`, [dObs.observationId]), '23503');
      // A random id that points at no observation is refused as well.
      const e = await newFence();
      await expectCode(updateFence(e, `last_state = 'finalized', observation_id = $4`, [randomUUID()]), '23503');
    });

    it.each([
      ['evidence_pending', 'quarantined', true],
      ['evidence_pending', 'expired', true],
      ['evidence_pending', 'finalized', true],
      ['quarantined', 'evidence_pending', true],
      ['quarantined', 'expired', true],
      ['quarantined', 'finalized', false],
      ['expired', 'evidence_pending', false],
      ['expired', 'quarantined', false],
      ['expired', 'finalized', false],
      ['finalized', 'evidence_pending', false],
      ['finalized', 'quarantined', false],
      ['finalized', 'expired', false],
    ])('fence last_state %s -> %s permitted: %s', async (from, to, permitted) => {
      const o = await fenceInState(from);
      // A finalized fence row already has its observation: the BEFORE trigger refuses before the foreign key looks.
      const observationId =
        to !== 'finalized' ? undefined : from === 'finalized' ? randomUUID() : (await seedObservation(runtime, o)).observationId;
      const extra =
        to === 'finalized' ? `, observation_id = '${observationId}'` : to === 'expired' ? `, expired_at = '${EXPIRY_TIME}'` : '';
      const attempt = setState(o, to, extra);
      if (permitted) {
        await attempt;
        expect((await fenceOf(runtime, o)).last_state).toBe(to);
      } else {
        await expect(attempt).rejects.toThrow(/capture_rule:fence_(state_transition_forbidden|finalized_immutable)/);
      }
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('B. Generation consistency (checked at COMMIT)', () => {
    it('refuses a pending row whose generation differs from the fence, at COMMIT', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(
        inTx(runtime, async (c) => {
          await insertRow(c, 'pending_submissions', pendingRow(o, { generation: 2 })); // statement succeeds: deferred
        }),
        '23503',
      );
      expect(await countRows(runtime, 'pending_submissions', o)).toBe(0);
    });

    it('refuses an image whose generation differs from its pending row, at COMMIT', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(
        inTx(runtime, async (c) => {
          await insertRow(c, 'pending_images', imageRow(o, randomUUID(), { generation: 2 }));
        }),
        '23503',
      );
      expect(await countRows(runtime, 'pending_images', o)).toBe(0);
    });

    it('refuses a restart that forgets to delete the old pending row, at COMMIT', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(
        inTx(runtime, async (c) => {
          await c.query(
            `UPDATE capture_generation_fence SET generation = 2, last_state = 'evidence_pending'
              WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
            whereParams(o),
          );
          // the old pending row (generation 1) is still there
        }),
        '23503',
      );
      expect((await fenceOf(runtime, o)).generation).toBe(1);
    });

    it('also refuses a restart that inserts the new pending row without deleting the old one', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expect(
        inTx(runtime, async (c) => {
          await c.query(
            `UPDATE capture_generation_fence SET generation = 2 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
            whereParams(o),
          );
          await insertRow(c, 'pending_submissions', pendingRow(o, { generation: 2 }));
        }),
      ).rejects.toMatchObject({ code: '23505' }); // primary key (one pending row per key)
    });

    it('accepts a correct restart: delete the old row (images cascade), generation + 1, insert the new rows', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      const imageId = randomUUID();
      await seedImageWithClaim(runtime, o, imageId);
      await inTx(runtime, async (c) => {
        // old unfinalized evidence claims become deletion claims
        await c.query(
          `UPDATE object_key_claims SET kind = 'deletion'
            WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND kind = 'evidence' AND finalized = false`,
          whereParams(o),
        );
        await c.query(
          'DELETE FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(o),
        );
        await c.query(
          `UPDATE capture_generation_fence SET generation = 2, last_state = 'evidence_pending'
            WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND generation = 1`,
          whereParams(o),
        );
        await insertRow(c, 'pending_submissions', pendingRow(o, { generation: 2 }));
        await insertRow(c, 'pending_images', imageRow(o, imageId, { generation: 2 }));
      });
      expect((await fenceOf(runtime, o)).generation).toBe(2);
      const { rows } = await runtime.query(
        'SELECT generation FROM pending_images WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
        whereParams(o),
      );
      expect(rows).toEqual([{ generation: 2 }]);
    });

    it('refuses an image manifest_version greater than its pending row, at COMMIT', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectRule(
        inTx(runtime, async (c) => {
          await insertRow(c, 'pending_images', imageRow(o, randomUUID(), { manifest_version: 2 }));
        }),
        'image_manifest_version_ahead_of_pending',
      );
    });

    it('accepts a higher image manifest_version when the pending row is raised in the same transaction (either order)', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await inTx(runtime, async (c) => {
        await insertRow(c, 'pending_images', imageRow(o, randomUUID(), { manifest_version: 2 }));
        await c.query(
          'UPDATE pending_submissions SET manifest_version = 2 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(o),
        );
      });
      expect(await countRows(runtime, 'pending_images', o)).toBe(1);
    });

    it('refuses lowering the pending manifest_version below an existing image, at COMMIT', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await insertRow(runtime, 'pending_submissions', pendingRow(o, { manifest_version: 2 }));
      await insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { manifest_version: 2 }));
      await expectRule(updatePending(o, 'manifest_version = 1'), 'image_manifest_version_ahead_of_pending');
    });

    it('refuses to change the generation of a pending row (a new generation is a new row)', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(updatePending(o, 'generation = 2'), '42501'); // not granted to the application role
      await expectRule(
        migrator.query(
          'UPDATE pending_submissions SET generation = 2 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(o),
        ),
        'pending_generation_immutable',
      );
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('C. Claim ownership', () => {
    const attach = (o: Owner, imageId: string, objectKey: string) =>
      runtime.query(
        `UPDATE pending_images SET object_key = $5
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
        [o.userId, o.resourceType, o.clientId, imageId, objectKey],
      );

    /** An unattached evidence claim owned by `owner`'s declared image `imageId`. */
    const claimed = async () => {
      const owner = newOwner();
      await seedSubmission(runtime, owner);
      const imageId = randomUUID();
      const key = newObjectKey();
      await insertRow(runtime, 'object_key_claims', claimRow(owner, imageId, key));
      await insertRow(runtime, 'pending_images', imageRow(owner, imageId));
      return { owner, imageId, key };
    };

    it('accepts attaching the key to the image that owns the claim', async () => {
      const owner = newOwner();
      await seedSubmission(runtime, owner);
      const imageId = randomUUID();
      const key = newObjectKey();
      await insertRow(runtime, 'object_key_claims', claimRow(owner, imageId, key));
      await insertRow(runtime, 'pending_images', imageRow(owner, imageId));
      await attach(owner, imageId, key);
      const { rows } = await runtime.query('SELECT object_key FROM pending_images WHERE client_image_id = $1', [imageId]);
      expect(rows[0].object_key).toBe(key);
    });

    it('refuses a key claimed by another user', async () => {
      const { key } = await claimed();
      const other = newOwner();
      await seedSubmission(runtime, other);
      const imageId = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(other, imageId));
      await expectCode(attach(other, imageId, key), '23503');
    });

    it('refuses a key claimed by another client (same user)', async () => {
      const { owner, key } = await claimed();
      const otherClient: Owner = { ...owner, clientId: randomUUID() };
      await seedSubmission(runtime, otherClient);
      const imageId = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(otherClient, imageId));
      await expectCode(attach(otherClient, imageId, key), '23503');
    });

    it('refuses a key claimed by another image (same user and client)', async () => {
      const { owner, key } = await claimed();
      const second = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(owner, second));
      await expectCode(attach(owner, second, key), '23503');
    });

    it('one key cannot serve two images: once attached, a second image cannot take it (unique object_key)', async () => {
      const { owner, imageId, key } = await claimed();
      await attach(owner, imageId, key);
      const second = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(owner, second));
      await expectCode(attach(owner, second, key), '23505');
    });

    it('refuses a key claimed for another generation', async () => {
      const owner = newOwner();
      await seedSubmission(runtime, owner);
      const imageId = randomUUID();
      const oldKey = await seedImageWithClaim(runtime, owner, imageId, 1);
      // restart: generation 2, the same clientImageId is declared again
      await inTx(runtime, async (c) => {
        await c.query(
          `UPDATE object_key_claims SET kind = 'deletion' WHERE object_key = $1`,
          [oldKey],
        );
        await c.query(
          'DELETE FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(owner),
        );
        await c.query(
          `UPDATE capture_generation_fence SET generation = 2 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          whereParams(owner),
        );
        await insertRow(c, 'pending_submissions', pendingRow(owner, { generation: 2 }));
        await insertRow(c, 'pending_images', imageRow(owner, imageId, { generation: 2 }));
      });
      await expectCode(attach(owner, imageId, oldKey), '23503');
    });

    it('declares object_key unique on pending_images', async () => {
      const { rows } = await runtime.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'pending_images_object_key_uq' AND contype = 'u'`,
      );
      expect(rows).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('D. Transitions (table driven)', () => {
    const imageStatuses = ['declared', 'validated', 'rejected', 'deleted'] as const;
    const imagePermitted = new Set([
      'declared>validated',
      'declared>rejected',
      'declared>deleted',
      'validated>rejected',
      'validated>deleted',
    ]);
    const imagePairs = imageStatuses.flatMap((from) =>
      imageStatuses.filter((to) => to !== from).map((to) => [from, to] as const),
    );

    /** A declared image with an evidence claim, moved to `status` by permitted steps only. */
    const imageIn = async (status: string) => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      const imageId = randomUUID();
      const key = await seedImageWithClaim(runtime, o, imageId);
      const move = (to: string) =>
        inTx(runtime, async (c) => {
          if (to === 'rejected' || to === 'deleted') {
            await c.query(`UPDATE object_key_claims SET kind = 'deletion' WHERE object_key = $1`, [key]);
          }
          await c.query(
            `UPDATE pending_images SET status = $5 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
            [o.userId, o.resourceType, o.clientId, imageId, to],
          );
        });
      if (status !== 'declared') await move(status === 'validated' ? 'validated' : status);
      return { o, imageId, key, move };
    };

    it.each(imagePairs)('image status %s -> %s', async (from, to) => {
      const { o, imageId, move } = await imageIn(from);
      const attempt = move(to);
      if (imagePermitted.has(`${from}>${to}`)) {
        await attempt;
        const { rows } = await runtime.query(
          'SELECT status FROM pending_images WHERE client_image_id = $1 AND user_id = $2',
          [imageId, o.userId],
        );
        expect(rows[0].status).toBe(to);
      } else {
        await expectRule(attempt, 'image_status_transition_forbidden');
      }
    });

    it('declared -> validated needs an unfinalized evidence claim owned by the image', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      const imageId = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(o, imageId));
      const validate = () =>
        runtime.query(
          `UPDATE pending_images SET status = 'validated' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
          [o.userId, o.resourceType, o.clientId, imageId],
        );
      await expectRule(validate(), 'image_validate_requires_claim');

      const key = newObjectKey();
      await insertRow(runtime, 'object_key_claims', claimRow(o, imageId, key, { kind: 'deletion' }));
      await runtime.query(
        `UPDATE pending_images SET object_key = $5 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
        [o.userId, o.resourceType, o.clientId, imageId, key],
      );
      await expectRule(validate(), 'image_validate_claim_invalid'); // deletion claim

      const finalizedKey = newObjectKey();
      const second = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(o, second));
      await insertRow(runtime, 'object_key_claims', claimRow(o, second, finalizedKey));
      await runtime.query(`UPDATE object_key_claims SET finalized = true WHERE object_key = $1`, [finalizedKey]);
      await runtime.query(
        `UPDATE pending_images SET object_key = $5 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
        [o.userId, o.resourceType, o.clientId, second, finalizedKey],
      );
      await expectRule(
        runtime.query(
          `UPDATE pending_images SET status = 'validated' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
          [o.userId, o.resourceType, o.clientId, second],
        ),
        'image_validate_claim_invalid', // finalized claim
      );
    });

    it('refuses to change the declared hash, size or content type (hash and size stay equal to the declaration)', async () => {
      const { o, imageId } = await imageIn('declared');
      for (const set of [`sha256 = '${sha256Of('other')}'`, 'size_bytes = 1', `content_type = 'other'`]) {
        await expectRule(
          migrator.query(
            `UPDATE pending_images SET ${set} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
            [o.userId, o.resourceType, o.clientId, imageId],
          ),
          'image_declaration_immutable',
        );
      }
    });

    it('rejecting an image without turning its claim into a deletion claim is refused at COMMIT', async () => {
      const { o, imageId } = await imageIn('declared');
      await expectRule(
        inTx(runtime, (c) =>
          c.query(
            `UPDATE pending_images SET status = 'rejected' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
            [o.userId, o.resourceType, o.clientId, imageId],
          ),
        ),
        'image_discard_requires_deletion_claim',
      );
    });

    it('rejecting or deleting an image is refused once the pending row is finalized', async () => {
      const { o, imageId, key } = await imageIn('declared');
      await updatePending(o, `state = 'finalized'`);
      await expectRule(
        inTx(runtime, async (c) => {
          await c.query(`UPDATE object_key_claims SET kind = 'deletion' WHERE object_key = $1`, [key]);
          await c.query(
            `UPDATE pending_images SET status = 'deleted' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 AND client_image_id = $4`,
            [o.userId, o.resourceType, o.clientId, imageId],
          );
        }),
        'image_discard_after_finalized',
      );
    });

    it('a new image is always declared', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectRule(
        insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { status: 'validated' })),
        'image_initial_status_invalid',
      );
    });

    // Claim states: E0 = evidence/not finalized, E1 = evidence/finalized, D0 = deletion/not finalized.
    // (deletion + finalized is also refused by the table CHECK; the trigger fires first.)
    const claimStates = {
      E0: { kind: 'evidence', finalized: false },
      E1: { kind: 'evidence', finalized: true },
      D0: { kind: 'deletion', finalized: false },
      D1: { kind: 'deletion', finalized: true },
    } as const;
    const claimIn = async (state: 'E0' | 'E1' | 'D0') => {
      const o = newOwner();
      const key = newObjectKey();
      await insertRow(runtime, 'object_key_claims', claimRow(o, randomUUID(), key));
      if (state === 'E1') await runtime.query(`UPDATE object_key_claims SET finalized = true WHERE object_key = $1`, [key]);
      if (state === 'D0') await runtime.query(`UPDATE object_key_claims SET kind = 'deletion' WHERE object_key = $1`, [key]);
      return key;
    };
    const claimPairs: [keyof typeof claimStates, keyof typeof claimStates, string | null][] = [
      ['E0', 'E1', null],
      ['E0', 'D0', null],
      ['E0', 'D1', 'claim_finalize_requires_evidence'],
      ['E1', 'E0', 'claim_finalized_immutable'],
      ['E1', 'D0', 'claim_finalized_immutable'],
      ['E1', 'D1', 'claim_finalized_immutable'],
      ['D0', 'E0', 'claim_kind_transition_forbidden'],
      ['D0', 'E1', 'claim_kind_transition_forbidden'],
      ['D0', 'D1', 'claim_finalize_requires_evidence'],
    ];
    it.each(claimPairs)('claim %s -> %s (refusal: %s)', async (from, to, refusal) => {
      const key = await claimIn(from as 'E0' | 'E1' | 'D0');
      const { kind, finalized } = claimStates[to];
      const attempt = runtime.query(`UPDATE object_key_claims SET kind = $2, finalized = $3 WHERE object_key = $1`, [
        key,
        kind,
        finalized,
      ]);
      if (refusal === null) await attempt;
      else await expectRule(attempt, refusal);
    });

    it('claim: owner columns never change, a finalized claim cannot be deleted, insert as finalized is refused', async () => {
      const key = await claimIn('E0');
      await expectRule(
        migrator.query(`UPDATE object_key_claims SET user_id = 'someone-else' WHERE object_key = $1`, [key]),
        'claim_owner_immutable',
      );
      await expectRule(
        insertRow(runtime, 'object_key_claims', claimRow(newOwner(), randomUUID(), newObjectKey(), { finalized: true })),
        'claim_insert_finalized_forbidden',
      );
      const finalizedKey = await claimIn('E1');
      await expectRule(
        migrator.query('DELETE FROM object_key_claims WHERE object_key = $1', [finalizedKey]),
        'claim_finalized_delete_forbidden',
      );
      await expectCode(runtime.query('DELETE FROM object_key_claims WHERE object_key = $1', [key]), '42501');
    });

    // Pending state.
    const pendingStates = ['evidence_pending', 'quarantined', 'expired', 'finalized'] as const;
    const pendingPermitted = new Set([
      'evidence_pending>quarantined',
      'evidence_pending>expired',
      'evidence_pending>finalized',
      'quarantined>evidence_pending',
      'quarantined>expired',
    ]);
    const pendingPairs = pendingStates.flatMap((from) =>
      pendingStates.filter((to) => to !== from).map((to) => [from, to] as const),
    );
    it.each(pendingPairs)('pending state %s -> %s', async (from, to) => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      if (from !== 'evidence_pending') await updatePending(o, 'state = $4', [from]);
      // quarantined -> evidence_pending is a replace with a different photo: the manifest version rises
      const set = from === 'quarantined' && to === 'evidence_pending' ? 'state = $4, manifest_version = 2' : 'state = $4';
      const attempt = updatePending(o, set, [to]);
      if (pendingPermitted.has(`${from}>${to}`)) {
        await attempt;
        const { rows } = await runtime.query(
          'SELECT state FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
          whereParams(o),
        );
        expect(rows[0].state).toBe(to);
      } else {
        await expectRule(attempt, 'pending_state_transition_forbidden');
      }
    });

    it('quarantined -> evidence_pending without a new manifest version is refused', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await updatePending(o, `state = 'quarantined'`);
      await expectRule(
        updatePending(o, `state = 'evidence_pending'`),
        'pending_quarantine_release_requires_new_manifest',
      );
    });

    it('a pending row is always inserted as evidence_pending', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectRule(
        insertRow(runtime, 'pending_submissions', pendingRow(o, { state: 'finalized' })),
        'pending_initial_state_invalid',
      );
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('E. Constraints', () => {
    const goodUuid = randomUUID();
    const badClientIds = [
      goodUuid.toUpperCase(), // not lowercase
      '7f3b2c1e-4a5d-1e6f-8a9b-0c1d2e3f4a5b', // version 1, not 4
      '7f3b2c1e-4a5d-4e6f-0a9b-0c1d2e3f4a5b', // bad variant
      '7f3b2c1e4a5d4e6f8a9b0c1d2e3f4a5b', // no hyphens
      'not-a-uuid',
      '',
      ` ${goodUuid}`,
    ];

    it.each(badClientIds)('fence refuses client_id %j', async (bad) => {
      const o = { ...newOwner(), clientId: bad };
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(o)), '23514');
    });

    it.each(badClientIds)('image and claim refuse client_image_id %j', async (bad) => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, bad)), '23514');
      await expectCode(insertRow(runtime, 'object_key_claims', claimRow(o, bad, newObjectKey())), '23514');
    });

    it('pending submissions and claims refuse a bad client_id', async () => {
      const o = { ...newOwner(), clientId: 'BAD' };
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o)), '23514');
      await expectCode(insertRow(runtime, 'object_key_claims', claimRow(o, randomUUID(), newObjectKey())), '23514');
    });

    it.each(['bad-uuid', '', '5B1C3F0A-2D4E-4B6A-8C7D-9E0F1A2B3C4', 'EST-000002'])('fence refuses estate_id %j', async (bad) => {
      await expect(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { estate_id: bad }))).rejects.toMatchObject({
        code: '22P02',
      });
    });
    it('fence refuses a bad division_id and null scope', async () => {
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { division_id: 'x' })), '22P02');
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { estate_id: null })), '23502');
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { division_id: null })), '23502');
    });

    it.each([
      ['63 characters', 'a'.repeat(63)],
      ['65 characters', 'a'.repeat(65)],
      ['uppercase', 'A'.repeat(64)],
      ['non-hex', 'g'.repeat(64)],
      ['empty', ''],
    ])('image refuses sha256 (%s)', async (_label, bad) => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { sha256: bad })), '23514');
    });

    it.each([0, -1, -1000])('image refuses size_bytes %d', async (bad) => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { size_bytes: bad })), '23514');
    });

    it('refuses generation below 1 and versions below 1 on every table', async () => {
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { generation: 0 })), '23514');
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { last_submission_version: 0 })), '23514');
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(newOwner(), { last_manifest_version: 0 })), '23514');
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { generation: 0 })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { submission_version: 0 })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { manifest_version: 0 })), '23514');
      await insertRow(runtime, 'pending_submissions', pendingRow(o));
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { generation: 0 })), '23514');
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { manifest_version: 0 })), '23514');
      await expectCode(insertRow(runtime, 'object_key_claims', claimRow(o, randomUUID(), newObjectKey(), { generation: 0 })), '23514');
      await expectCode(insertRow(runtime, 'object_key_claims', claimRow(o, randomUUID(), newObjectKey(), { reappeared: -1 })), '23514');
    });

    it('refuses bad enumeration values', async () => {
      const o = newOwner();
      await expectCode(insertRow(runtime, 'capture_generation_fence', fenceRow(o, { last_state: 'open' })), '23514');
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { state: 'open' })), '23514');
      await insertRow(runtime, 'pending_submissions', pendingRow(o));
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, randomUUID(), { status: 'uploaded' })), '23514');
      await expectCode(insertRow(runtime, 'object_key_claims', claimRow(o, randomUUID(), newObjectKey(), { kind: 'other' })), '23514');
    });

    it('refuses a finalized claim that is not an evidence claim', async () => {
      await expectCode(
        insertRow(runtime, 'object_key_claims', claimRow(newOwner(), randomUUID(), newObjectKey(), { kind: 'deletion', finalized: true })),
        '23514',
      );
    });

    it('refuses bad metadata: details must be an object or null, notes at most 500 characters, no NULL symptom, no NaN coordinate', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { details: JSON.stringify([1, 2]) })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { details: JSON.stringify('text') })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { notes: 'x'.repeat(501) })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { symptom_ids: ['a', null] })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { latitude: 'NaN' })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { longitude: 'Infinity' })), '23514');
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { catalog_version: null })), '23502');
    });

    it.each([
      ['accuracy -0.1', { location_accuracy_meters: -0.1 }],
      ['accuracy NaN', { location_accuracy_meters: 'NaN' }],
      ['accuracy Infinity', { location_accuracy_meters: 'Infinity' }],
      ['source gps', { location_source: 'gps' }],
      ['source empty', { location_source: '' }],
      ['offset 841', { captured_at_utc_offset_minutes: 841 }],
      ['offset -841', { captured_at_utc_offset_minutes: -841 }],
      ['latitude 90.0001', { latitude: 90.0001 }],
      ['latitude -90.0001', { latitude: -90.0001 }],
      ['longitude 180.0001', { longitude: 180.0001 }],
      ['longitude -180.0001', { longitude: -180.0001 }],
    ])('refuses out-of-range location or offset: %s', async (_label, over) => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, over)), '23514');
    });

    it.each([
      ['accuracy 0', { location_accuracy_meters: 0 }],
      ['accuracy 8.5 (numeric keeps the decimals)', { location_accuracy_meters: '8.5' }],
      ['offset 840', { captured_at_utc_offset_minutes: 840 }],
      ['offset -840', { captured_at_utc_offset_minutes: -840 }],
      ['offset 0', { captured_at_utc_offset_minutes: 0 }],
      ['latitude 90 and longitude 180', { latitude: 90, longitude: 180 }],
      ['latitude -90 and longitude -180', { latitude: -90, longitude: -180 }],
    ])('accepts the boundary: %s', async (_label, over) => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await insertRow(runtime, 'pending_submissions', pendingRow(o, over));
      expect(await countRows(runtime, 'pending_submissions', o)).toBe(1);
    });

    it.each(['location_accuracy_meters', 'location_source', 'captured_at_utc_offset_minutes'])('requires %s (not null)', async (column) => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o, { [column]: null })), '23502');
    });

    it('a replace may rewrite the location columns and the offset (UPDATE granted); out-of-range values stay refused', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await updatePending(o, `location_accuracy_meters = 3.25, location_source = 'device', captured_at_utc_offset_minutes = -300, latitude = 1, longitude = 2`);
      const { rows } = await runtime.query(
        'SELECT location_accuracy_meters::text AS a, captured_at_utc_offset_minutes AS m FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
        whereParams(o),
      );
      expect(rows[0]).toEqual({ a: '3.25', m: -300 });
      await expectCode(updatePending(o, 'captured_at_utc_offset_minutes = 900'), '23514');
      await expectCode(updatePending(o, 'location_accuracy_meters = -1'), '23514');
      await expectCode(updatePending(o, `location_source = 'manual'`), '23514');
      await expectCode(updatePending(o, 'latitude = 91'), '23514');
    });

    it('accepts the boundary values: 500-character notes, empty symptom list, object details', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await insertRow(
        runtime,
        'pending_submissions',
        pendingRow(o, { notes: 'x'.repeat(500), symptom_ids: [], details: JSON.stringify({ leafSurface: 'upper' }) }),
      );
      expect(await countRows(runtime, 'pending_submissions', o)).toBe(1);
    });

    it('refuses a second pending row for the same key and a duplicate image id', async () => {
      const o = newOwner();
      await seedSubmission(runtime, o);
      await expectCode(insertRow(runtime, 'pending_submissions', pendingRow(o)), '23505');
      const imageId = randomUUID();
      await insertRow(runtime, 'pending_images', imageRow(o, imageId));
      await expectCode(insertRow(runtime, 'pending_images', imageRow(o, imageId)), '23505');
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('H. Foreign-key checks and a FOR UPDATE lock on the fence', () => {
    it('child inserts do not conflict with a FOR UPDATE the same transaction already holds on the fence row', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      await inTx(runtime, async (c) => {
        await c.query('SET LOCAL lock_timeout = 1500'); // a self-conflict would fail here instead of hanging
        const locked = await c.query(
          'SELECT 1 FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 FOR UPDATE',
          whereParams(o),
        );
        expect(locked.rowCount).toBe(1);
        await insertRow(c, 'pending_submissions', pendingRow(o));
        await insertRow(c, 'pending_images', imageRow(o, randomUUID()));
        await c.query('SET CONSTRAINTS ALL IMMEDIATE'); // run the foreign-key checks now, while the lock is held
      });
      expect(await countRows(runtime, 'pending_images', o)).toBe(1);
    });

    it('another transaction inserting a pending row waits on the fence lock: the check runs at COMMIT and honours lock_timeout', async () => {
      const o = newOwner();
      await insertRow(runtime, 'capture_generation_fence', fenceRow(o));
      const holder = await runtime.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          'SELECT 1 FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 FOR UPDATE',
          whereParams(o),
        );
        await expectCode(
          inTx(runtime, async (c) => {
            await c.query('SET LOCAL lock_timeout = 400');
            await insertRow(c, 'pending_submissions', pendingRow(o)); // the statement itself does not wait (deferred check)
          }),
          '55P03',
        );
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect(await countRows(runtime, 'pending_submissions', o)).toBe(0);
    });
  });
});
