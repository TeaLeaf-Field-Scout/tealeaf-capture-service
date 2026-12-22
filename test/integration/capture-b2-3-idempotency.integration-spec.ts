import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { CaptureHttpError } from '../../src/common/errors/error-body';
import {
  IdempotencyService,
  IdempotentUnitOfWork,
  LOCK_STEP,
  LockOrderViolation,
  PgIdempotencyRepository,
  StoredAnswerInvalidError,
  TransactionBoundaryViolation,
  computeFingerprint,
  guardPort,
  storedAnswerStillCurrent,
  type EntryKey,
  type IdempotencyDecision,
  type IdempotencyOperation,
  type Ownership,
  type StoredAnswerInput,
  type SubmissionKey,
  type TransactionContext,
} from '../../src/capture-api/persistence';
import { TEST_DB, applyMigrations, openPool, requireEnv, sha256Of } from './support/capture-db';
import { isRowLocked } from './support/idempotency-sql';
import {
  PAIR,
  SpyDb,
  attachEvidence,
  expirePending,
  fenceRowOf,
  harness,
  metadata,
  newKey,
  photo,
  pendingOf,
  sleep,
  waitForBlocked,
  type Harness,
} from './support/b2-support';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.3: the idempotency repository, step 7 (reserve or replay), lock 0 and the completion in the business
 * transaction, over idempotency_entries as the runtime role. Synthetic data only.
 */
