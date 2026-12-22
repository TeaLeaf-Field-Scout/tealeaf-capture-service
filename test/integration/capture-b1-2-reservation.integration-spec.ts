import type { Pool, PoolClient } from 'pg';
import {
  TEST_DB,
  applyMigrations,
  newOwner,
  openPool,
  requireEnv,
  seedSubmission,
  whereParams,
  type Owner,
} from './support/capture-db';
import {
  backendPid,
  complete,
  isRowLocked,
  keyParams,
  lockZero,
  newEntryKey,
  relationLocksOf,
  reserve,
  runOperation,
  sleep,
  takeover,
  type EntryKey,
} from './support/idempotency-sql';

jest.setTimeout(40_000);

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;

/**
 * Team Leader condition 3: reservation and ownership, written against the raw statement shapes in
 * support/idempotency-sql.ts (specification sections 5 and 6). pending_submissions stands in for "the business
 * mutation". All statements run as capture_runtime. Leases of 1 to 1.5 seconds are used where a lease must run
 * out while a transaction is open; no other test depends on wall-clock time.
 */
suite('Capture B1.2 reservation and ownership (capture_test_db)', () => {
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

  const entryState = async (key: EntryKey) =>
    (
      await runtime.query(
        'SELECT state, owner_epoch, stored_status FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3',
        keyParams(key),
      )
    ).rows[0];
  const notesOf = async (o: Owner) =>
    (
      await runtime.query(
        'SELECT notes FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3',
        whereParams(o),
      )
    ).rows[0].notes as string | null;
  const setNotes = (o: Owner, text: string) => (c: PoolClient) =>
    c
      .query('UPDATE pending_submissions SET notes = $4 WHERE user_id = $1 AND resource_type = $2 AND client_id = $3', [
        ...whereParams(o),
        text,
      ])
      .then(() => undefined);
  /** An owner row (fence + pending) and a reserved entry with the given lease. */
  const setup = async (leaseSeconds: number) => {
    const owner = newOwner();
    await seedSubmission(runtime, owner);
    const key = newEntryKey(owner.userId);
    expect(await reserve(runtime, key, { leaseSeconds })).toBe(true);
    return { owner, key };
  };

  // -------------------------------------------------------------------------------------
  describe('a. Lock 0 (own entry FOR UPDATE; reserved, own epoch, lease later than a clock sampled after the lock)', () => {
    const inTxn = async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
      const c = await runtime.connect();
      try {
        await c.query('BEGIN');
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    };

    it('is granted to the owner of a live reservation', async () => {
      const { key } = await setup(30);
      expect(await inTxn((c) => lockZero(c, key, 1))).toBe(true);
    });

    it.each([
      ['another epoch', async (key: EntryKey) => lockZeroWith(key, 2)],
      ['an unknown key', async () => lockZeroWith(newEntryKey(), 1)],
    ])('is not granted for %s: the row is not returned', async (_label, attempt) => {
      const { key } = await setup(30);
      expect(await attempt(key)).toBe(false);
    });
    const lockZeroWith = (key: EntryKey, epoch: number) => inTxn((c) => lockZero(c, key, epoch));

    it('is not granted once the lease has run out', async () => {
      const { key } = await setup(-5);
      expect(await lockZeroWith(key, 1)).toBe(false);
    });

    it('is not granted for a completed entry', async () => {
      const { key } = await setup(30);
      const c = await runtime.connect();
      try {
        await c.query('BEGIN');
        expect(await complete(c, key, 1, { status: 200, body: { done: true } })).toBe(true);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      expect(await lockZeroWith(key, 1)).toBe(false);
    });

    it('is exclusive: a second request for the same entry waits on the row lock (lock_timeout)', async () => {
      const { key } = await setup(30);
      const holder = await runtime.connect();
      try {
        await holder.query('BEGIN');
        expect(await lockZero(holder, key, 1)).toBe(true);
        await expect(
          inTxn(async (c) => {
            await c.query('SET LOCAL lock_timeout = 300');
            return lockZero(c, key, 1);
          }),
        ).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });

    it('judges the lease with a clock sampled AFTER the lock is held (the lease runs out while waiting)', async () => {
      const { key } = await setup(1.2);
      const holder = await runtime.connect();
      let waiter: Promise<boolean>;
      try {
        await holder.query('BEGIN');
        expect(await lockZero(holder, key, 1)).toBe(true); // live now
        waiter = inTxn((c) => lockZero(c, key, 1)); // blocks on the row lock
        await sleep(1600); // the lease runs out while the waiter is blocked
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect(await waiter).toBe(false);
    });
  });

  // -------------------------------------------------------------------------------------
  describe('b. Two concurrent reserves of the same key: ON CONFLICT DO NOTHING, exactly one wins', () => {
    it('one winner among ten simultaneous reserves', async () => {
      const key = newEntryKey();
      const results = await Promise.all(Array.from({ length: 10 }, () => reserve(runtime, key)));
      expect(results.filter(Boolean)).toHaveLength(1);
      const { rows } = await runtime.query(
        'SELECT count(*)::int AS n FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3',
        keyParams(key),
      );
      expect(rows[0].n).toBe(1);
      expect((await entryState(key)).owner_epoch).toBe(1);
    });

    it('the same key under another operation or user is a different reservation', async () => {
      const key = newEntryKey();
      expect(await reserve(runtime, key)).toBe(true);
      expect(await reserve(runtime, { ...key, operation: 'replace' })).toBe(true);
      expect(await reserve(runtime, { ...key, userId: `${key.userId}-b` })).toBe(true);
    });
  });

  // -------------------------------------------------------------------------------------
  describe('c. Takeover during a mutation', () => {
    it('a takeover from another transaction waits on lock 0 and fails at lock_timeout, never touching business rows; correct after the owner ends', async () => {
      const { owner, key } = await setup(1.2);
      const takeoverAttempts: unknown[] = [];

      const outcome = await runOperation(runtime, key, 1, owner, {
        mutate: setNotes(owner, 'owner-A-mutation'),
        onStep: async (step) => {
          if (step !== 'mutate') return;
          await sleep(1500); // the lease has now run out while the owner is mid-mutation
          const b = await runtime.connect();
          try {
            await b.query('BEGIN');
            await b.query('SET LOCAL lock_timeout = 300');
            await takeover(b, key, 1).then(
              (epoch) => takeoverAttempts.push({ epoch }),
              (error) => takeoverAttempts.push({ code: (error as { code?: string }).code }),
            );
          } finally {
            await b.query('ROLLBACK').catch(() => undefined);
            b.release();
          }
          // The takeover could not even look at the row: business rows are untouched by it.
          expect(await notesOf(owner)).toBeNull();
        },
      });

      expect(takeoverAttempts).toEqual([{ code: '55P03' }]); // blocked by lock 0, then lock timeout
      expect(outcome).toBe('lost_lease'); // the owner's completion re-check (new clock) found the lease gone
      expect(await notesOf(owner)).toBeNull(); // the owner's mutation was rolled back
      expect(await entryState(key)).toMatchObject({ state: 'reserved', owner_epoch: 1 });

      // after the owner has ended, the takeover goes through and nothing else changed
      expect(await takeover(runtime, key, 1)).toBe(2);
      expect(await notesOf(owner)).toBeNull();
      expect(await entryState(key)).toMatchObject({ state: 'reserved', owner_epoch: 2 });
    });

    it('a takeover with a seen epoch that is no longer current changes nothing (compare-and-set)', async () => {
      const { key } = await setup(-5);
      expect(await takeover(runtime, key, 1)).toBe(2);
      expect(await takeover(runtime, key, 1)).toBeNull(); // still believes epoch 1
      expect((await entryState(key)).owner_epoch).toBe(2);
    });

    it('a takeover against a live lease matches nothing', async () => {
      const { key } = await setup(30);
      expect(await takeover(runtime, key, 1)).toBeNull();
      expect((await entryState(key)).owner_epoch).toBe(1);
    });
  });

  // -------------------------------------------------------------------------------------
  describe('d. Lease expiry during a mutation', () => {
    it('the completion re-checks the lease with a new clock_timestamp(): zero rows, the whole transaction is rolled back', async () => {
      const { owner, key } = await setup(1);
      const outcome = await runOperation(runtime, key, 1, owner, {
        mutate: setNotes(owner, 'must-not-survive'),
        onStep: async (step) => {
          if (step === 'mutate') await sleep(1300);
        },
      });
      expect(outcome).toBe('lost_lease');
      expect(await notesOf(owner)).toBeNull(); // the business mutation is gone
      expect(await entryState(key)).toMatchObject({ state: 'reserved', owner_epoch: 1, stored_status: null });
    });

    it('with a live lease the same operation commits the mutation and the stored answer together', async () => {
      const { owner, key } = await setup(30);
      const outcome = await runOperation(runtime, key, 1, owner, { mutate: setNotes(owner, 'kept') });
      expect(outcome).toBe('committed');
      expect(await notesOf(owner)).toBe('kept');
      expect(await entryState(key)).toMatchObject({ state: 'completed', stored_status: 200, owner_epoch: 1 });
    });
  });

  // -------------------------------------------------------------------------------------
  describe('e. Two owners (epoch 1 and epoch 2)', () => {
    it('the epoch-2 owner commits; the old epoch-1 owner is turned away at lock 0 before touching any business table', async () => {
      const { owner, key } = await setup(1);
      await sleep(1300); // epoch 1 owner stalled: its lease has run out
      expect(await takeover(runtime, key, 1)).toBe(2);

      const second = await runOperation(runtime, key, 2, owner, { mutate: setNotes(owner, 'epoch-2') });
      expect(second).toBe('committed');

      let touchedBusiness = false;
      const first = await runOperation(runtime, key, 1, owner, {
        mutate: async () => {
          touchedBusiness = true;
        },
      });
      expect(first).toBe('not_owner');
      expect(touchedBusiness).toBe(false);
      expect(await notesOf(owner)).toBe('epoch-2');
      expect(await entryState(key)).toMatchObject({ state: 'completed', owner_epoch: 2 });
    });

    it('the old epoch cannot complete (0 rows), neither while reserved by the new owner nor after it completed', async () => {
      const { key } = await setup(-1);
      expect(await takeover(runtime, key, 1, 30)).toBe(2);
      const c = await runtime.connect();
      try {
        await c.query('BEGIN');
        expect(await complete(c, key, 1, { status: 200, body: { old: true } })).toBe(false); // new owner holds epoch 2
        expect(await complete(c, key, 2, { status: 201, body: { fresh: true } })).toBe(true);
        expect(await complete(c, key, 1, { status: 200, body: { old: true } })).toBe(false); // completed now
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      expect(await entryState(key)).toMatchObject({ state: 'completed', owner_epoch: 2, stored_status: 201 });
    });
  });

  // -------------------------------------------------------------------------------------
  describe('f. Completion with the old epoch after a takeover leaves no business change', () => {
    it('a stale owner that mutated and then tries to store its answer rolls everything back', async () => {
      const { owner, key } = await setup(-1);
      expect(await takeover(runtime, key, 1, 30)).toBe(2); // epoch 2, live lease

      const stale = await runtime.connect();
      try {
        await stale.query('BEGIN');
        await setNotes(owner, 'stale-owner-write')(stale); // a buggy path that skipped lock 0
        const stored = await complete(stale, key, 1, { status: 200, body: { stale: true } });
        expect(stored).toBe(false); // zero rows: the epoch check fails
        await stale.query('ROLLBACK'); // the harness rule: no row means roll everything back
      } finally {
        stale.release();
      }
      expect(await notesOf(owner)).toBeNull();
      expect(await entryState(key)).toMatchObject({ state: 'reserved', owner_epoch: 2, stored_status: null });
    });

    it('the shared helper never gets that far: epoch 1 is refused at lock 0', async () => {
      const { owner, key } = await setup(-1);
      expect(await takeover(runtime, key, 1, 30)).toBe(2);
      const outcome = await runOperation(runtime, key, 1, owner, { mutate: setNotes(owner, 'stale') });
      expect(outcome).toBe('not_owner');
      expect(await notesOf(owner)).toBeNull();
    });
  });

  // -------------------------------------------------------------------------------------
  describe('g. Lock-order evidence (pg_locks and row-lock probes)', () => {
    const ENTRY_WHERE = 'user_id = $1 AND operation = $2 AND idempotency_key = $3';
    const KEY_WHERE = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
    /** Which of the three rows another session cannot lock right now. */
    const lockedNow = async (owner: Owner, key: EntryKey) => {
      const idem = await isRowLocked(runtime, 'idempotency_entries', ENTRY_WHERE, keyParams(key));
      const fence = await isRowLocked(runtime, 'capture_generation_fence', KEY_WHERE, whereParams(owner));
      const pending = await isRowLocked(runtime, 'pending_submissions', KEY_WHERE, whereParams(owner));
      return { idem, fence, pending };
    };

    it('the shared helper takes lock 0 first, then the fence, then the pending row (row-lock probes and relation locks in pg_locks)', async () => {
      const { owner, key } = await setup(30);
      const seen: Record<string, unknown> = {};
      const outcome = await runOperation(runtime, key, 1, owner, {
        mutate: setNotes(owner, 'ordered'),
        onStep: async (step, client) => {
          if (step === 'mutate') return;
          const pid = await backendPid(client);
          seen[step] = { locked: await lockedNow(owner, key), relations: await relationLocksOf(runtime, pid) };
        },
      });
      expect(outcome).toBe('committed');
      expect(seen).toEqual({
        lock0: { locked: { idem: true, fence: false, pending: false }, relations: ['idempotency_entries'] },
        fence: {
          locked: { idem: true, fence: true, pending: false },
          relations: ['capture_generation_fence', 'idempotency_entries'],
        },
        pending: {
          locked: { idem: true, fence: true, pending: true },
          relations: ['capture_generation_fence', 'idempotency_entries', 'pending_submissions'],
        },
      });
    });

    it('the detector would flag a statement that locks the fence before lock 0', async () => {
      const { owner, key } = await setup(30);
      const c = await runtime.connect();
      try {
        await c.query('BEGIN');
        // out of order on purpose: fence first
        await c.query(`SELECT 1 FROM capture_generation_fence WHERE ${KEY_WHERE} FOR UPDATE`, whereParams(owner));
        const state = await lockedNow(owner, key);
        const firstLockIsLockZero = state.idem && !state.fence;
        expect(firstLockIsLockZero).toBe(false); // the check the in-order test passes and this one fails
        expect(state).toEqual({ idem: false, fence: true, pending: false });
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    it('a second request for the same entry waits on lock 0 while holding no fence or pending lock (pg_locks)', async () => {
      const { owner, key } = await setup(30);
      let waiterPid = 0;
      let blockedBy: number[] = [];
      let relations: string[] = [];
      let ungranted = 0;
      let waiterResult: Promise<boolean> | undefined;
      let waiter: PoolClient | undefined;

      const outcome = await runOperation(runtime, key, 1, owner, {
        mutate: setNotes(owner, 'held'),
        onStep: async (step, holder) => {
          if (step !== 'pending') return; // the first operation holds all three locks here
          waiter = await runtime.connect();
          await waiter.query('BEGIN');
          waiterPid = await backendPid(waiter);
          waiterResult = lockZero(waiter, key, 1); // blocks on lock 0
          const holderPid = await backendPid(holder);
          for (let i = 0; i < 50 && blockedBy.length === 0; i++) {
            await sleep(40);
            blockedBy = (await runtime.query('SELECT unnest(pg_blocking_pids($1)) AS pid', [waiterPid])).rows.map((r) => r.pid);
          }
          expect(blockedBy).toEqual([holderPid]);
          ungranted = (await runtime.query(`SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted`, [waiterPid])).rows[0].n;
          relations = await relationLocksOf(runtime, waiterPid);
        },
      });
      expect(outcome).toBe('committed');
      expect(ungranted).toBeGreaterThanOrEqual(1);
      expect(relations).toEqual(['idempotency_entries']); // never reached the fence or the pending row
      // once the first operation completed, the waiter finds the entry completed: not its to run
      expect(await waiterResult).toBe(false);
      await waiter!.query('ROLLBACK');
      waiter!.release();
    });

    it('a worker-style FOR UPDATE SKIP LOCKED over idempotency rows does not block behind a held lock 0', async () => {
      const owner = newOwner();
      await seedSubmission(runtime, owner);
      const heldKey = newEntryKey(owner.userId);
      const freeKey = newEntryKey(owner.userId, 'replace');
      expect(await reserve(runtime, heldKey, { leaseSeconds: 30 })).toBe(true);
      expect(await reserve(runtime, freeKey, { leaseSeconds: 30 })).toBe(true);

      const holder = await runtime.connect();
      const worker = await runtime.connect();
      try {
        await holder.query('BEGIN');
        expect(await lockZero(holder, heldKey, 1)).toBe(true);
        await worker.query('BEGIN');
        await worker.query('SET LOCAL lock_timeout = 5000');
        const started = Date.now();
        const { rows } = await worker.query(
          `SELECT idempotency_key FROM idempotency_entries
            WHERE user_id = $1 AND state = 'reserved' ORDER BY idempotency_key FOR UPDATE SKIP LOCKED`,
          [owner.userId],
        );
        const elapsed = Date.now() - started;
        expect(rows.map((r) => r.idempotency_key)).toEqual([freeKey.idempotencyKey]); // the held row is skipped
        expect(elapsed).toBeLessThan(1000); // it did not wait for the 5 s lock_timeout or for the holder
      } finally {
        await worker.query('ROLLBACK');
        await holder.query('ROLLBACK');
        worker.release();
        holder.release();
      }
    });
  });
});
