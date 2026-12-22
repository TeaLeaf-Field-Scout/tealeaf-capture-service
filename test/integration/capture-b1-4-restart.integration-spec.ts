import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  TEST_DB,
  applyMigrations,
  fenceOf,
  newOwner,
  openPool,
  requireEnv,
  seedImageWithClaim,
  seedObservation,
  whereParams,
  type Owner,
} from './support/capture-db';
import { isRowLocked, keyParams, newEntryKey, reserve, sleep, takeover, type EntryKey } from './support/idempotency-sql';
import { createSubmission, expireSweep, restartSubmission } from './support/restart-sql';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;

jest.setTimeout(40_000);

const PAST = '2020-01-01T00:00:00Z';
const FUTURE = '2099-01-01T00:00:00Z';

/**
 * Team Leader condition 6: restart, case A (an expired pending row still exists; last_state may still say
 * evidence_pending) and case B (the tombstone was deleted; the fence says expired), with races between create,
 * restart and the expire sweep on two connections. The shapes live in support/restart-sql.ts. As runtime role.
 * The lock order of the REAL B2 operations is proven in B2.
 */
suite('Capture B1.4 restart, sweep and create (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;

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

  /** A submission with `photos` images; its pending row expires at `expiresAt`. A restart entry is reserved. */
  const submission = async (expiresAt: string, photos = 2) => {
    const owner = newOwner();
    expect(await createSubmission(runtime, owner, { pendingOverrides: { expires_at: expiresAt, last_activity_at: PAST } })).toBe(true);
    const keys: string[] = [];
    for (let i = 0; i < photos; i += 1) keys.push(await seedImageWithClaim(runtime, owner, randomUUID()));
    const key = newEntryKey(owner.userId, 'restart');
    expect(await reserve(runtime, key, { clientId: owner.clientId })).toBe(true);
    return { owner, keys, key };
  };
  const reserveMore = async (owner: Owner) => {
    const key = newEntryKey(owner.userId, 'restart');
    expect(await reserve(runtime, key, { clientId: owner.clientId })).toBe(true);
    return key;
  };
  const pendingOf = async (o: Owner) =>
    (await runtime.query('SELECT generation, state FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(o))).rows;
  const imageCount = async (o: Owner) =>
    (await runtime.query('SELECT count(*)::int AS n FROM pending_images WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(o))).rows[0].n as number;
  const kindsOf = async (keys: string[]) =>
    (await runtime.query('SELECT kind FROM object_key_claims WHERE object_key = ANY($1)', [keys])).rows.map((r) => r.kind as string);
  const entryState = async (key: EntryKey) =>
    (await runtime.query('SELECT state FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3', keyParams(key))).rows[0].state as string;

  // ---------------------------------------------------------------------------------------
  describe('create', () => {
    it('two concurrent creates of the same key: exactly one wins (ON CONFLICT DO NOTHING RETURNING)', async () => {
      const owner = newOwner();
      let second: Promise<boolean> | undefined;
      const first = createSubmission(runtime, owner, {
        onStep: async () => {
          // the first holds its uncommitted fence row; the second must not create a second one
          second = createSubmission(runtime, owner, { onStep: async () => undefined });
          await sleep(400);
        },
      });
      const a = await first;
      const b = await (second as Promise<boolean>);
      expect(a !== b).toBe(true); // exactly one of the two creates won
      expect(a || b).toBe(true);
      expect((await pendingOf(owner))).toHaveLength(1);
      expect((await fenceOf(runtime, owner)).generation).toBe(1);
    });

    it('create on an existing key creates nothing', async () => {
      const owner = newOwner();
      expect(await createSubmission(runtime, owner)).toBe(true);
      expect(await createSubmission(runtime, owner)).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('restart, case A (an expired pending row still exists)', () => {
    it('restarts when expires_at has passed although last_state still says evidence_pending', async () => {
      const { owner, keys, key } = await submission(PAST);
      expect((await fenceOf(runtime, owner)).last_state).toBe('evidence_pending');
      const result = await restartSubmission(runtime, key, 1, owner, 1, { newPhotos: 1 });
      expect(result).toEqual({ outcome: 'committed', case: 'A', generation: 2 });
      expect(await fenceOf(runtime, owner)).toMatchObject({ generation: 2, last_state: 'evidence_pending', expired_at: null, observation_id: null });
      expect(await pendingOf(owner)).toEqual([{ generation: 2, state: 'evidence_pending' }]);
      expect(await imageCount(owner)).toBe(1); // the old images went with the old pending row, the new one is attached
      expect(await kindsOf(keys)).toEqual(['deletion', 'deletion']); // the old unfinalized evidence claims became deletion claims
      expect(await entryState(key)).toBe('completed');
    });

    it('is not a restart while the pending row has not expired: nothing changes', async () => {
      const { owner, keys, key } = await submission(FUTURE);
      expect((await restartSubmission(runtime, key, 1, owner, 1)).outcome).toBe('not_expired');
      expect((await fenceOf(runtime, owner)).generation).toBe(1);
      expect(await pendingOf(owner)).toEqual([{ generation: 1, state: 'evidence_pending' }]);
      expect(await kindsOf(keys)).toEqual(['evidence', 'evidence']);
      expect(await entryState(key)).toBe('reserved');
    });

    it('expiry is decided by expires_at against clock_timestamp() sampled after the locks (a lock wait counts)', async () => {
      // expires about 1.2 s from now: not expired when the restart starts, expired after it waited for the fence lock
      const soon = new Date(Date.now() + 1200).toISOString();
      const { owner, key } = await submission(soon, 0);
      let result: Promise<{ outcome: string }> | undefined;
      const holder = await runtime.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3 FOR UPDATE', whereParams(owner));
      result = restartSubmission(runtime, key, 1, owner, 1, { lockTimeoutMs: 8000 });
      await sleep(1800);
      await holder.query('ROLLBACK');
      holder.release();
      expect((await result).outcome).toBe('committed');
    });

    it('a finalized submission cannot be restarted (helper) and the database refuses it too', async () => {
      const { owner, key } = await submission(PAST, 0);
      const { observationId } = await seedObservation(runtime, owner);
      await runtime.query(
        `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        [...whereParams(owner), observationId],
      );
      expect((await restartSubmission(runtime, key, 1, owner, 1)).outcome).toBe('finalized');
      await expect(
        runtime.query(
          `UPDATE capture_generation_fence SET generation = 2, last_state = 'evidence_pending' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
          whereParams(owner),
        ),
      ).rejects.toThrow(/capture_rule:fence_finalized_immutable/);
    });

    it('a restart that saw an old generation changes nothing', async () => {
      const { owner, key } = await submission(PAST, 0);
      expect((await restartSubmission(runtime, key, 1, owner, 1)).outcome).toBe('committed');
      const again = await reserveMore(owner);
      expect((await restartSubmission(runtime, again, 1, owner, 1)).outcome).toBe('stale_generation');
      expect((await fenceOf(runtime, owner)).generation).toBe(2);
    });

    it('an old-epoch owner cannot restart', async () => {
      const owner = newOwner();
      await createSubmission(runtime, owner, { pendingOverrides: { expires_at: PAST, last_activity_at: PAST } });
      const key = newEntryKey(owner.userId, 'restart');
      await reserve(runtime, key, { clientId: owner.clientId, leaseSeconds: 1 });
      await sleep(1300);
      expect(await takeover(runtime, key, 1, 30)).toBe(2);
      expect((await restartSubmission(runtime, key, 1, owner, 1)).outcome).toBe('not_owner');
      expect((await fenceOf(runtime, owner)).generation).toBe(1);
      expect((await restartSubmission(runtime, key, 2, owner, 1)).outcome).toBe('committed');
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('expire sweep, and restart case B (the tombstone is deleted)', () => {
    it('marks the fence expired BEFORE deleting the pending row, expired_at equals the pending expires_at', async () => {
      const { owner, keys } = await submission(PAST);
      let fenceStateAtMark: string | undefined;
      const result = await expireSweep(runtime, owner, {
        onStep: async (step, c) => {
          if (step === 'marked') {
            // inside the transaction, right after the fence update: the pending row is still there
            fenceStateAtMark = (await c.query('SELECT count(*)::int AS n FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(owner))).rows[0].n === 1 ? 'pending_still_present' : 'pending_gone';
          }
        },
      });
      expect(result.outcome).toBe('swept');
      expect(fenceStateAtMark).toBe('pending_still_present');
      const fence = await fenceOf(runtime, owner);
      expect(fence.last_state).toBe('expired');
      expect((fence.expired_at as Date).toISOString()).toBe(new Date(PAST).toISOString()); // equals the pending expires_at
      expect(await pendingOf(owner)).toEqual([]);
      expect(await imageCount(owner)).toBe(0);
      expect(await kindsOf(keys)).toEqual(['deletion', 'deletion']);
    });

    it('does not sweep a pending row that has not expired', async () => {
      const { owner } = await submission(FUTURE);
      expect((await expireSweep(runtime, owner)).outcome).toBe('not_expired');
      expect((await fenceOf(runtime, owner)).last_state).toBe('evidence_pending');
    });

    it('case B: after the sweep the fence alone says expired and the restart goes ahead', async () => {
      const { owner, key } = await submission(PAST, 1);
      await expireSweep(runtime, owner);
      const result = await restartSubmission(runtime, key, 1, owner, 1, { newPhotos: 1 });
      expect(result).toEqual({ outcome: 'committed', case: 'B', generation: 2 });
      expect(await fenceOf(runtime, owner)).toMatchObject({ generation: 2, last_state: 'evidence_pending', expired_at: null });
      expect(await pendingOf(owner)).toEqual([{ generation: 2, state: 'evidence_pending' }]);
    });

    it('case B is refused when the pending row is gone but the fence does not say expired', async () => {
      const { owner, key } = await submission(FUTURE, 0);
      await runtime.query('DELETE FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(owner));
      expect((await restartSubmission(runtime, key, 1, owner, 1)).outcome).toBe('not_expired');
      expect((await fenceOf(runtime, owner)).generation).toBe(1);
    });

    it('SCHEMA LIMIT: deleting the pending row without marking the fence expired is possible for the runtime role', async () => {
      // The documented shape (expireSweep) marks the fence first, but nothing in the database forces it: restart and
      // cleanup legitimately delete pending rows, so no trigger can require "an expired fence". This is an
      // application rule for B2 and B5 (always mark the fence first, in the same transaction), not a schema guarantee.
      const { owner } = await submission(PAST, 0);
      await runtime.query('DELETE FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(owner));
      expect((await fenceOf(runtime, owner)).last_state).toBe('evidence_pending');
      expect(await pendingOf(owner)).toEqual([]);
    });

    it('the schema does not tie expired_at to the pending expires_at: the sweep supplies it', async () => {
      const { owner } = await submission(PAST, 0);
      await runtime.query(
        `UPDATE capture_generation_fence SET last_state = 'expired', expired_at = '2021-05-05T00:00:00Z' WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        whereParams(owner),
      );
      expect(((await fenceOf(runtime, owner)).expired_at as Date).toISOString()).toBe('2021-05-05T00:00:00.000Z');
    });
  });

  // ---------------------------------------------------------------------------------------
  describe('races on two connections', () => {
    it('two restarts of the same generation: the fence lock decides, exactly one commits', async () => {
      const { owner, key } = await submission(PAST, 1);
      const other = await reserveMore(owner);
      let second: Promise<{ outcome: string }> | undefined;
      const first = restartSubmission(runtime, key, 1, owner, 1, {
        newPhotos: 1,
        onStep: async (step) => {
          if (step !== 'fence') return;
          second = restartSubmission(runtime, other, 1, owner, 1, { lockTimeoutMs: 8000 });
          for (let i = 0; i < 40 && !(await isRowLocked(runtime, 'capture_generation_fence', 'user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(owner))); i += 1) await sleep(50);
          await sleep(300);
        },
      });
      const a = await first;
      const b = await (second as Promise<{ outcome: string }>);
      expect([a.outcome, b.outcome].sort()).toEqual(['committed', 'stale_generation']);
      expect((await fenceOf(runtime, owner)).generation).toBe(2);
      expect(await pendingOf(owner)).toEqual([{ generation: 2, state: 'evidence_pending' }]);
      expect(await imageCount(owner)).toBe(1);
      expect([await entryState(key), await entryState(other)].sort()).toEqual(['completed', 'reserved']);
    });

    it('sweep versus restart: while the restart holds the fence the sweep skips the row (SKIP LOCKED)', async () => {
      const { owner, key } = await submission(PAST, 1);
      let swept: { outcome: string } | undefined;
      const restart = restartSubmission(runtime, key, 1, owner, 1, {
        onStep: async (step) => {
          if (step === 'fence') swept = await expireSweep(runtime, owner);
        },
      });
      expect((await restart).outcome).toBe('committed');
      expect(swept?.outcome).toBe('skipped_locked');
      expect((await fenceOf(runtime, owner)).last_state).toBe('evidence_pending');
      // afterwards the new generation is not expired, so a later sweep leaves it alone
      expect((await expireSweep(runtime, owner)).outcome).toBe('not_expired');
    });

    it('restart versus sweep: the sweep holds the fence, the restart waits, then restarts as case B', async () => {
      const { owner, key } = await submission(PAST, 1);
      let restart: Promise<{ outcome: string; case?: string }> | undefined;
      const sweep = expireSweep(runtime, owner, {
        onStep: async (step) => {
          if (step !== 'marked') return;
          restart = restartSubmission(runtime, key, 1, owner, 1, { lockTimeoutMs: 8000 });
          for (let i = 0; i < 40 && !(await isRowLocked(runtime, 'capture_generation_fence', 'user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(owner))); i += 1) await sleep(50);
          await sleep(300);
        },
      });
      expect((await sweep).outcome).toBe('swept');
      const r = await (restart as Promise<{ outcome: string; case?: string }>);
      expect(r).toMatchObject({ outcome: 'committed', case: 'B' }); // it saw the tombstone gone and the fence expired
      expect((await fenceOf(runtime, owner)).generation).toBe(2);
      expect(await pendingOf(owner)).toEqual([{ generation: 2, state: 'evidence_pending' }]);
    });

    it('two sweeps: one sweeps, the other skips the locked row or finds nothing left', async () => {
      const { owner } = await submission(PAST, 1);
      let second: Promise<{ outcome: string }> | undefined;
      const first = expireSweep(runtime, owner, {
        onStep: async (step) => {
          if (step !== 'marked') return;
          second = expireSweep(runtime, owner);
          await sleep(300);
        },
      });
      const a = await first;
      const b = await (second as Promise<{ outcome: string }>);
      expect(a.outcome).toBe('swept');
      expect(b.outcome).toBe('skipped_locked');
      expect((await expireSweep(runtime, owner)).outcome).toBe('nothing'); // the fence is expired now
    });

    it('create versus restart: a create of an existing key waits for nothing and creates nothing', async () => {
      const { owner, key } = await submission(PAST, 0);
      let created: boolean | undefined;
      const restart = restartSubmission(runtime, key, 1, owner, 1, {
        onStep: async (step) => {
          if (step === 'fence') created = await createSubmission(runtime, owner);
        },
      });
      expect((await restart).outcome).toBe('committed');
      expect(created).toBe(false);
      expect((await fenceOf(runtime, owner)).generation).toBe(2);
      expect(await pendingOf(owner)).toHaveLength(1);
    });

    it('create versus sweep: create of a swept (expired) key creates nothing; only a restart moves it on', async () => {
      const { owner } = await submission(PAST, 0);
      await expireSweep(runtime, owner);
      expect(await createSubmission(runtime, owner)).toBe(false);
      expect((await fenceOf(runtime, owner)).last_state).toBe('expired');
    });
  });
});