suite('Capture B2.3 idempotency (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let h: Harness;
  let repo: PgIdempotencyRepository;
  let service: IdempotencyService;
  let unit: IdempotentUnitOfWork;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
    h = harness(runtime);
    wire(h, 30_000);
  });
  afterAll(async () => {
    if (runtime) {
      await runtime.query(`DELETE FROM pending_submissions WHERE resource_type = 'synthetic_resource' AND state <> 'finalized'`);
      await runtime.end();
    }
    await migrator?.end();
  });

  function wire(x: Harness, jsonLeaseMs: number) {
    repo = new PgIdempotencyRepository(x.db, { idempotencyRetentionMs: 14 * 24 * 60 * 60 * 1000, lockTimeoutMs: 5000 });
    service = new IdempotencyService(repo, { leaseMs: { json: jsonLeaseMs, upload: 120_000 } });
    unit = new IdempotentUnitOfWork(x.runner, repo, service);
  }

  const request = (operation: IdempotencyOperation = 'create', over: Record<string, unknown> = {}) => {
    const user = `synthetic-user-${randomUUID()}`;
    const clientId = randomUUID();
    const idempotencyKey = randomUUID();
    return {
      key: { userId: user, resourceType: 'synthetic_resource', clientId } as SubmissionKey,
      begin: { userId: user, operation, idempotencyKey, clientId, fingerprint: computeFingerprint(operation === 'upload' ? { operation, clientId, upload: { contentType: 'image/synthetic', sizeBytes: 10, sha256: sha256Of('x') } } : { operation, clientId, body: { n: 1, ...over } }) },
    };
  };
  const entryOf = async (b: EntryKey) =>
    (await runtime.query('SELECT * FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3', [b.userId, b.operation, b.idempotencyKey])).rows[0];
  const proceed = (d: IdempotencyDecision): Ownership => {
    if (d.kind !== 'proceed') throw new Error(`expected proceed, got ${d.kind}`);
    return d.ownership;
  };
  const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);
  const code = async (p: Promise<unknown>) => ((await failure(p)) as CaptureHttpError | undefined)?.code;

  /** A create as the business mutation, with its answer. */
  const createWork = (key: SubmissionKey, hook?: () => Promise<void>) => async (ctx: TransactionContext) => {
    const created = await h.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images: [photo()] });
    await hook?.();
    const answer: StoredAnswerInput = { status: 201, body: { clientId: key.clientId, generation: 1 }, resulting: { generation: 1, submissionVersion: 1, manifestVersion: 1 } };
    return { value: created, answer };
  };

  describe('reserve (new key)', () => {
    it('inserts reserved, epoch 1, lease from the database clock (30 s JSON, 120 s upload), retention 14 days, the client id', async () => {
      const r = request('create');
      const o = proceed(await service.begin(r.begin));
      expect(o.epoch).toBe(1);
      const row = await entryOf(r.begin);
      expect(row).toMatchObject({ state: 'reserved', owner_epoch: 1, client_id: r.begin.clientId, fingerprint: r.begin.fingerprint, stored_status: null, stored_body: null });
      const { rows } = await runtime.query(
        `SELECT round(extract(epoch FROM lease_until - created_at))::int AS lease, round(extract(epoch FROM retain_until - created_at) / 86400)::int AS days
           FROM idempotency_entries WHERE idempotency_key = $1`,
        [r.begin.idempotencyKey],
      );
      expect(rows[0]).toEqual({ lease: 30, days: 14 });
      const up = request('upload');
      await service.begin(up.begin);
      const upRow = await runtime.query(`SELECT round(extract(epoch FROM lease_until - created_at))::int AS lease FROM idempotency_entries WHERE idempotency_key = $1`, [up.begin.idempotencyKey]);
      expect(upRow.rows[0].lease).toBe(120);
    });

    it('ten concurrent reserves with one key: one winner, nine request_in_progress', async () => {
      const r = request();
      const results = await Promise.all(Array.from({ length: 10 }, () => service.begin(r.begin).then((d) => d.kind, (e: unknown) => (e as CaptureHttpError).code)));
      expect(results.filter((x) => x === 'proceed')).toHaveLength(1);
      expect(results.filter((x) => x === 'request_in_progress')).toHaveLength(9);
    });

    it('the same key under another user or another operation is a different entry (scoped to user and operation)', async () => {
      const r = request('create');
      proceed(await service.begin(r.begin));
      proceed(await service.begin({ ...r.begin, userId: `synthetic-user-${randomUUID()}` }));
      proceed(await service.begin({ ...r.begin, operation: 'replace', fingerprint: computeFingerprint({ operation: 'replace', clientId: r.begin.clientId, body: {} }) }));
    });
  });

  describe('existing entry', () => {
    it('different fingerprint: 422 idempotency_key_reused, never a stored answer, nothing changes (reserved and completed)', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      const other = { ...r.begin, fingerprint: sha256Of('another request') };
      const before = JSON.stringify(await entryOf(r.begin));
      expect(await code(service.begin(other))).toBe('idempotency_key_reused');
      expect(JSON.stringify(await entryOf(r.begin))).toBe(before);
      await unit.run(o, async () => ({ value: 1, answer: { status: 201, body: { secret: 'stored' } } }));
      const done = JSON.stringify(await entryOf(r.begin));
      const error = (await failure(service.begin(other))) as CaptureHttpError;
      expect(error.code).toBe('idempotency_key_reused');
      expect(JSON.stringify(error)).not.toContain('stored');
      expect(JSON.stringify(await entryOf(r.begin))).toBe(done);
    });

    it('completed, same fingerprint: the stored status and body, identical, with the resulting versions (test 1)', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      const result = await unit.run(o, createWork(r.key));
      expect(result.kind).toBe('completed');
      const replay = await service.begin(r.begin);
      expect(replay).toEqual({ kind: 'replay', answer: { status: 201, body: { clientId: r.key.clientId, generation: 1 }, resulting: { generation: 1, submissionVersion: 1, manifestVersion: 1 } } });
      const again = await service.begin(r.begin);
      expect(again).toEqual(replay);
    });

    it('reserved with a live lease: 409 request_in_progress', async () => {
      const r = request();
      proceed(await service.begin(r.begin));
      expect(await code(service.begin(r.begin))).toBe('request_in_progress');
    });

    it('retention: while the entry exists, a different fingerprint stays refused and the same one replays, even past retain_until', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      await unit.run(o, async () => ({ value: 1, answer: { status: 200, body: { ok: true } } }));
      // a row the application gave a retention that has already passed (the database does not enforce 14 days)
      const old = request();
      await runtime.query(
        `INSERT INTO idempotency_entries (user_id, operation, idempotency_key, fingerprint, state, owner_epoch, lease_until, client_id, retain_until)
         VALUES ($1, 'create', $2, $3, 'reserved', 1, clock_timestamp() + interval '30 seconds', $4, clock_timestamp() + interval '20 milliseconds')`,
        [old.begin.userId, old.begin.idempotencyKey, old.begin.fingerprint, old.begin.clientId],
      );
      await sleep(80);
      expect((await runtime.query('SELECT retain_until < clock_timestamp() AS past FROM idempotency_entries WHERE idempotency_key = $1', [old.begin.idempotencyKey])).rows[0].past).toBe(true);
      expect(await code(service.begin({ ...old.begin, fingerprint: sha256Of('new') }))).toBe('idempotency_key_reused');
      expect(await code(service.begin(old.begin))).toBe('request_in_progress');
      // and the runtime role cannot prune it (B5 only: the trigger limits DELETE, and nothing here deletes)
      expect((await service.begin(r.begin)).kind).toBe('replay');
    });
  });

  describe('takeover (test 40)', () => {
    const shortLease = async () => {
      const x = harness(runtime);
      wire(x, 400);
      return x;
    };

    it('an expired lease is taken over: epoch + 1, new lease; the old epoch can no longer own it', async () => {
      await shortLease();
      const r = request();
      const first = proceed(await service.begin(r.begin));
      await sleep(600);
      const second = await service.begin(r.begin);
      expect(second).toMatchObject({ kind: 'proceed', takenOver: true, ownership: { epoch: 2 } });
      expect((await entryOf(r.begin)).owner_epoch).toBe(2);
      // the old owner: lock 0 refuses it, the business work never runs, nothing changes
      let ran = false;
      const lostResult = await failure(unit.run(first, async () => { ran = true; return { value: 1 }; }));
      expect(ran).toBe(false);
      expect((lostResult as CaptureHttpError).code).toBe('request_in_progress');
      wire(h, 30_000);
    });

    it('a lost takeover race: two takeovers of one expired entry give one winner and one request_in_progress', async () => {
      await shortLease();
      const r = request();
      proceed(await service.begin(r.begin));
      await sleep(600);
      const results = await Promise.all([service.begin(r.begin), service.begin(r.begin)].map((p) => p.then((d) => d.kind, (e: unknown) => (e as CaptureHttpError).code)));
      expect(results.filter((x) => x === 'proceed')).toHaveLength(1);
      expect(results.filter((x) => x === 'request_in_progress')).toHaveLength(1);
      expect((await entryOf(r.begin)).owner_epoch).toBe(2);
      wire(h, 30_000);
    });

    it('takeover while the old owner holds lock 0: the takeover waits, the old owner cannot complete (lease gone), nothing it did survives', async () => {
      const spy = new SpyDb(h.db);
      const x = harness(runtime, () => spy);
      wire(x, 500);
      const r = request();
      const first = proceed(await service.begin(r.begin));
      const gate = spy.gateAfter(/FROM capture_generation_fence[\s\S]*FOR UPDATE|INSERT INTO capture_generation_fence/);
      let slowDone!: () => void;
      const slow = new Promise<void>((resolve) => (slowDone = resolve));
      const oldOwner = failure(unit.run(first, createWork(r.key, () => slow)));
      const ownerPid = await gate.reached; // lock 0 held, business write done up to the fence
      gate.release();
      await sleep(700); // the lease runs out while the old owner still holds lock 0
      const taking = service.begin(r.begin); // reads an expired lease; the takeover UPDATE queues behind lock 0
      const waiting = await waitForBlocked(runtime, (w) => /UPDATE idempotency_entries/.test(w.query));
      expect(waiting.blockers).toContain(ownerPid);
      slowDone(); // the old owner now tries to complete
      const oldFailure = (await oldOwner) as CaptureHttpError;
      expect(oldFailure.code).toBe('request_in_progress'); // lost the lease: rolled back, entry still reserved for the new owner
      const decision = await taking;
      const second = proceed(decision);
      expect(second.epoch).toBe(2);
      expect(await fenceRowOf(runtime, r.key)).toBeUndefined(); // the old owner's business write is gone
      wire(h, 30_000);
      // the new owner completes normally; the old owner, retrying, gets the stored answer and changes nothing
      const done = await unit.run(second, createWork(r.key));
      expect(done.kind).toBe('completed');
      const replayed = await unit.run(first, createWork(r.key));
      expect(replayed).toMatchObject({ kind: 'replay', answer: { status: 201 } });
      expect(await fenceRowOf(runtime, r.key)).toMatchObject({ generation: 1 });
      expect((await entryOf(r.begin)).owner_epoch).toBe(2);
    });

    it('completion by an old epoch changes nothing', async () => {
      await shortLease();
      const r = request();
      const first = proceed(await service.begin(r.begin));
      await sleep(600);
      proceed(await service.begin(r.begin));
      const before = JSON.stringify(await entryOf(r.begin));
      const done = await h.runner.run((ctx) => repo.complete(ctx, first, first.epoch, { status: 201, body: { ok: 1 } }));
      expect(done).toBe(false);
      expect(JSON.stringify(await entryOf(r.begin))).toBe(before);
      wire(h, 30_000);
    });
  });

  describe('lock 0 and completion in the business transaction', () => {
    it('lease expiry between lock 0 and completion rolls the whole mutation back', async () => {
      const x = harness(runtime);
      wire(x, 400);
      const r = request();
      const o = proceed(await service.begin(r.begin));
      const error = (await failure(unit.run(o, createWork(r.key, () => sleep(700))))) as CaptureHttpError;
      expect(error.code).toBe('request_in_progress');
      expect(await fenceRowOf(runtime, r.key)).toBeUndefined();
      expect(await pendingOf(runtime, r.key)).toBeUndefined();
      expect(await entryOf(r.begin)).toMatchObject({ state: 'reserved', owner_epoch: 1, stored_status: null });
      wire(h, 30_000);
    });

    it('the answer and the mutation commit together: a completed entry and its business rows exist together', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      await unit.run(o, createWork(r.key));
      expect(await entryOf(r.begin)).toMatchObject({ state: 'completed', stored_status: 201, owner_epoch: 1, resulting_generation: 1, resulting_submission_version: 1, resulting_manifest_version: 1 });
      expect(await fenceRowOf(runtime, r.key)).toBeDefined();
    });

    it('an answer that cannot be stored rolls the mutation back (a failure, an array, a correlation id, over 64 KiB)', async () => {
      for (const answer of [
        { status: 409, body: { a: 1 } },
        { status: 201, body: [] as unknown as Record<string, unknown> },
        { status: 201, body: { correlationId: 'old-request' } },
        { status: 201, body: { big: 'x'.repeat(70_000) } },
      ]) {
        const r = request();
        const o = proceed(await service.begin(r.begin));
        const error = await failure(unit.run(o, async (ctx) => {
          await h.store.createInitial(ctx, { key: r.key, pair: PAIR, metadata: metadata(), images: [] });
          return { value: 1, answer };
        }));
        expect(error).toBeInstanceOf(StoredAnswerInvalidError);
        expect(await fenceRowOf(runtime, r.key)).toBeUndefined();
        expect((await entryOf(r.begin)).state).toBe('reserved');
      }
    });

    it('business work without an answer stores nothing; the entry stays reserved (a retry with the key sees request_in_progress until the lease ends)', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      const result = await unit.run(o, async () => ({ value: 'conflict' }));
      expect(result).toEqual({ kind: 'unanswered', value: 'conflict' });
      expect((await entryOf(r.begin)).state).toBe('reserved');
      expect(await code(service.begin(r.begin))).toBe('request_in_progress');
    });

    it('a replayed stored answer after a completed restart (test 51): the generation is not incremented again', async () => {
      const fixture = newKey();
      await h.runner.run((ctx) => h.store.createInitial(ctx, { key: fixture, pair: PAIR, metadata: metadata(), images: [photo()] }));
      await expirePending(runtime, fixture);
      const begin = {
        userId: fixture.userId, operation: 'restart' as const, idempotencyKey: randomUUID(), clientId: fixture.clientId,
        fingerprint: computeFingerprint({ operation: 'restart', clientId: fixture.clientId, body: { expectedExpiredGeneration: 1 } }),
      };
      const o = proceed(await service.begin(begin));
      const done = await unit.run<unknown>(o, async (ctx) => {
        const restarted = await h.store.restart(ctx, { key: fixture, expectedExpiredGeneration: 1, pair: PAIR, metadata: metadata(), images: [photo()] });
        if (restarted.outcome !== 'restarted') return { value: restarted };
        return { value: restarted, answer: { status: 201, body: { generation: restarted.generation }, resulting: { generation: restarted.generation, submissionVersion: 1, manifestVersion: 1 } } };
      });
      expect(done.kind).toBe('completed');
      // the response was lost: the identical retry replays the stored 201
      const retry = await service.begin(begin);
      expect(retry).toMatchObject({ kind: 'replay', answer: { status: 201, body: { generation: 2 } } });
      expect((await fenceRowOf(runtime, fixture)).generation).toBe(2);
      const current = { generation: 2, submissionVersion: 1, manifestVersion: 1 };
      if (retry.kind !== 'replay') throw new Error('unreachable');
      expect(storedAnswerStillCurrent(retry.answer.resulting, current)).toBe(true);
      // after a further change (it expires and restarts again) the stored answer is no longer current
      await expirePending(runtime, fixture);
      await h.runner.run((ctx) => h.store.restart(ctx, { key: fixture, expectedExpiredGeneration: 2, pair: PAIR, metadata: metadata(), images: [photo()] }));
      const fence = await fenceRowOf(runtime, fixture);
      expect(storedAnswerStillCurrent(retry.answer.resulting, { generation: fence.generation, submissionVersion: 1, manifestVersion: 1 })).toBe(false);
    });

    it('replace and manifest changes make a stored create answer obsolete (tests 19, 20, 34: the currency check the handlers apply)', async () => {
      const fixture = newKey();
      const images = [photo()];
      await h.runner.run((ctx) => h.store.createInitial(ctx, { key: fixture, pair: PAIR, metadata: metadata(), images }));
      const stored = { generation: 1, submissionVersion: 1, manifestVersion: 1 };
      await attachEvidence(runtime, fixture, images[0].clientImageId);
      await h.runner.run((ctx) => h.store.replace(ctx, { key: fixture, expectedGeneration: 1, expectedSubmissionVersion: 1, pair: PAIR, metadata: metadata(), images: [photo()] }));
      const pending = await pendingOf(runtime, fixture);
      expect(storedAnswerStillCurrent(stored, { generation: pending.generation, submissionVersion: pending.submission_version, manifestVersion: pending.manifest_version })).toBe(false);
    });
  });

  describe('lock order: lock 0 before the fence', () => {
    it('the guard throws when the idempotency entry is locked after the fence', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      await h.runner.run((ctx) => h.store.createInitial(ctx, { key: r.key, pair: PAIR, metadata: metadata(), images: [] }));
      const error = await failure(
        h.runner.run(async (ctx) => {
          await ctx.lock(LOCK_STEP.fence, 'SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [r.key.clientId]);
          await repo.lockOwnEntry(ctx, o, o.epoch); // lock 0 after the fence: out of order
        }),
      );
      expect(error).toBeInstanceOf(LockOrderViolation);
    });

    it('row-lock probes: lock 0 is held before the fence is locked, and both after (pg)', async () => {
      const spy = new SpyDb(h.db);
      const x = harness(runtime, () => spy);
      wire(x, 30_000);
      const fixture = request();
      await h.runner.run((ctx) => h.store.createInitial(ctx, { key: fixture.key, pair: PAIR, metadata: metadata(), images: [] }));
      const o = proceed(await service.begin(fixture.begin));
      const probes: { entry: boolean; fence: boolean }[] = [];
      spy.onStatement = async (_pid, sql) => {
        if (!/FOR UPDATE/.test(sql)) return;
        probes.push({
          entry: await isRowLocked(runtime, 'idempotency_entries', 'idempotency_key = $1', [o.idempotencyKey]),
          fence: await isRowLocked(runtime, 'capture_generation_fence', 'client_id = $1', [fixture.key.clientId]),
        });
      };
      let trace: string[] = [];
      const run = x.runner.run.bind(x.runner);
      x.runner.run = (work) => run(async (ctx) => { trace = ctx.trace; return work(ctx); });
      await unit.run(o, async (ctx) => {
        const lockedState = await x.store.lockForFinalize(ctx, fixture.key);
        return { value: lockedState };
      });
      expect(probes[0]).toEqual({ entry: true, fence: false }); // lock 0 first, the fence not yet
      expect(probes.slice(1).every((p) => p.entry && p.fence)).toBe(true);
      expect(trace[0]).toBe('lock:idempotency');
      expect(trace.indexOf('lock:fence')).toBeGreaterThan(0);
      expect(trace.indexOf('lock:pending')).toBeGreaterThan(trace.indexOf('lock:fence'));
    });

    it('every statement of a unit of work: BEGIN, SET LOCAL, the lock-0 statement first, COMMIT last', async () => {
      const spy = new SpyDb(h.db);
      const x = harness(runtime, () => spy);
      wire(x, 30_000);
      const r = request();
      const o = proceed(await service.begin(r.begin));
      spy.statements.length = 0;
      await unit.run(o, createWork(r.key));
      const own = spy.statements.map((s) => s.sql).filter((s) => !/pg_backend_pid/.test(s));
      expect(own[0]).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
      expect(own[1]).toBe('SET LOCAL lock_timeout = 5000');
      expect(own[2]).toMatch(/FROM idempotency_entries[\s\S]*FOR UPDATE/);
      expect(own.at(-1)).toBe('COMMIT');
      const completion = own.findIndex((s) => /UPDATE idempotency_entries/.test(s));
      expect(completion).toBeGreaterThan(own.findIndex((s) => /INSERT INTO pending_submissions/.test(s)));
    });

    it('no Identity or storage call can happen inside the unit of work (the B2.2 guard stays)', async () => {
      const r = request();
      const o = proceed(await service.begin(r.begin));
      const port = guardPort({ evaluate: () => Promise.resolve('allow') }, 'identity');
      const error = await failure(unit.run(o, async () => ({ value: await port.evaluate() })));
      expect(error).toBeInstanceOf(TransactionBoundaryViolation);
      expect(await port.evaluate()).toBe('allow'); // outside a transaction it works
      expect((await entryOf(r.begin)).state).toBe('reserved');
    });
  });
});
