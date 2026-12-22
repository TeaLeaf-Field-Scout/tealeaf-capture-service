import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { CaptureHttpError } from '../../src/common/errors/error-body';
import { ERROR_REGISTRY } from '../../src/common/errors/error-registry';
import {
  LOCK_STEP,
  LockOrderViolation,
  TransactionConflictError,
  type TransactionContext as Ctx,
  createPgRepositories,
} from '../../src/capture-api/persistence';
import { TEST_DB, applyMigrations, openPool, requireEnv } from './support/capture-db';
import {
  CLAIMS_LOCK,
  FENCE_LOCK,
  PAIR,
  PENDING_LOCK,
  SpyDb,
  attachEvidence,
  claimsOf,
  expirePending,
  fenceRowOf,
  harness,
  imagesOf,
  lockSnapshot,
  metadata,
  newKey,
  pendingOf,
  photo,
  sleep,
  snapshotOf,
  waitForBlocked,
  type Harness,
  type LockSnapshot,
} from './support/b2-support';
import type { SubmissionKey } from '../../src/capture-api/persistence';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.2, test 63 (row-lock evidence) and the lock order of every repository operation, on the real statements,
 * as the runtime role. The order is 0 idempotency entry, 1 fence, 2 pending, 3 images, 4 claims, 5 new rows.
 */
