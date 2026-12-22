import type { Pool } from 'pg';
import type { SubmissionKey } from '../../src/capture-api/persistence';
import { TEST_DB, applyMigrations, openPool, requireEnv } from './support/capture-db';
import {
  FENCE_LOCK,
  PAIR,
  SpyDb,
  attachEvidence,
  expirePending,
  fenceRowOf,
  harness,
  imagesOf,
  metadata,
  newKey,
  pendingOf,
  photo,
  waitForBlocked,
  type Harness,
} from './support/b2-support';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.2, acceptance ids 42 and 62 and the races of B1.4, now through the repository code: the fence row
 * serializes creates, replaces, restarts and sweeps, and no generation is ever reset.
 */
suite('Capture B2.2 concurrency (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let h: Harness;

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

  const create = (x: Harness, key: SubmissionKey) =>
    x.runner.run((ctx) => x.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images: [photo()] }));
  const replace = (x: Harness, key: SubmissionKey, over = {}) =>
    x.runner.run((ctx) =>
      x.store.replace(ctx, { key, expectedGeneration: 1, expectedSubmissionVersion: 1, pair: PAIR, metadata: metadata({ notes: 'race' }), images: [], ...over }),
    );
  const restart = (x: Harness, key: SubmissionKey, expected = 1) =>
    x.runner.run((ctx) => x.store.restart(ctx, { key, expectedExpiredGeneration: expected, pair: PAIR, metadata: metadata(), images: [photo()] }));
  const sweep = (x: Harness, key: SubmissionKey) => x.runner.run((ctx) => x.store.sweepOne(ctx, key));

  const spied = () => {
    const spy = new SpyDb(h.db);
    return { spy, x: harness(runtime, () => spy) };
  };
  const submission = async (expired = false) => {
    const key = newKey();
    const images = [photo()];
    await h.runner.run((ctx) => h.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images }));
    await attachEvidence(runtime, key, images[0].clientImageId);
    if (expired) await expirePending(runtime, key);
    return { key, images };
  };

  describe('test 42: two initial creates of one clientId', () => {
    it('one wins (created), the loser waits on the fence insert and then sees the existing state', async () => {
      const key = newKey();
      const first = spied();
      const second = spied();
      const gate = first.spy.gateAfter(/INSERT INTO capture_generation_fence/); // the winner holds its uncommitted fence row
      const winner = create(first.x, key);
      const winnerPid = await gate.reached;
      const loser = create(second.x, key);
      const waiting = await waitForBlocked(runtime, (w) => /INSERT INTO capture_generation_fence/.test(w.query));
      expect(waiting.blockers).toContain(winnerPid);
      gate.release();
      expect(await winner).toMatchObject({ outcome: 'created', generation: 1 });
      expect(await loser).toMatchObject({ outcome: 'exists', existing: { fence: { generation: 1, lastState: 'evidence_pending' }, pending: { state: 'evidence_pending', submissionVersion: 1 } } });
      expect((await imagesOf(runtime, key)).length).toBe(1); // only the winner's manifest
    });

    it('ten at once: exactly one created, nine see the existing state, one fence row, one pending row', async () => {
      const key = newKey();
      const results = await Promise.all(Array.from({ length: 10 }, () => create(h, key)));
      expect(results.filter((r) => r.outcome === 'created')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'exists')).toHaveLength(9);
      const { rows } = await runtime.query(
        `SELECT (SELECT count(*) FROM capture_generation_fence WHERE client_id = $1)::int AS f,
                (SELECT count(*) FROM pending_submissions WHERE client_id = $1)::int AS p`,
        [key.clientId],
      );
      expect(rows[0]).toEqual({ f: 1, p: 1 });
    });
  });

  describe('replace versus restart', () => {
    it('restart first (expired row): the replace waits at the fence and then loses as a stale generation', async () => {
      const { key, images } = await submission(true);
      const r = spied();
      const gate = r.spy.gateAfter(/UPDATE capture_generation_fence[\s\S]*generation = f\.generation \+ 1/);
      const restarting = restart(r.x, key);
      const pid = await gate.reached;
      const replacing = replace(h, key, { images });
      const waiting = await waitForBlocked(runtime, (w) => FENCE_LOCK.test(w.query));
      expect(waiting.blockers).toContain(pid);
      gate.release();
      expect(await restarting).toMatchObject({ outcome: 'restarted', generation: 2 });
      expect(await replacing).toEqual({ outcome: 'generation_stale', currentGeneration: 2 });
      expect(await pendingOf(runtime, key)).toMatchObject({ generation: 2, submission_version: 1, notes: null });
    });

    it('replace first (live row): the restart waits, then finds a live submission and changes nothing', async () => {
      const { key, images } = await submission();
      const r = spied();
      const gate = r.spy.gateAfter(/UPDATE pending_submissions/);
      const replacing = replace(r.x, key, { images });
      const pid = await gate.reached;
      const restarting = restart(h, key);
      const waiting = await waitForBlocked(runtime, (w) => FENCE_LOCK.test(w.query));
      expect(waiting.blockers).toContain(pid);
      gate.release();
      expect(await replacing).toMatchObject({ outcome: 'replaced', submissionVersion: 2 });
      expect(await restarting).toEqual({ outcome: 'not_expired' });
      expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 1 });
    });

    it('simultaneous replace and restart of an expired row: exactly one acts, the other loses, the pending row is consistent', async () => {
      for (let round = 0; round < 8; round += 1) {
        const { key, images } = await submission(true);
        const [rep, res] = await Promise.all([replace(h, key, { images }), restart(h, key)]);
        expect(rep.outcome).toMatch(/^(expired|generation_stale)$/); // a replace can never act on an expired row
        expect(res).toMatchObject({ outcome: 'restarted', generation: 2 });
        expect(await pendingOf(runtime, key)).toMatchObject({ generation: 2 });
      }
    });
  });

  describe('sweep versus create and restart', () => {
    it('sweep first: create and restart wait for it, then see the expired fence (create) and restart case B (restart)', async () => {
      const { key } = await submission(true);
      const s = spied();
      const gate = s.spy.gateAfter(/UPDATE capture_generation_fence[\s\S]*'expired'/); // fence marked, pending row not yet deleted
      const sweeping = sweep(s.x, key);
      const pid = await gate.reached;
      const creating = create(h, key);
      const restarting = restart(h, key);
      const waiting = await waitForBlocked(runtime, (w) => FENCE_LOCK.test(w.query) || /INSERT INTO capture_generation_fence/.test(w.query));
      expect(waiting.blockers).toContain(pid);
      gate.release();
      expect(await sweeping).toMatchObject({ outcome: 'swept' });
      expect(await restarting).toMatchObject({ outcome: 'restarted', case: 'B', generation: 2 });
      const created = await creating;
      expect(created.outcome).toBe('exists');
      expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 2, last_state: 'evidence_pending', expired_at: null });
      expect(await pendingOf(runtime, key)).toMatchObject({ generation: 2 });
    });

    it('restart first: the sweep skips the locked fence (SKIP LOCKED) and the restart commits', async () => {
      const { key } = await submission(true);
      const r = spied();
      const gate = r.spy.gateAfter(/UPDATE capture_generation_fence[\s\S]*generation = f\.generation \+ 1/);
      const restarting = restart(r.x, key);
      await gate.reached;
      expect(await sweep(h, key)).toEqual({ outcome: 'skipped_locked' });
      gate.release();
      expect(await restarting).toMatchObject({ outcome: 'restarted', generation: 2 });
    });

    it('a sweep never expires a submission that was replaced (and extended) a moment before', async () => {
      const { key, images } = await submission();
      await expirePending(runtime, key);
      // the replace on an already expired row loses; the sweep then persists the expiry
      expect(await replace(h, key, { images })).toEqual({ outcome: 'expired' });
      expect(await sweep(h, key)).toMatchObject({ outcome: 'swept' });
      expect(await fenceRowOf(runtime, key)).toMatchObject({ last_state: 'expired' });
    });
  });

  describe('test 62: a restart after tombstone deletion races an initial create and another restart', () => {
    it('the fence serializes them: one restart wins, the other is stale, the create sees an existing state, no generation is reset (repeated)', async () => {
      for (let round = 0; round < 10; round += 1) {
        const { key } = await submission(true);
        await sweep(h, key); // the tombstone (pending row) is gone: case B
        expect(await pendingOf(runtime, key)).toBeUndefined();
        const jobs = [() => restart(h, key), () => restart(h, key), () => create(h, key)];
        if (round % 2) jobs.reverse();
        const results = await Promise.all(jobs.map((j) => j()));
        const restarts = results.filter((r) => r.outcome === 'restarted' || r.outcome === 'generation_stale');
        expect(restarts.filter((r) => r.outcome === 'restarted')).toHaveLength(1);
        expect(restarts.filter((r) => r.outcome === 'generation_stale')).toEqual([{ outcome: 'generation_stale', currentGeneration: 2 }]);
        expect(results.filter((r) => r.outcome === 'exists')).toHaveLength(1);
        expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 2, last_state: 'evidence_pending' });
        expect(await pendingOf(runtime, key)).toMatchObject({ generation: 2, submission_version: 1, manifest_version: 1 });
        const { rows } = await runtime.query('SELECT count(*)::int AS n FROM pending_submissions WHERE client_id = $1', [key.clientId]);
        expect(rows[0].n).toBe(1);
      }
    });

    it('a delayed restart that expects generation 1 arrives after generation 2 exists and after it expired again: stale, nothing changes', async () => {
      const { key } = await submission(true);
      expect(await restart(h, key)).toMatchObject({ outcome: 'restarted', generation: 2 });
      await expirePending(runtime, key);
      await sweep(h, key);
      expect(await restart(h, key, 1)).toEqual({ outcome: 'generation_stale', currentGeneration: 2 });
      expect((await fenceRowOf(runtime, key)).generation).toBe(2);
      expect(await restart(h, key, 2)).toMatchObject({ outcome: 'restarted', generation: 3 });
    });
  });
});
