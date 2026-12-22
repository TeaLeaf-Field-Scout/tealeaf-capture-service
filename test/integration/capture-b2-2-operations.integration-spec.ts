import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createPgRepositories, DuplicateManifestImageError, type SubmissionState } from '../../src/capture-api/persistence';
import {
  OTHER_ESTATE_ID,
  TEST_DB,
  applyMigrations,
  countRows,
  newOwner,
  openPool,
  requireEnv,
  seedFinalized,
} from './support/capture-db';
import {
  PAIR,
  attachEvidence,
  claimsOf,
  expirePending,
  fenceRowOf,
  harness,
  imagesOf,
  metadata,
  newKey,
  pendingOf,
  photo,
  snapshotOf,
  type Harness,
} from './support/b2-support';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(40_000);

/**
 * B2.2: the repository operations over the B1 schema, as the runtime role, with synthetic data. Every conditional
 * statement carries the expected state in WHERE; the affected row count decides; a loser changes nothing.
 */
suite('Capture B2.2 repository operations (capture_test_db)', () => {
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

  const create = (key = newKey(), images = [photo(), photo()]) =>
    h.runner.run((ctx) => h.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata(), images })).then((result) => ({ key, images, result }));

  const replace = (key: ReturnType<typeof newKey>, over: Partial<Parameters<Harness['store']['replace']>[1]> = {}) =>
    h.runner.run((ctx) =>
      h.store.replace(ctx, {
        key,
        expectedGeneration: 1,
        expectedSubmissionVersion: 1,
        pair: PAIR,
        metadata: metadata({ notes: 'replaced' }),
        images: [],
        ...over,
      }),
    );

  const restart = (key: ReturnType<typeof newKey>, over: Partial<Parameters<Harness['store']['restart']>[1]> = {}) =>
    h.runner.run((ctx) =>
      h.store.restart(ctx, {
        key,
        expectedExpiredGeneration: 1,
        pair: PAIR,
        metadata: metadata({ notes: 'restarted' }),
        images: [photo()],
        ...over,
      }),
    );

  const sweep = (key: ReturnType<typeof newKey>) => h.runner.run((ctx) => h.store.sweepOne(ctx, key));

  describe('initial create', () => {
    it('inserts the fence, the pending row at generation 1 and the declared images in one transaction', async () => {
      const { key, images, result } = await create();
      expect(result).toMatchObject({ outcome: 'created', generation: 1, submissionVersion: 1, manifestVersion: 1 });
      const fence = await fenceRowOf(runtime, key);
      expect(fence).toMatchObject({ generation: 1, last_state: 'evidence_pending', last_submission_version: 1, last_manifest_version: 1 });
      expect(fence.estate_id).toBe(PAIR.estateId);
      const pending = await pendingOf(runtime, key);
      expect(pending).toMatchObject({ generation: 1, state: 'evidence_pending', submission_version: 1, manifest_version: 1 });
      expect((await imagesOf(runtime, key)).map((i) => i.client_image_id as string).sort((a, b) => a.localeCompare(b))).toEqual(images.map((i) => i.clientImageId).sort((a, b) => a.localeCompare(b)));
      expect((await imagesOf(runtime, key)).every((i) => i.status === 'declared' && i.manifest_version === 1)).toBe(true);
    });

    it('sets expires_at to the one sampled database instant plus seven days (clock_timestamp, after the lock)', async () => {
      const { key } = await create();
      const { rows } = await runtime.query(
        `SELECT expires_at - last_activity_at AS span, last_activity_at <= clock_timestamp() AS past
           FROM pending_submissions WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        [key.userId, key.resourceType, key.clientId],
      );
      expect(rows[0].span).toEqual({ days: 7 });
      expect(rows[0].past).toBe(true);
    });

    it('a second create for the same clientId lock-reads the existing state and writes nothing', async () => {
      const { key } = await create();
      const before = await snapshotOf(runtime, key);
      const { result } = await create(key);
      expect(result).toMatchObject({ outcome: 'exists', existing: { fence: { generation: 1, lastState: 'evidence_pending' }, pending: { state: 'evidence_pending', timedOut: false } } });
      expect(await snapshotOf(runtime, key)).toBe(before);
    });

    it('reports an expiry the sweep has not persisted yet (timedOut by the database clock)', async () => {
      const { key } = await create();
      await expirePending(runtime, key);
      const { result } = await create(key);
      expect(result).toMatchObject({ outcome: 'exists', existing: { pending: { timedOut: true }, fence: { lastState: 'evidence_pending' } } });
    });

    it('test 21: a finalized clientId stays unique: the create reports it and creates nothing', async () => {
      const owner = newOwner();
      const ids = await seedFinalized(runtime, owner);
      const before = await snapshotOf(runtime, owner);
      const { result } = await create(owner);
      expect(result).toMatchObject({ outcome: 'exists', existing: { fence: { lastState: 'finalized', observationId: ids.observationId }, pending: null } });
      expect(await snapshotOf(runtime, owner)).toBe(before);
      expect(await countRows(runtime, 'pending_submissions', owner)).toBe(0);
      // the fence is permanent: the runtime role cannot delete it
      await expect(runtime.query('DELETE FROM capture_generation_fence WHERE client_id = $1', [owner.clientId])).rejects.toMatchObject({ code: '42501' });
    });

    it('refuses duplicate clientImageId values before writing anything', async () => {
      const dup = photo();
      const key = newKey();
      await expect(create(key, [dup, dup])).rejects.toBeInstanceOf(DuplicateManifestImageError);
      expect(await fenceRowOf(runtime, key)).toBeUndefined();
    });

    it('a create whose pending insert fails rolls back the fence row too (one transaction)', async () => {
      const key = newKey();
      await expect(
        h.runner.run((ctx) =>
          h.store.createInitial(ctx, { key, pair: PAIR, metadata: metadata({ latitude: 999 }), images: [photo()] }),
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await fenceRowOf(runtime, key)).toBeUndefined();
    });
  });

  describe('replace', () => {
    it('same photos: submission version + 1, manifest unchanged, metadata rewritten, expiry extended, fence versions follow', async () => {
      const { key, images } = await create();
      await runtime.query(`UPDATE pending_submissions SET expires_at = now() + interval '1 day' WHERE client_id = $1`, [key.clientId]);
      const result = await replace(key, { images });
      expect(result).toMatchObject({ outcome: 'replaced', generation: 1, submissionVersion: 2, manifestVersion: 1, state: 'evidence_pending', manifestChanged: false, invalidatedClaims: 0 });
      const pending = await pendingOf(runtime, key);
      expect(pending).toMatchObject({ submission_version: 2, manifest_version: 1, notes: 'replaced' });
      const { rows } = await runtime.query(`SELECT expires_at > now() + interval '6 days' AS extended FROM pending_submissions WHERE client_id = $1`, [key.clientId]);
      expect(rows[0].extended).toBe(true);
      expect(await fenceRowOf(runtime, key)).toMatchObject({ last_submission_version: 2, last_manifest_version: 1 });
    });

    it('a changed manifest: removed and changed photos lose their evidence claims (deletion), new ones are declared', async () => {
      const { key, images } = await create(newKey(), [photo(), photo(), photo()]);
      const [keep, remove, change] = images;
      const keptKey = await attachEvidence(runtime, key, keep.clientImageId);
      const removedKey = await attachEvidence(runtime, key, remove.clientImageId);
      const changedKey = await attachEvidence(runtime, key, change.clientImageId);
      const added = photo();
      const result = await replace(key, { images: [keep, { ...change, sha256: photo('other').sha256 }, added] });
      expect(result).toMatchObject({ outcome: 'replaced', submissionVersion: 2, manifestVersion: 2, manifestChanged: true, invalidatedClaims: 2 });
      const claims = Object.fromEntries((await claimsOf(runtime, key)).map((c) => [c.object_key, c]));
      expect(claims[keptKey]).toMatchObject({ kind: 'evidence', finalized: false });
      expect(claims[removedKey].kind).toBe('deletion');
      expect(claims[changedKey].kind).toBe('deletion');
      const rows = await imagesOf(runtime, key);
      expect(rows.map((r) => r.client_image_id as string).sort((a, b) => a.localeCompare(b))).toEqual([keep.clientImageId, change.clientImageId, added.clientImageId].sort((a, b) => a.localeCompare(b)));
      const byId = Object.fromEntries(rows.map((r) => [r.client_image_id, r]));
      expect(byId[keep.clientImageId]).toMatchObject({ status: 'validated', object_key: keptKey, manifest_version: 1 });
      expect(byId[change.clientImageId]).toMatchObject({ status: 'declared', object_key: null, manifest_version: 2 });
      expect(byId[added.clientImageId]).toMatchObject({ status: 'declared', manifest_version: 2 });
      expect(await fenceRowOf(runtime, key)).toMatchObject({ last_submission_version: 2, last_manifest_version: 2 });
    });

    it('a quarantined row: new photo returns it to evidence_pending (manifest + 1); metadata only keeps it quarantined without extending expiry', async () => {
      const { key, images } = await create(newKey(), [photo()]);
      await runtime.query(`UPDATE pending_submissions SET state = 'quarantined', quarantined_at = now() WHERE client_id = $1`, [key.clientId]);
      await runtime.query(`UPDATE capture_generation_fence SET last_state = 'quarantined' WHERE client_id = $1`, [key.clientId]);
      const expiryBefore = (await pendingOf(runtime, key)).expires_at;
      const same = await replace(key, { images });
      expect(same).toMatchObject({ outcome: 'replaced', state: 'quarantined', manifestVersion: 1, submissionVersion: 2 });
      expect((await pendingOf(runtime, key)).expires_at).toEqual(expiryBefore);
      const released = await replace(key, { expectedSubmissionVersion: 2, images: [photo()] });
      expect(released).toMatchObject({ outcome: 'replaced', state: 'evidence_pending', manifestVersion: 2, submissionVersion: 3 });
    });

    describe('loses cleanly: the expected state is in WHERE, nothing changes', () => {
      it.each([
        ['wrong generation', { expectedGeneration: 7 }, { outcome: 'generation_stale', currentGeneration: 1 }],
        ['wrong submission version', { expectedSubmissionVersion: 9 }, { outcome: 'version_conflict', currentSubmissionVersion: 1 }],
        ['another pair', { pair: { estateId: OTHER_ESTATE_ID, divisionId: PAIR.divisionId } }, { outcome: 'context_immutable' }],
      ])('%s', async (_label, over, expected) => {
        const { key, images } = await create();
        const before = await snapshotOf(runtime, key);
        expect(await replace(key, { images, ...over })).toMatchObject(expected);
        expect(await snapshotOf(runtime, key)).toBe(before);
      });

      it('expired (by the database clock, before any sweep): 410 case, and expired outranks a wrong generation', async () => {
        const { key, images } = await create();
        await expirePending(runtime, key);
        const before = await snapshotOf(runtime, key);
        expect(await replace(key, { images })).toEqual({ outcome: 'expired' });
        expect(await replace(key, { images, expectedGeneration: 9 })).toEqual({ outcome: 'expired' });
        expect(await snapshotOf(runtime, key)).toBe(before);
      });

      it('after the sweep (pending row gone, fence expired): expired', async () => {
        const { key } = await create();
        await expirePending(runtime, key);
        await sweep(key);
        expect(await replace(key)).toEqual({ outcome: 'expired' });
      });

      it('finalized and unknown', async () => {
        const owner = newOwner();
        await seedFinalized(runtime, owner);
        expect(await replace(owner)).toEqual({ outcome: 'finalized' });
        expect(await replace(newKey())).toEqual({ outcome: 'not_found' });
      });

      it('the conditional UPDATE itself reports zero rows for each changed precondition', async () => {
        const { key } = await create();
        const repos = createPgRepositories();
        const tryReplace = (expected: Partial<{ generation: number; submissionVersion: number; manifestVersion: number; state: SubmissionState }>) =>
          h.runner.run(async (ctx) => {
            await repos.fences.lock(ctx, key);
            await repos.pendings.lock(ctx, key);
            const now = await ctx.instant();
            return repos.pendings.conditionalReplace(
              ctx,
              key,
              { generation: 1, submissionVersion: 1, manifestVersion: 1, state: 'evidence_pending', ...expected },
              PAIR,
              { metadata: metadata({ notes: 'lost' }), manifestVersion: 1, state: 'evidence_pending', extendExpiry: true },
              now,
              1000,
            );
          });
        const before = await snapshotOf(runtime, key);
        expect(await tryReplace({ generation: 2 })).toBeNull();
        expect(await tryReplace({ submissionVersion: 2 })).toBeNull();
        expect(await tryReplace({ manifestVersion: 2 })).toBeNull();
        expect(await tryReplace({ state: 'quarantined' })).toBeNull();
        expect(await snapshotOf(runtime, key)).toBe(before);
        expect(await tryReplace({})).toBeInstanceOf(Date);
      });
    });
  });

  describe('restart', () => {
    it('case A: an expired pending row still exists: claims become deletion claims, generation + 1, versions 1, fence cleared', async () => {
      const { key, images } = await create(newKey(), [photo(), photo()]);
      const keys = [await attachEvidence(runtime, key, images[0].clientImageId), await attachEvidence(runtime, key, images[1].clientImageId)];
      await expirePending(runtime, key);
      const newPhoto = photo();
      const result = await restart(key, { images: [newPhoto] });
      expect(result).toMatchObject({ outcome: 'restarted', case: 'A', generation: 2, submissionVersion: 1, manifestVersion: 1 });
      expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 2, last_state: 'evidence_pending', expired_at: null });
      expect(await pendingOf(runtime, key)).toMatchObject({ generation: 2, state: 'evidence_pending', submission_version: 1, manifest_version: 1, notes: 'restarted' });
      expect((await imagesOf(runtime, key)).map((i) => [i.client_image_id, i.generation, i.status])).toEqual([[newPhoto.clientImageId, 2, 'declared']]);
      const claims = await claimsOf(runtime, key);
      expect(claims.filter((c) => keys.includes(c.object_key)).every((c) => c.kind === 'deletion')).toBe(true);
    });

    it('case B: the tombstone is gone and the fence says expired: the request alone restarts, expired_at cleared', async () => {
      const { key } = await create();
      await expirePending(runtime, key);
      expect(await sweep(key)).toMatchObject({ outcome: 'swept' });
      expect(await pendingOf(runtime, key)).toBeUndefined();
      expect(await fenceRowOf(runtime, key)).toMatchObject({ last_state: 'expired' });
      const result = await restart(key);
      expect(result).toMatchObject({ outcome: 'restarted', case: 'B', generation: 2 });
      expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 2, last_state: 'evidence_pending', expired_at: null });
      expect(await pendingOf(runtime, key)).toMatchObject({ generation: 2, state: 'evidence_pending' });
    });

    it('leaves the fence versions alone (the B1 trigger forbids lowering them): the new pending row starts at 1', async () => {
      const { key, images } = await create();
      await replace(key, { images });
      await expirePending(runtime, key);
      await restart(key);
      expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 2, last_submission_version: 2 });
      expect(await pendingOf(runtime, key)).toMatchObject({ submission_version: 1 });
    });

    describe('loses cleanly', () => {
      it.each([
        ['a stale expected generation', { expectedExpiredGeneration: 5 }, { outcome: 'generation_stale', currentGeneration: 1 }],
        ['another pair', { pair: { estateId: OTHER_ESTATE_ID, divisionId: PAIR.divisionId } }, { outcome: 'context_immutable' }],
      ])('expired submission, %s', async (_label, over, expected) => {
        const { key } = await create();
        await expirePending(runtime, key);
        const before = await snapshotOf(runtime, key);
        expect(await restart(key, over)).toMatchObject(expected);
        expect(await snapshotOf(runtime, key)).toBe(before);
      });

      it('a live submission is not restartable', async () => {
        const { key } = await create();
        const before = await snapshotOf(runtime, key);
        expect(await restart(key)).toEqual({ outcome: 'not_expired' });
        expect(await snapshotOf(runtime, key)).toBe(before);
      });

      it('finalized and unknown', async () => {
        const owner = newOwner();
        await seedFinalized(runtime, owner);
        expect(await restart(owner)).toEqual({ outcome: 'finalized' });
        expect(await restart(newKey())).toEqual({ outcome: 'not_found' });
      });

      it('a delayed restart after another restart and a second expiry: stale, the generation never goes down', async () => {
        const { key } = await create();
        await expirePending(runtime, key);
        expect(await restart(key)).toMatchObject({ outcome: 'restarted', generation: 2 });
        await expirePending(runtime, key);
        expect(await restart(key, { expectedExpiredGeneration: 1 })).toEqual({ outcome: 'generation_stale', currentGeneration: 2 });
        expect((await fenceRowOf(runtime, key)).generation).toBe(2);
      });
    });
  });

  describe('expire sweep (one submission, unwired)', () => {
    it('marks the fence expired with expired_at equal to the pending expires_at, turns claims into deletion claims, then deletes the pending row', async () => {
      const { key, images } = await create(newKey(), [photo(), photo()]);
      const claimKey = await attachEvidence(runtime, key, images[0].clientImageId);
      await expirePending(runtime, key);
      const expiresAt = (await pendingOf(runtime, key)).expires_at;
      const result = await sweep(key);
      expect(result).toMatchObject({ outcome: 'swept', generation: 1, invalidatedClaims: 1 });
      const fence = await fenceRowOf(runtime, key);
      expect(fence).toMatchObject({ last_state: 'expired', generation: 1 });
      expect(fence.expired_at).toEqual(expiresAt);
      expect(await pendingOf(runtime, key)).toBeUndefined();
      expect(await imagesOf(runtime, key)).toEqual([]);
      expect((await claimsOf(runtime, key)).find((c) => c.object_key === claimKey)?.kind).toBe('deletion');
    });

    it('does nothing for a submission that has not timed out, one already expired, a finalized one and an unknown one', async () => {
      const live = (await create()).key;
      const before = await snapshotOf(runtime, live);
      expect(await sweep(live)).toEqual({ outcome: 'not_expired' });
      expect(await snapshotOf(runtime, live)).toBe(before);
      await expirePending(runtime, live);
      await sweep(live);
      expect(await sweep(live)).toEqual({ outcome: 'nothing' });
      const owner = newOwner();
      await seedFinalized(runtime, owner);
      expect(await sweep(owner)).toEqual({ outcome: 'nothing' });
      expect(await sweep(newKey())).toEqual({ outcome: 'nothing' });
    });

    it('statement order: fence marked, then claims, then the pending row deleted', async () => {
      const { key, images } = await create(newKey(), [photo()]);
      await attachEvidence(runtime, key, images[0].clientImageId);
      await expirePending(runtime, key);
      const statements: string[] = [];
      const spied = harness(runtime, (db) => ({
        connect: async () => {
          const c = await db.connect();
          return { query: (t, v) => (statements.push(t), c.query(t, v)), release: (d) => c.release(d) };
        },
        query: (t, v) => db.query(t, v),
      }));
      await spied.runner.run((ctx) => spied.store.sweepOne(ctx, key));
      const at = (re: RegExp) => statements.findIndex((s) => re.test(s));
      expect(at(/UPDATE capture_generation_fence[\s\S]*'expired'/)).toBeGreaterThan(-1);
      expect(at(/UPDATE capture_generation_fence[\s\S]*'expired'/)).toBeLessThan(at(/UPDATE object_key_claims/));
      expect(at(/UPDATE object_key_claims/)).toBeLessThan(at(/DELETE FROM pending_submissions/));
    });
  });

  describe('invalidate evidence claim', () => {
    it('evidence to deletion only while not finalized; a deletion claim never turns back', async () => {
      const { key, images } = await create(newKey(), [photo(), photo()]);
      const open = await attachEvidence(runtime, key, images[0].clientImageId);
      const done = await attachEvidence(runtime, key, images[1].clientImageId);
      await runtime.query(`UPDATE object_key_claims SET finalized = true WHERE object_key = $1`, [done]);
      const run = (objectKey: string, owner = key) => h.runner.run((ctx) => h.store.invalidateEvidenceClaim(ctx, { key: owner, objectKey }));
      expect(await run(open)).toEqual({ outcome: 'invalidated' });
      expect(await run(open)).toEqual({ outcome: 'already_deletion' });
      expect(await run(done)).toEqual({ outcome: 'finalized' });
      const claims = Object.fromEntries((await claimsOf(runtime, key)).map((c) => [c.object_key, c]));
      expect(claims[open].kind).toBe('deletion');
      expect(claims[done]).toMatchObject({ kind: 'evidence', finalized: true });
      expect(await run(randomUUID())).toEqual({ outcome: 'unknown' });
    });

    it("another owner's key is unknown to the caller and is not changed", async () => {
      const a = await create(newKey(), [photo()]);
      const b = await create(newKey(), [photo()]);
      const bKey = await attachEvidence(runtime, b.key, b.images[0].clientImageId);
      const result = await h.runner.run((ctx) => h.store.invalidateEvidenceClaim(ctx, { key: a.key, objectKey: bKey }));
      expect(result).toEqual({ outcome: 'unknown' });
      expect((await claimsOf(runtime, b.key))[0].kind).toBe('evidence');
    });
  });

  describe('stored-pair resolver (ID-03)', () => {
    it('returns the fence pair for the caller; an unknown and another user\'s clientId both return null, identically', async () => {
      const { key } = await create();
      expect(await h.resolver.resolve({ userId: key.userId, clientId: key.clientId })).toEqual(PAIR);
      const unknown = await h.resolver.resolve({ userId: key.userId, clientId: randomUUID() });
      const foreign = await h.resolver.resolve({ userId: `synthetic-user-${randomUUID()}`, clientId: key.clientId });
      expect(unknown).toBeNull();
      expect(foreign).toBeNull();
      expect(foreign).toEqual(unknown);
    });

    it('takes no lock and has no side effect: it answers while another transaction holds the fence, and changes nothing', async () => {
      const { key } = await create();
      const holder = await runtime.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [key.clientId]);
        const before = await snapshotOf(runtime, key);
        const started = Date.now();
        expect(await h.resolver.resolve({ userId: key.userId, clientId: key.clientId })).toEqual(PAIR);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(await snapshotOf(runtime, key)).toBe(before);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });

    it('resolves a finalized and an expired submission as well (the pair never changes)', async () => {
      const owner = newOwner();
      await seedFinalized(runtime, owner);
      expect(await h.resolver.resolve({ userId: owner.userId, clientId: owner.clientId })).toEqual(PAIR);
      const { key } = await create();
      await expirePending(runtime, key);
      await sweep(key);
      expect(await h.resolver.resolve({ userId: key.userId, clientId: key.clientId })).toEqual(PAIR);
    });
  });
});