suite('Capture B2.2 single lock order (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let h: Harness;
  const CLASSES = ['fence', 'pending', 'images', 'claims'] as const;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
    h = harness(runtime);
  });
  afterAll(async () => {
    if (runtime) {
      await runtime.query(`DELETE FROM pending_submissions WHERE resource_type = 'synthetic_resource' AND state <> 'finalized'`);
      await runtime.end();
    }
    await migrator?.end();
  });

  /** A submission with two photos, both with evidence claims. */
  const seeded = async (expired = false) => {
    const key = newKey();
    const images = [photo(), photo()];
    await h.runner.run((ctx) => h.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images }));
    const claimKeys = [await attachEvidence(runtime, key, images[0].clientImageId), await attachEvidence(runtime, key, images[1].clientImageId)];
    if (expired) await expirePending(runtime, key);
    return { key, images, claimKeys };
  };

  /**
   * Runs `operation` and, after every statement of its transaction, probes from another connection which row
   * classes are locked. Returns the snapshots and the lock/clock trace of the context.
   */
  async function observe(key: SubmissionKey, claimKeys: string[], operation: (x: Harness) => Promise<unknown>) {
    const spy = new SpyDb(harness(runtime).db);
    const snapshots: LockSnapshot[] = [];
    spy.onStatement = async (_pid, sql) => {
      if (/^\s*(SELECT pg_backend_pid|BEGIN|SET LOCAL|COMMIT|ROLLBACK)/i.test(sql)) return;
      snapshots.push(await lockSnapshot(runtime, key, claimKeys));
    };
    const x = harness(runtime, () => spy);
    let trace: string[] = [];
    const runner = x.runner;
    const original = runner.run.bind(runner);
    runner.run = (work) =>
      original(async (ctx) => {
        trace = ctx.trace;
        return work(ctx);
      });
    await operation(x);
    return { snapshots, trace, statements: spy.statements.map((s) => s.sql) };
  }

  /** Every snapshot must be a prefix of the final lock set: no class is locked before a lower class it will also lock. */
  function expectOrderedSnapshots(snapshots: LockSnapshot[]) {
    const ever = Object.fromEntries(CLASSES.map((c) => [c, snapshots.some((s) => s[c])])) as Record<(typeof CLASSES)[number], boolean>;
    for (const snapshot of snapshots) {
      CLASSES.forEach((cls, index) => {
        if (!snapshot[cls]) return;
        for (const lower of CLASSES.slice(0, index)) {
          if (ever[lower]) expect({ locked: cls, lowerNotYetLocked: !snapshot[lower] ? lower : null }).toEqual({ locked: cls, lowerNotYetLocked: null });
        }
      });
    }
    return ever;
  }

  const stepOf = (entry: string) => {
    const name = entry.split(':')[1];
    return LOCK_STEP[name as keyof typeof LOCK_STEP];
  };

  /** A step appears for the first time only after every lower step that appears at all (the single order). */
  function expectFirstAcquisitionsAscend(trace: string[]) {
    let highest = -1;
    const seen = new Set<number>();
    for (const entry of trace.filter((e) => e.startsWith('lock:') || e.startsWith('write:'))) {
      const step = stepOf(entry);
      if (seen.has(step)) continue;
      expect({ entry, step }).toEqual({ entry, step: expect.any(Number) });
      expect(step).toBeGreaterThan(highest);
      seen.add(step);
      highest = step;
    }
  }

  const clockAfterLocks = (trace: string[]) => {
    const clock = trace.indexOf('clock');
    expect(clock).toBeGreaterThan(-1);
    const lastLock = trace.map((e, i) => (e.startsWith('lock:') && e !== 'lock:idempotency' ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(clock).toBeGreaterThan(lastLock);
    expect(trace.filter((e) => e === 'clock')).toHaveLength(1); // sampled once
  };

  describe('each operation takes its locks in the single order and none out of order (pg row-lock probes)', () => {
    it('replace', async () => {
      const { key, images, claimKeys } = await seeded();
      const out = await observe(key, claimKeys, (x) =>
        x.runner.run((ctx) =>
          x.store.replace(ctx, { key, expectedGeneration: 1, expectedSubmissionVersion: 1, pair: PAIR, metadata: metadata(), images: [images[0], photo()] }),
        ),
      );
      expect(expectOrderedSnapshots(out.snapshots)).toEqual({ fence: true, pending: true, images: true, claims: true });
      expect(out.trace.slice(0, 4)).toEqual(['lock:idempotency', 'lock:fence', 'lock:pending', 'lock:images']);
      expectFirstAcquisitionsAscend(out.trace);
      clockAfterLocks(out.trace);
    });

    it('restart, case A (expired pending row with evidence)', async () => {
      const { key, claimKeys } = await seeded(true);
      const out = await observe(key, claimKeys, (x) =>
        x.runner.run((ctx) => x.store.restart(ctx, { key, expectedExpiredGeneration: 1, pair: PAIR, metadata: metadata(), images: [photo()] })),
      );
      expect(expectOrderedSnapshots(out.snapshots)).toEqual({ fence: true, pending: true, images: true, claims: true });
      expectFirstAcquisitionsAscend(out.trace);
      clockAfterLocks(out.trace);
      expect(out.trace.at(-1)).toBe('write:newRows'); // the new rows come last (step 5)
    });

    it('restart, case B (the tombstone is gone)', async () => {
      const { key } = await seeded(true);
      await h.runner.run((ctx) => h.store.sweepOne(ctx, key));
      const out = await observe(key, [], (x) =>
        x.runner.run((ctx) => x.store.restart(ctx, { key, expectedExpiredGeneration: 1, pair: PAIR, metadata: metadata(), images: [photo()] })),
      );
      expect(expectOrderedSnapshots(out.snapshots)).toMatchObject({ fence: true, pending: false });
      expectFirstAcquisitionsAscend(out.trace);
      clockAfterLocks(out.trace);
    });

    it('expire sweep', async () => {
      const { key, claimKeys } = await seeded(true);
      const out = await observe(key, claimKeys, (x) => x.runner.run((ctx) => x.store.sweepOne(ctx, key)));
      expect(expectOrderedSnapshots(out.snapshots)).toEqual({ fence: true, pending: true, images: true, claims: true });
      expectFirstAcquisitionsAscend(out.trace);
      clockAfterLocks(out.trace);
    });

    it('invalidate evidence claim', async () => {
      const { key, claimKeys } = await seeded();
      const out = await observe(key, claimKeys, (x) =>
        x.runner.run((ctx) => x.store.invalidateEvidenceClaim(ctx, { key, objectKey: claimKeys[0] })),
      );
      expect(expectOrderedSnapshots(out.snapshots)).toMatchObject({ fence: true, pending: true, images: true, claims: true });
      expectFirstAcquisitionsAscend(out.trace);
    });

    it('create: the existing-state path (fence, then pending) and the new path (fence insert, then new rows)', async () => {
      const { key, claimKeys } = await seeded();
      const existing = await observe(key, claimKeys, (x) =>
        x.runner.run((ctx) => x.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images: [photo()] })),
      );
      expect(expectOrderedSnapshots(existing.snapshots)).toMatchObject({ fence: true, pending: true });
      expectFirstAcquisitionsAscend(existing.trace);
      const fresh = newKey();
      const created = await observe(fresh, [], (x) =>
        x.runner.run((ctx) => x.store.createInitial(ctx, { key: fresh, pair: PAIR, metadata: metadata(), images: [photo()] })),
      );
      expect(created.trace).toEqual(['lock:idempotency', 'write:fence', 'clock', 'write:newRows', 'write:newRows']);
      expectFirstAcquisitionsAscend(created.trace);
    });

    it('finalize-shaped lock sequence (the lock steps of B2.8): fence, pending, images in id order, claims in key order', async () => {
      const { key, claimKeys } = await seeded();
      const out = await observe(key, claimKeys, (x) => x.runner.run((ctx) => x.store.lockForFinalize(ctx, key)));
      expect(expectOrderedSnapshots(out.snapshots)).toEqual({ fence: true, pending: true, images: true, claims: true });
      expect(out.trace).toEqual(['lock:idempotency', 'lock:fence', 'lock:pending', 'lock:images', 'lock:claims']);
    });

    it('images are locked ORDER BY client_image_id and claims ORDER BY object_key (statement shape)', async () => {
      const { key, claimKeys } = await seeded();
      const out = await observe(key, claimKeys, (x) => x.runner.run((ctx) => x.store.lockForFinalize(ctx, key)));
      expect(out.statements.find((s) => /FROM pending_images/.test(s) && /FOR UPDATE/.test(s))).toMatch(/ORDER BY client_image_id FOR UPDATE/);
      expect(out.statements.find((s) => /FROM object_key_claims/.test(s) && /FOR UPDATE/.test(s))).toMatch(/ORDER BY object_key FOR UPDATE/);
    });

    it('every transaction is READ COMMITTED with SET LOCAL lock_timeout, and nothing but the database is touched', async () => {
      const { key, claimKeys } = await seeded();
      const out = await observe(key, claimKeys, (x) => x.runner.run((ctx) => x.store.lockForFinalize(ctx, key)));
      const own = out.statements.filter((s) => !/pg_backend_pid/.test(s));
      expect(own[0]).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
      expect(own[1]).toBe('SET LOCAL lock_timeout = 5000');
      expect(own.at(-1)).toBe('COMMIT');
    });
  });

  describe('the runtime guard throws on an out-of-order lock request (a programming error, never a request outcome)', () => {
    const repos = createPgRepositories();
    const run = (work: Parameters<Harness['runner']['run']>[0]) => h.runner.run(work);

    it.each([
      ['images, then the fence', async (ctx: Ctx, k: SubmissionKey) => { await repos.images.lockAll(ctx, k); await repos.fences.lock(ctx, k); }],
      ['claims, then the pending row', async (ctx: Ctx, k: SubmissionKey) => { await repos.claims.lockByKeys(ctx, [randomUUID()]); await repos.pendings.lock(ctx, k); }],
      ['the pending row, then the fence', async (ctx: Ctx, k: SubmissionKey) => { await repos.pendings.lock(ctx, k); await repos.fences.lock(ctx, k); }],
      ['new rows, then any lock', async (ctx: Ctx) => { const fresh = newKey(); await repos.fences.insertInitial(ctx, fresh, PAIR); await repos.pendings.insert(ctx, fresh, 1, metadata(), await ctx.instant(), 1000); await repos.images.lockAll(ctx, fresh); }],
      ['the fence, then the idempotency entry', async (ctx: Ctx, k: SubmissionKey) => { await repos.fences.lock(ctx, k); ctx.reserveIdempotencyStep(); }],
      ['the clock before any lock', async (ctx: Ctx) => { await ctx.instant(); }],
    ])('%s', async (_label, body) => {
      const { key } = await seeded();
      const before = await snapshotOf(runtime, key);
      await expect(run((ctx) => body(ctx, key))).rejects.toBeInstanceOf(LockOrderViolation);
      expect(await snapshotOf(runtime, key)).toBe(before);
    });

    it('rows of one step out of key order are refused', async () => {
      const { key } = await seeded();
      await expect(
        run(async (ctx) => {
          await repos.fences.lock(ctx, key);
          await repos.pendings.lock(ctx, key);
          await ctx.lock(
            LOCK_STEP.images,
            `SELECT client_image_id FROM pending_images WHERE client_id = $1 ORDER BY client_image_id DESC FOR UPDATE`,
            [key.clientId],
            (row) => row.client_image_id as string,
          );
        }),
      ).rejects.toBeInstanceOf(LockOrderViolation);
    });

    it('the context refuses a plain read that would lock or write, and any use after the transaction', async () => {
      const { key } = await seeded();
      let leaked: Ctx | undefined;
      await expect(run(async (ctx) => { leaked = ctx; await ctx.read('SELECT 1 FROM pending_submissions FOR UPDATE', []); })).rejects.toThrow(/refuses a locking/);
      await expect(run(async (ctx) => { await ctx.read('DELETE FROM pending_submissions', []); })).rejects.toThrow(/refuses a locking or writing/);
      await expect(leaked!.read('SELECT 1', [])).rejects.toThrow(/after the transaction ended/);
      expect(await pendingOf(runtime, key)).toBeDefined();
    });
  });

  describe('restart versus finalize-shaped lock requests on one submission, in both orders: serialized on the fence, no deadlock', () => {
    const restartInput = (key: SubmissionKey) => ({ key, expectedExpiredGeneration: 1, pair: PAIR, metadata: metadata(), images: [photo()] });

    it('finalize-shaped first: the restart waits at its FIRST lock (the fence), holding nothing, and then commits', async () => {
      const { key, claimKeys } = await seeded(true);
      const finSpy = new SpyDb(h.db);
      const resSpy = new SpyDb(h.db);
      const fin = harness(runtime, () => finSpy);
      const res = harness(runtime, () => resSpy);
      const gate = finSpy.gateAfter(CLAIMS_LOCK); // the finalize-shaped transaction holds all four lock classes
      const finishing = fin.runner.run((ctx) => fin.store.lockForFinalize(ctx, key));
      const finPid = await gate.reached;
      expect(await lockSnapshot(runtime, key, claimKeys)).toEqual({ fence: true, pending: true, images: true, claims: true });
      const restarting = res.runner.run((ctx) => res.store.restart(ctx, restartInput(key)));
      const waiting = await waitForBlocked(runtime, (w) => FENCE_LOCK.test(w.query));
      expect(waiting.blockers).toContain(finPid);
      expect(waiting.has_ungranted_lock).toBe(true); // pg_locks: an ungranted lock of the waiting backend
      // the waiting backend has issued nothing past the fence lock: it holds no lower or higher lock
      const issued = resSpy.statements.filter((s) => s.pid === waiting.pid).map((s) => s.sql);
      expect(issued.filter((s) => /FOR UPDATE/.test(s))).toHaveLength(1);
      expect(issued.at(-1)).toMatch(FENCE_LOCK);
      gate.release();
      const [snapshot, outcome] = await Promise.all([finishing, restarting]);
      expect(snapshot?.fence.generation).toBe(1); // it locked before the restart
      expect(outcome).toMatchObject({ outcome: 'restarted', generation: 2 });
    });

    it('restart first: a finalize-shaped request waits at the fence and then sees generation 2', async () => {
      const { key } = await seeded(true);
      const resSpy = new SpyDb(h.db);
      const finSpy = new SpyDb(h.db);
      const res = harness(runtime, () => resSpy);
      const fin = harness(runtime, () => finSpy);
      const gate = resSpy.gateAfter(PENDING_LOCK); // the restart holds the fence and the pending row
      const restarting = res.runner.run((ctx) => res.store.restart(ctx, restartInput(key)));
      const resPid = await gate.reached;
      const finishing = fin.runner.run((ctx) => fin.store.lockForFinalize(ctx, key));
      const waiting = await waitForBlocked(runtime, (w) => FENCE_LOCK.test(w.query));
      expect(waiting.blockers).toContain(resPid);
      expect(waiting.has_ungranted_lock).toBe(true);
      expect(finSpy.statements.filter((s) => s.pid === waiting.pid && /FOR UPDATE/.test(s.sql))).toHaveLength(1);
      gate.release();
      const [outcome, snapshot] = await Promise.all([restarting, finishing]);
      expect(outcome).toMatchObject({ outcome: 'restarted', generation: 2 });
      expect(snapshot?.fence.generation).toBe(2);
      expect(snapshot?.pending?.generation).toBe(2);
    });

    it('twenty concurrent restart and finalize-shaped pairs: every one completes, no deadlock (40P01) and no lock timeout', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, async (_, i) => {
          const { key } = await seeded(true);
          const jobs = [
            () => h.runner.run((ctx) => h.store.restart(ctx, restartInput(key))),
            () => h.runner.run((ctx) => h.store.lockForFinalize(ctx, key)),
          ];
          if (i % 2 === 1) jobs.reverse(); // the start order alternates
          return Promise.all(jobs.map((job) => job()));
        }),
      );
      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    });
  });

  describe('lock timeout (55P03) and deadlock (40P01) become one typed error: 409 request_in_progress', () => {
    it('a lock held by another transaction past lock_timeout', async () => {
      const { key } = await seeded();
      const quick = harness(runtime, undefined, 300);
      const holder = await runtime.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [key.clientId]);
        const before = await snapshotOf(runtime, key);
        const started = Date.now();
        const failure = await quick.runner
          .run((ctx) => quick.store.replace(ctx, { key, expectedGeneration: 1, expectedSubmissionVersion: 1, pair: PAIR, metadata: metadata(), images: [] }))
          .catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(TransactionConflictError);
        expect(failure).toBeInstanceOf(CaptureHttpError);
        expect(failure).toMatchObject({ code: 'request_in_progress', reason: 'lock_timeout' });
        expect(ERROR_REGISTRY[(failure as CaptureHttpError).code]).toBe(409);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        expect(Date.now() - started).toBeLessThan(3000);
        expect(await snapshotOf(runtime, key)).toBe(before);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      // the connection went back to the pool in a usable state
      expect(await quick.runner.run((ctx) => quick.store.lockForFinalize(ctx, key))).not.toBeNull();
    });

    it('a deadlock the server breaks (built from two fence rows locked in opposite orders)', async () => {
      const a = (await seeded()).key;
      const b = (await seeded()).key;
      const repos = createPgRepositories();
      const raw = await runtime.connect();
      try {
        await raw.query('BEGIN');
        await raw.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [b.clientId]);
        const failing = h.runner
          .run(async (ctx) => {
            await repos.fences.lock(ctx, a);
            await sleep(300);
            await repos.fences.lock(ctx, b); // waits for raw
          })
          .catch((e: unknown) => e);
        await sleep(700); // the runner is already waiting; now raw asks for a, closing the cycle
        const rawWait = raw.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [a.clientId]).catch((e: unknown) => e);
        const failure = await failing;
        expect(failure).toBeInstanceOf(TransactionConflictError);
        expect(failure).toMatchObject({ code: 'request_in_progress', reason: 'deadlock' });
        await rawWait; // granted once the victim rolled back
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined);
        raw.release();
      }
    });
  });

  it('a transaction that fails after writes rolls everything back (create, then a failing statement)', async () => {
    const key = newKey();
    await expect(
      h.runner.run(async (ctx) => {
        await h.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images: [photo()] });
        await ctx.read('SELECT 1/0', []);
      }),
    ).rejects.toMatchObject({ code: '22012' });
    expect(await fenceRowOf(runtime, key)).toBeUndefined();
    expect(await imagesOf(runtime, key)).toEqual([]);
    expect(await claimsOf(runtime, key)).toEqual([]);
  });
});
