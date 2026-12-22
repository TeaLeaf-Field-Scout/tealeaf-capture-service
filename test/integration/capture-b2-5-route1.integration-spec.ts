import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { PROVISIONAL_DEFAULTS } from '../../src/authorization/application/authorize-with-budget';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import { fromPgPool, type SubmissionKey } from '../../src/capture-api/persistence';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';
import { TEST_DB, OTHER_ESTATE_ID, SYNTHETIC_RESOURCE, applyMigrations, newOwner, openPool, requireEnv, seedFinalized } from './support/capture-db';
import {
  PAIR,
  SpyDb,
  attachEvidence,
  claimsOf,
  expirePending,
  fenceRowOf,
  harness,
  imagesOf,
  pendingOf,
  photo,
  sleep,
  snapshotOf,
  waitForBlocked,
} from './support/b2-support';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.5, route 1: PUT /api/v1/pending-submissions/{clientId} (initial create and replace) through the B2 test module
 * with the real repositories (runtime role) on PostgreSQL. Synthetic data only. The module is not the application.
 */
suite('Capture B2.5 route 1: create and replace (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let t: CaptureTestApp;
  let spy: SpyDb;
  const USER = 'synthetic-user-1';
  const SUBMIT = CAPTURE_PERMISSIONS.submit;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });
  afterAll(async () => {
    if (runtime) {
      await runtime.query(`DELETE FROM pending_submissions WHERE resource_type = '${SYNTHETIC_RESOURCE}' AND state <> 'finalized'`);
      await runtime.end();
    }
    await migrator?.end();
  });

  const start = async (config?: NonNullable<Parameters<typeof createCaptureTestApp>[0]>['config']) => {
    spy = new SpyDb(fromPgPool(runtime));
    t = await createCaptureTestApp({
      persistence: { db: spy, config: { resourceType: SYNTHETIC_RESOURCE } },
      ...(config ? { config } : {}),
    });
    t.evaluator.grant(USER, SUBMIT, PAIR);
  };
  beforeEach(async () => start());
  afterEach(async () => t.close());

  // ---- helpers ---------------------------------------------------------------------------------------------

  const body = (over: Record<string, unknown> = {}, images = [photo()]) => ({
    estateId: PAIR.estateId,
    divisionId: PAIR.divisionId,
    capturedAt: '2026-12-20T16:41:05+05:30',
    location: { lat: 6.9271, lng: 79.8612, accuracyMeters: 8.5, source: 'device' },
    catalogVersion: 'synthetic-catalog',
    suspectedDiseaseId: 'synthetic-disease',
    symptomIds: ['synthetic-symptom-1', 'synthetic-symptom-2'],
    severity: 'synthetic-severity',
    details: { leafSurface: 'upper' },
    notes: 'first',
    images,
    ...over,
  });
  type Body = ReturnType<typeof body>;
  const keyOf = (clientId: string, userId = USER): SubmissionKey => ({ userId, resourceType: SYNTHETIC_RESOURCE, clientId });
  const send = (clientId: string, key: string | undefined, payload: unknown, extra: { bearer?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { Authorization: extra.bearer ?? t.bearer(), 'Content-Type': 'application/json', ...extra.headers };
    if (key !== undefined) headers['Idempotency-Key'] = key;
    return request(t.app.getHttpServer()).put(`/api/v1/pending-submissions/${clientId}`).set(headers).send(JSON.stringify(payload));
  };
  const replaceBody = (b: Body, over: Record<string, unknown> = {}, version = 1, generation = 1) =>
    ({ ...b, generation, expectedSubmissionVersion: version, ...over });
  const entryOf = async (key: string) => (await runtime.query('SELECT * FROM idempotency_entries WHERE idempotency_key = $1', [key])).rows[0];
  const create = async (b: Body = body(), clientId = randomUUID()) => {
    const key = randomUUID();
    const res = await send(clientId, key, b);
    expect(res.status).toBe(201);
    return { clientId, key, b, res };
  };

  // ---- create ----------------------------------------------------------------------------------------------

  describe('initial create', () => {
    it('201 with the exact receipt, generation 1, versions 1, every photo declared, expiry seven days out (test 1)', async () => {
      const clientId = randomUUID();
      const b = body();
      const res = await send(clientId, randomUUID(), b).set('X-Correlation-Id', 'create-0001-corr');
      expect(res.status).toBe(201);
      expect(res.headers['x-correlation-id']).toBe('create-0001-corr');
      expect(res.body).toEqual({
        clientId,
        state: 'evidence_pending',
        generation: 1,
        submissionVersion: 1,
        manifestVersion: 1,
        estateId: PAIR.estateId,
        divisionId: PAIR.divisionId,
        images: [{ clientImageId: b.images[0].clientImageId, status: 'declared', imageId: null }],
        expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        restartAllowed: false,
        observationId: null,
        revisionId: null,
      });
      const untilExpiry = Date.parse(res.body.expiresAt) - Date.now();
      expect(Math.abs(untilExpiry - 7 * 24 * 3600 * 1000)).toBeLessThan(60_000);
      const key = keyOf(clientId);
      expect(await fenceRowOf(runtime, key)).toMatchObject({ generation: 1, last_state: 'evidence_pending', last_submission_version: 1, last_manifest_version: 1, estate_id: PAIR.estateId, division_id: PAIR.divisionId });
      expect(await pendingOf(runtime, key)).toMatchObject({ generation: 1, state: 'evidence_pending', submission_version: 1, manifest_version: 1, notes: 'first', captured_at_utc_offset_minutes: 330, severity: 'synthetic-severity' });
      expect((await imagesOf(runtime, key)).map((i) => [i.client_image_id, i.status, i.manifest_version, i.object_key])).toEqual([[b.images[0].clientImageId, 'declared', 1, null]]);
    });

    it('the answer is stored in the same transaction: operation create, completed, 201, the three resulting versions', async () => {
      const { key } = await create();
      expect(await entryOf(key)).toMatchObject({ operation: 'create', state: 'completed', stored_status: 201, resulting_generation: 1, resulting_submission_version: 1, resulting_manifest_version: 1 });
    });

    it('a Z timestamp and a negative offset are device times with their offset kept', async () => {
      const a = await create(body({ capturedAt: '2026-12-20T11:11:05Z' }));
      expect(await pendingOf(runtime, keyOf(a.clientId))).toMatchObject({ captured_at_utc_offset_minutes: 0 });
      const c = await create(body({ capturedAt: '2026-12-20T05:00:00.250-08:00' }));
      expect(await pendingOf(runtime, keyOf(c.clientId))).toMatchObject({ captured_at_utc_offset_minutes: -480 });
    });

    it('details and notes are optional (absent or null)', async () => {
      const { details: _details, notes: _notes, ...rest } = body();
      const { clientId } = await create(rest as Body);
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ details: null, notes: null });
    });

    it('a second initial create of the same clientId never overwrites: 409 submission_generation_stale with the generation (rule 8)', async () => {
      const { clientId, b } = await create();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), { ...b, notes: 'second' }).set('X-Correlation-Id', 'create-0002-corr');
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ code: 'submission_generation_stale', correlationId: 'create-0002-corr', details: { clientId, currentGeneration: 1 } });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('a second create with another pair is the same 409 (the stored pair is never shown), not a 422', async () => {
      const { clientId, b } = await create();
      const res = await send(clientId, randomUUID(), { ...b, estateId: OTHER_ESTATE_ID });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('submission_generation_stale');
      expect(JSON.stringify(res.body)).not.toContain(PAIR.estateId);
      expect(t.evaluator.requests.at(-1)).toMatchObject({ estateId: PAIR.estateId, divisionId: PAIR.divisionId }); // the stored pair was evaluated
    });

    it('a quarantined record is never overwritten by a PUT without generation either: 409 submission_generation_stale (test 49)', async () => {
      const { clientId, b } = await create();
      await runtime.query(`UPDATE pending_submissions SET state = 'quarantined', quarantined_at = now() WHERE client_id = $1`, [clientId]);
      await runtime.query(`UPDATE capture_generation_fence SET last_state = 'quarantined' WHERE client_id = $1`, [clientId]);
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), { ...b, notes: 'overwrite?' });
      expect(res.status).toBe(409);
      expect(res.body.details).toEqual({ clientId, currentGeneration: 1 });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('a finalized clientId is never recreated: 409 submission_already_finalized', async () => {
      const owner = { ...newOwner(), userId: USER };
      await seedFinalized(runtime, owner);
      const res = await send(owner.clientId, randomUUID(), body());
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'submission_already_finalized', details: { clientId: owner.clientId } });
    });

    it('an expired record (lazy, before any sweep): PUT without generation is 409 submission_generation_stale with restartAllowed, never a restart (test 49 part)', async () => {
      const { clientId, b } = await create();
      await expirePending(runtime, keyOf(clientId));
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), b);
      expect(res.status).toBe(409);
      expect(res.body.details).toEqual({ clientId, currentGeneration: 1, state: 'expired', restartAllowed: true });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('photo count out of range (0 or 2 with the P0 limits of 1 and 1): 422 photo_count_out_of_range, nothing stored', async () => {
      for (const images of [[], [photo(), photo()]]) {
        const clientId = randomUUID();
        const res = await send(clientId, randomUUID(), body({}, images));
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('photo_count_out_of_range');
        expect(await fenceRowOf(runtime, keyOf(clientId))).toBeUndefined();
      }
    });

    it('the count rule never outranks the record rules: an existing record answers 409 first', async () => {
      const { clientId, b } = await create();
      const res = await send(clientId, randomUUID(), { ...b, images: [] });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('submission_generation_stale');
    });
  });

  // ---- replace ---------------------------------------------------------------------------------------------

  describe('replace', () => {
    it('200: submissionVersion + 1, manifest unchanged, expiry extended, fence versions follow (test 12)', async () => {
      const { clientId, b } = await create();
      await runtime.query(`UPDATE pending_submissions SET expires_at = now() + interval '1 day' WHERE client_id = $1`, [clientId]);
      const key = randomUUID();
      const res = await send(clientId, key, replaceBody(b, { notes: 'second' }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ clientId, state: 'evidence_pending', generation: 1, submissionVersion: 2, manifestVersion: 1, restartAllowed: false, observationId: null, revisionId: null });
      expect(res.body.images).toEqual([{ clientImageId: b.images[0].clientImageId, status: 'declared', imageId: null }]);
      expect(Date.parse(res.body.expiresAt) - Date.now()).toBeGreaterThan(6 * 24 * 3600 * 1000);
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ submission_version: 2, manifest_version: 1, notes: 'second' });
      expect(await fenceRowOf(runtime, keyOf(clientId))).toMatchObject({ last_submission_version: 2, last_manifest_version: 1 });
      expect(await entryOf(key)).toMatchObject({ operation: 'replace', state: 'completed', stored_status: 200, resulting_submission_version: 2 });
    });

    it('a changed photo: manifestVersion + 1, the old evidence claim becomes a deletion claim, the new photo is declared', async () => {
      const { clientId, b } = await create();
      const oldKey = await attachEvidence(runtime, keyOf(clientId), b.images[0].clientImageId);
      const next = photo('replacement');
      const res = await send(clientId, randomUUID(), replaceBody(b, { images: [next] }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ submissionVersion: 2, manifestVersion: 2 });
      expect(res.body.images).toEqual([{ clientImageId: next.clientImageId, status: 'declared', imageId: null }]);
      expect((await claimsOf(runtime, keyOf(clientId))).find((c) => c.object_key === oldKey)).toMatchObject({ kind: 'deletion' });
      expect((await imagesOf(runtime, keyOf(clientId))).map((i) => [i.client_image_id, i.status, i.manifest_version])).toEqual([[next.clientImageId, 'declared', 2]]);
    });

    it('the same photo keeps its validated status and evidence', async () => {
      const { clientId, b } = await create();
      await attachEvidence(runtime, keyOf(clientId), b.images[0].clientImageId);
      const res = await send(clientId, randomUUID(), replaceBody(b, { notes: 'x' }));
      expect(res.status).toBe(200);
      expect(res.body.images).toEqual([{ clientImageId: b.images[0].clientImageId, status: 'validated', imageId: null }]);
      expect(res.body.manifestVersion).toBe(1);
    });

    it('a stale expectedSubmissionVersion: 409 submission_version_conflict with only the current version; nothing changes', async () => {
      const { clientId, b } = await create();
      expect((await send(clientId, randomUUID(), replaceBody(b, {}, 1))).status).toBe(200);
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), replaceBody(b, { notes: 'late' }, 1)).set('X-Correlation-Id', 'conflict-0003-corr');
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ code: 'submission_version_conflict', correlationId: 'conflict-0003-corr', details: { currentSubmissionVersion: 2 } });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('a stale generation: 409 submission_generation_stale with clientId and currentGeneration; nothing changes', async () => {
      const { clientId, b } = await create();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), replaceBody(b, {}, 1, 7));
      expect(res.status).toBe(409);
      expect(res.body.details).toEqual({ clientId, currentGeneration: 1 });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('expired by the database clock before any sweep: 410 submission_expired with restartAllowed; expired outranks a stale generation (test 49)', async () => {
      const { clientId, b } = await create();
      await expirePending(runtime, keyOf(clientId));
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), replaceBody(b, {}, 1, 7));
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('submission_expired');
      expect(res.body.details).toEqual({ restartAllowed: true });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('already finalized: 409 submission_already_finalized', async () => {
      const owner = { ...newOwner(), userId: USER };
      await seedFinalized(runtime, owner);
      const res = await send(owner.clientId, randomUUID(), replaceBody(body()));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('submission_already_finalized');
    });

    it('another pair: 422 capture_context_immutable, the stored pair is what was authorized, nothing changes', async () => {
      const { clientId, b } = await create();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await send(clientId, randomUUID(), replaceBody({ ...b, divisionId: OTHER_ESTATE_ID }));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('capture_context_immutable');
      expect(res.body.details).toBeUndefined();
      expect(t.evaluator.requests.at(-1)).toMatchObject({ estateId: PAIR.estateId, divisionId: PAIR.divisionId });
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('precedence: a stale version outranks a changed pair (rule 10 before rule 12)', async () => {
      const { clientId, b } = await create();
      const res = await send(clientId, randomUUID(), replaceBody({ ...b, divisionId: OTHER_ESTATE_ID }, {}, 5));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('submission_version_conflict');
    });

    it('photo count out of range on a replace: 422 after the state rules held; a stale version still answers 409 first', async () => {
      const { clientId, b } = await create();
      const refused = await send(clientId, randomUUID(), replaceBody({ ...b, images: [photo(), photo()] }));
      expect(refused.status).toBe(422);
      expect(refused.body.code).toBe('photo_count_out_of_range');
      const stale = await send(clientId, randomUUID(), replaceBody({ ...b, images: [] }, {}, 9));
      expect(stale.status).toBe(409);
    });
  });

  // ---- quarantine ------------------------------------------------------------------------------------------

  describe('quarantine refusal and recovery', () => {
    const quarantine = async (clientId: string, sha256: string) => {
      await runtime.query(`UPDATE pending_submissions SET state = 'quarantined', quarantined_at = now() WHERE client_id = $1`, [clientId]);
      await runtime.query(`UPDATE capture_generation_fence SET last_state = 'quarantined' WHERE client_id = $1`, [clientId]);
      await holdHash(clientId, sha256);
    };
    /** The 90-day record of a quarantined photo (B1.4: append-only, runtime role may INSERT). */
    const holdHash = (clientId: string, sha256: string) =>
      runtime.query(
        `INSERT INTO quarantine_records (user_id, client_id, sha256, generation, quarantined_at, files_delete_after, record_delete_after)
         VALUES ($1, $2, $3, 1, now(), now() + interval '30 days', now() + interval '90 days')`,
        [USER, clientId, sha256],
      );

    it('metadata only, the held photo stays: 200, the state stays quarantined, expiry is not extended', async () => {
      const { clientId, b } = await create();
      await quarantine(clientId, b.images[0].sha256);
      const expiryBefore = (await pendingOf(runtime, keyOf(clientId))).expires_at;
      const res = await send(clientId, randomUUID(), replaceBody(b, { notes: 'still held' }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ state: 'quarantined', submissionVersion: 2, manifestVersion: 1 });
      expect((await pendingOf(runtime, keyOf(clientId))).expires_at).toEqual(expiryBefore);
    });

    it('a changed manifest that declares the held SHA-256 again: 422 submission_quarantined, nothing changes', async () => {
      const { clientId, b } = await create();
      await quarantine(clientId, b.images[0].sha256);
      const before = await snapshotOf(runtime, keyOf(clientId));
      const again = { ...b.images[0], clientImageId: randomUUID() }; // another id, the same bytes
      const res = await send(clientId, randomUUID(), replaceBody(b, { images: [again] }));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('submission_quarantined');
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('a replacement photo recovers it: 200, evidence_pending, manifestVersion + 1, the quarantine record is kept', async () => {
      const { clientId, b } = await create();
      await quarantine(clientId, b.images[0].sha256);
      const fresh = photo('recovered');
      const res = await send(clientId, randomUUID(), replaceBody(b, { images: [fresh] }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ state: 'evidence_pending', submissionVersion: 2, manifestVersion: 2 });
      expect((await runtime.query('SELECT count(*)::int AS n FROM quarantine_records WHERE client_id = $1', [clientId])).rows[0].n).toBe(1);
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ state: 'evidence_pending' });
    });

    it('the refusal list also applies to a pending submission, and a record past its retention no longer refuses', async () => {
      const { clientId, b } = await create();
      const listed = photo('listed');
      await holdHash(clientId, listed.sha256);
      const refused = await send(clientId, randomUUID(), replaceBody(b, { images: [listed] }));
      expect(refused.status).toBe(422);
      expect(refused.body.code).toBe('submission_quarantined');
      const lapsed = photo('lapsed');
      // a record whose retention has ended
      await runtime.query(
        `INSERT INTO quarantine_records (user_id, client_id, sha256, generation, quarantined_at, files_delete_after, record_delete_after)
         VALUES ($1, $2, $3, 1, now() - interval '200 days', now() - interval '170 days', now() - interval '110 days')`,
        [USER, clientId, lapsed.sha256],
      );
      const accepted = await send(clientId, randomUUID(), replaceBody(b, { images: [lapsed] }));
      expect(accepted.status).toBe(200);
    });

    it('the quarantine rules never outrank the version rules (rule 10 before rule 11)', async () => {
      const { clientId, b } = await create();
      await quarantine(clientId, b.images[0].sha256);
      const again = { ...b.images[0], clientImageId: randomUUID() };
      const res = await send(clientId, randomUUID(), replaceBody(b, { images: [again] }, 9));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('submission_version_conflict');
    });
  });

  // ---- replay and the stored-answer rule -------------------------------------------------------------------

  describe('replay (tests 1, 19, 20, 28, 34)', () => {
    it('the same key and body returns the stored 201, the same body, nothing runs again; the replay carries its own correlation id', async () => {
      const { clientId, key, b, res: first } = await create();
      const pendingBefore = await pendingOf(runtime, keyOf(clientId));
      const replay = await send(clientId, key, b).set('X-Correlation-Id', 'replay-0004-corr');
      expect(replay.status).toBe(201);
      expect(replay.body).toEqual(first.body);
      expect(replay.headers['x-correlation-id']).toBe('replay-0004-corr');
      expect(await pendingOf(runtime, keyOf(clientId))).toEqual(pendingBefore);
    });

    it('a replayed replace returns the stored 200 while it is current', async () => {
      const { clientId, b } = await create();
      const key = randomUUID();
      const first = await send(clientId, key, replaceBody(b, { notes: 'v2' }));
      const replay = await send(clientId, key, replaceBody(b, { notes: 'v2' }));
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);
      expect((await pendingOf(runtime, keyOf(clientId))).submission_version).toBe(2);
    });

    it('a replay is authorized again, and after the permission is revoked it is 403 with no stored data (tests 20, 28)', async () => {
      const { clientId, key, b } = await create();
      const calls = t.evaluator.callCount;
      expect((await send(clientId, key, b)).status).toBe(201);
      expect(t.evaluator.callCount).toBe(calls + 1);
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const denied = await send(clientId, key, b);
      expect(denied.status).toBe(403);
      expect(Object.keys(denied.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(JSON.stringify(denied.body)).not.toMatch(/generation|clientId|estateId|images/);
    });

    it('the same key and a different body: 422 idempotency_key_reused; the stored answer is not returned', async () => {
      const { clientId, key, b } = await create();
      const res = await send(clientId, key, { ...b, notes: 'different' });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('idempotency_key_reused');
    });

    it('a create key replayed after a replacement: 409 submission_version_conflict, never the old receipt (test 34)', async () => {
      const { clientId, key, b } = await create();
      expect((await send(clientId, randomUUID(), replaceBody(b, { notes: 'later' }))).status).toBe(200);
      const res = await send(clientId, key, b);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'submission_version_conflict', details: { currentSubmissionVersion: 2 } });
      expect(JSON.stringify(res.body)).not.toContain('declared');
    });

    it('a create key replayed after a manifest change: 409 manifest_changed (rule 9 before rule 10)', async () => {
      const { clientId, key, b } = await create();
      expect((await send(clientId, randomUUID(), replaceBody(b, { images: [photo('new')] }))).status).toBe(200);
      const res = await send(clientId, key, b);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('manifest_changed');
    });

    it('a replace key replayed after a later replacement: 409 submission_version_conflict', async () => {
      const { clientId, b } = await create();
      const key = randomUUID();
      const first = replaceBody(b, { notes: 'two' });
      expect((await send(clientId, key, first)).status).toBe(200);
      expect((await send(clientId, randomUUID(), replaceBody(b, { notes: 'three' }, 2))).status).toBe(200);
      const res = await send(clientId, key, first);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'submission_version_conflict', details: { currentSubmissionVersion: 3 } });
    });

    it('a create key replayed after expiry (lazy, before any sweep): 410 submission_expired, never the old upload targets (test 19)', async () => {
      const { clientId, key, b } = await create();
      await expirePending(runtime, keyOf(clientId));
      const res = await send(clientId, key, b);
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('submission_expired');
      expect(res.body.details).toEqual({ restartAllowed: true });
      expect(JSON.stringify(res.body)).not.toContain('declared');
    });

    it('a create key replayed after a restart: 409 submission_generation_stale with the new generation (test 34)', async () => {
      const { clientId, key, b } = await create();
      await expirePending(runtime, keyOf(clientId));
      const h = harness(runtime);
      const restarted = await h.runner.run((ctx) =>
        h.store.restart(ctx, {
          key: keyOf(clientId),
          expectedExpiredGeneration: 1,
          pair: PAIR,
          metadata: { capturedAt: '2026-12-20T16:41:05+05:30', capturedAtUtcOffsetMinutes: 330, latitude: 6.9, longitude: 79.8, locationAccuracyMeters: 5, locationSource: 'device', catalogVersion: 'c', suspectedDiseaseId: 'd', severity: 's', symptomIds: [], details: null, notes: null },
          images: [photo('after-restart')],
        }),
      );
      expect(restarted.outcome).toBe('restarted');
      const res = await send(clientId, key, b);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'submission_generation_stale', details: { clientId, currentGeneration: 2 } });
    });

    it('a replay never changes anything, whatever it answers', async () => {
      const { clientId, key, b } = await create();
      await send(clientId, randomUUID(), replaceBody(b, { notes: 'later' }));
      const before = await snapshotOf(runtime, keyOf(clientId));
      await send(clientId, key, b);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });
  });

  // ---- idempotency and concurrency -------------------------------------------------------------------------

  describe('idempotency and concurrency (tests 26, 42)', () => {
    it('the same key while the first call runs: 409 request_in_progress; the first then completes with 201', async () => {
      const clientId = randomUUID();
      const key = randomUUID();
      const b = body();
      const gate = spy.gateAfter(/INSERT INTO capture_generation_fence/i);
      const first = send(clientId, key, b).then((r) => r);
      await gate.reached;
      const second = await send(clientId, key, b).set('X-Correlation-Id', 'in-progress-0005');
      expect(second.status).toBe(409);
      expect(second.body).toEqual({ code: 'request_in_progress', correlationId: 'in-progress-0005' });
      gate.release();
      expect((await first).status).toBe(201);
      expect((await send(clientId, key, b)).status).toBe(201); // and now a replay
    });

    it('two concurrent initial creates of one clientId: one 201, the loser 409 submission_generation_stale with ONLY clientId (ruling 1, test 26)', async () => {
      const clientId = randomUUID();
      const gate = spy.gateAfter(/INSERT INTO capture_generation_fence/i);
      const winner = send(clientId, randomUUID(), body({ notes: 'winner' })).then((r) => r);
      await gate.reached; // the winner holds the fence row, uncommitted: the loser still finds no stored pair
      const loser = send(clientId, randomUUID(), body({ notes: 'loser' })).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      gate.release();
      const [w, l] = [await winner, await loser];
      expect(w.status).toBe(201);
      expect(l.status).toBe(409);
      expect(l.body).toEqual({ code: 'submission_generation_stale', correlationId: expect.any(String), details: { clientId } });
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ notes: 'winner', generation: 1, submission_version: 1 });
      expect((await runtime.query('SELECT count(*)::int AS n FROM pending_submissions WHERE client_id = $1', [clientId])).rows[0].n).toBe(1);
    });

    it('two concurrent initial creates with the SAME key: one 201 and the other the stored 201 or 409 request_in_progress (test 42)', async () => {
      const clientId = randomUUID();
      const key = randomUUID();
      const b = body();
      const results = await Promise.all([send(clientId, key, b), send(clientId, key, b)]);
      const statuses = results.map((r) => r.status).sort((x, y) => x - y);
      expect(statuses[0]).toBe(201);
      expect([201, 409]).toContain(statuses[1]);
      const loser = results.find((r) => r.status === 409);
      if (loser) expect(loser.body.code).toBe('request_in_progress');
      expect((await runtime.query('SELECT count(*)::int AS n FROM pending_submissions WHERE client_id = $1', [clientId])).rows[0].n).toBe(1);
    });

    it('five concurrent creates with five keys: exactly one record, one 201, the rest 409', async () => {
      const clientId = randomUUID();
      const results = await Promise.all(Array.from({ length: 5 }, () => send(clientId, randomUUID(), body()).then((r) => r.status)));
      expect(results.filter((s) => s === 201)).toHaveLength(1);
      expect(results.filter((s) => s === 409)).toHaveLength(4);
      expect((await runtime.query('SELECT count(*)::int AS n FROM pending_submissions WHERE client_id = $1', [clientId])).rows[0].n).toBe(1);
    });

    it('two concurrent replaces with the same expected version: one 200, one 409 submission_version_conflict', async () => {
      const { clientId, b } = await create();
      const results = await Promise.all([
        send(clientId, randomUUID(), replaceBody(b, { notes: 'a' })),
        send(clientId, randomUUID(), replaceBody(b, { notes: 'b' })),
      ]);
      expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)?.body.code).toBe('submission_version_conflict');
      expect((await pendingOf(runtime, keyOf(clientId))).submission_version).toBe(2);
    });

    it('lock order on a replace: idempotency entry, fence, pending, images, then the writes (test 42)', async () => {
      const { clientId, b } = await create();
      spy.statements.length = 0;
      expect((await send(clientId, randomUUID(), replaceBody(b, { images: [photo('next')] }))).status).toBe(200);
      const sql = spy.statements.map((s) => s.sql);
      const at = (re: RegExp) => sql.findIndex((s) => re.test(s));
      const order = [
        at(/FROM idempotency_entries[\s\S]*FOR UPDATE/i),
        at(/FROM capture_generation_fence[\s\S]*FOR UPDATE/i),
        at(/FROM pending_submissions[\s\S]*FOR UPDATE/i),
        at(/FROM pending_images[\s\S]*FOR UPDATE/i),
        at(/UPDATE pending_submissions/i),
        at(/UPDATE idempotency_entries/i),
        sql.findIndex((s) => /^COMMIT/i.test(s)),
      ];
      expect(order.every((i) => i >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((x, y) => x - y));
    });
  });

  // ---- requests that never reach the data -----------------------------------------------------------------

  describe('pipeline order and refusals before any state change', () => {
    it('authorization denied: 403 before any state change, no fence, no pending row, no idempotency entry', async () => {
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const clientId = randomUUID();
      const key = randomUUID();
      const res = await send(clientId, key, body());
      expect(res.status).toBe(403);
      expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(await fenceRowOf(runtime, keyOf(clientId))).toBeUndefined();
      expect(await entryOf(key)).toBeUndefined();
    });

    it('unknown clientId on a replace: 404 not_found, the evaluator is never called (ID-03)', async () => {
      const before = t.evaluator.callCount;
      const res = await send(randomUUID(), randomUUID(), replaceBody(body())).set('X-Correlation-Id', 'unknown-0006');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'not_found', correlationId: 'unknown-0006' });
      expect(t.evaluator.callCount).toBe(before);
    });

    it("another user's clientId on a replace: the same 404, byte for byte, and the evaluator is never called", async () => {
      const { clientId, b } = await create();
      t.evaluator.grant('synthetic-user-2', SUBMIT, PAIR);
      const before = t.evaluator.callCount;
      const other = await send(clientId, randomUUID(), replaceBody(b), { bearer: t.bearer({ sub: 'synthetic-user-2' }) }).set('X-Correlation-Id', 'unknown-0007');
      const unknown = await send(randomUUID(), randomUUID(), replaceBody(b), { bearer: t.bearer({ sub: 'synthetic-user-2' }) }).set('X-Correlation-Id', 'unknown-0007');
      expect(other.status).toBe(404);
      expect(other.text).toBe(unknown.text);
      expect(t.evaluator.callCount).toBe(before);
      expect((await pendingOf(runtime, keyOf(clientId))).submission_version).toBe(1);
    });

    it('bad headers: no key, a key that is not a lowercase UUID v4, a clientId that is not a UUID v4: 400 request_malformed', async () => {
      const b = body();
      const noKey = await send(randomUUID(), undefined, b);
      expect(noKey.status).toBe(400);
      expect(noKey.body.code).toBe('request_malformed');
      const badId = await send('not-a-uuid', randomUUID(), b);
      expect(badId.status).toBe(400);
      const before = t.evaluator.callCount;
      const badKey = await send(randomUUID(), 'idempotency-key-0123456789', b);
      expect(badKey.status).toBe(400);
      expect(badKey.body.code).toBe('request_malformed');
      expect(t.evaluator.callCount).toBe(before + 1); // the key format is judged at step 7, after authorization
    });

    it('repeated Idempotency-Key header: 400 request_malformed', async () => {
      const res = await request(t.app.getHttpServer())
        .put(`/api/v1/pending-submissions/${randomUUID()}`)
        .set('Authorization', t.bearer())
        .set('Content-Type', 'application/json')
        .set('Idempotency-Key', `${randomUUID()}, ${randomUUID()}`)
        .send(JSON.stringify(body()));
      expect(res.status).toBe(400);
    });

    it('no token / a bad token: 401 before anything else, the evaluator never called', async () => {
      const before = t.evaluator.callCount;
      const none = await request(t.app.getHttpServer()).put(`/api/v1/pending-submissions/${randomUUID()}`).set({ 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' }).send(JSON.stringify(body()));
      expect(none.status).toBe(401);
      expect(none.body.code).toBe('auth.token_missing');
      expect(t.evaluator.callCount).toBe(before);
    });

    describe('request shape (rule 3)', () => {
      const clean = async () => {
        const clientId = randomUUID();
        return { clientId };
      };

      it('wrong content type: 415 unsupported_media_type, for a new and for an existing clientId', async () => {
        const { clientId } = await clean();
        const fresh = await request(t.app.getHttpServer()).put(`/api/v1/pending-submissions/${clientId}`).set({ Authorization: t.bearer(), 'Idempotency-Key': randomUUID(), 'Content-Type': 'text/plain' }).send('hello');
        expect(fresh.status).toBe(415);
        expect(fresh.body.code).toBe('unsupported_media_type');
        const existing = await create();
        const res = await request(t.app.getHttpServer()).put(`/api/v1/pending-submissions/${existing.clientId}`).set({ Authorization: t.bearer(), 'Idempotency-Key': randomUUID(), 'Content-Type': 'text/plain' }).send('hello');
        expect(res.status).toBe(415);
        expect(res.body.code).toBe('unsupported_media_type');
      });

      it('too large (over the 256 kb body limit): 413 payload_too_large', async () => {
        const res = await send(randomUUID(), randomUUID(), body({ notes: 'x'.repeat(300_000) }));
        expect(res.status).toBe(413);
        expect(res.body.code).toBe('payload_too_large');
        expect(res.headers['x-correlation-id']).toBeTruthy();
      });

      it('malformed JSON: 400 request_malformed', async () => {
        const res = await request(t.app.getHttpServer()).put(`/api/v1/pending-submissions/${randomUUID()}`).set({ Authorization: t.bearer(), 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' }).send('{"estateId":');
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('request_malformed');
      });

      it.each([
        ['an unknown field', (b: Body) => ({ ...b, surprise: 1 }), 400, 'request_malformed'],
        ['only generation, no expectedSubmissionVersion', (b: Body) => ({ ...b, generation: 1 }), 400, 'request_malformed'],
        ['a clientImageId that is not a UUID v4', (b: Body) => ({ ...b, images: [{ ...b.images[0], clientImageId: 'abc' }] }), 400, 'request_malformed'],
        ['an unknown field inside location', (b: Body) => ({ ...b, location: { ...b.location, altitude: 1 } }), 400, 'request_malformed'],
        ['a missing severity', ({ severity: _s, ...rest }: Body) => rest, 422, 'validation_failed'],
        ['a missing images list', ({ images: _i, ...rest }: Body) => rest, 422, 'validation_failed'],
        ['capturedAt without an offset', (b: Body) => ({ ...b, capturedAt: '2026-12-20T16:41:05' }), 422, 'validation_failed'],
        ['capturedAt that is not a calendar date', (b: Body) => ({ ...b, capturedAt: '2026-02-31T10:00:00Z' }), 422, 'validation_failed'],
        ['a latitude out of range', (b: Body) => ({ ...b, location: { ...b.location, lat: 91 } }), 422, 'validation_failed'],
        ['a negative accuracy', (b: Body) => ({ ...b, location: { ...b.location, accuracyMeters: -1 } }), 422, 'validation_failed'],
        ['a location source other than device', (b: Body) => ({ ...b, location: { ...b.location, source: 'manual' } }), 422, 'validation_failed'],
        ['notes over 500 characters', (b: Body) => ({ ...b, notes: 'n'.repeat(501) }), 422, 'validation_failed'],
        ['a NUL character in a text field', (b: Body) => ({ ...b, severity: 'a\u0000b' }), 422, 'validation_failed'],
        ['details that are not an object', (b: Body) => ({ ...b, details: ['x'] }), 422, 'validation_failed'],
        ['symptomIds that are not strings', (b: Body) => ({ ...b, symptomIds: [1] }), 422, 'validation_failed'],
        ['an upper-case sha256', (b: Body) => ({ ...b, images: [{ ...b.images[0], sha256: b.images[0].sha256.toUpperCase() }] }), 422, 'validation_failed'],
        ['a sizeBytes of zero', (b: Body) => ({ ...b, images: [{ ...b.images[0], sizeBytes: 0 }] }), 422, 'validation_failed'],
        ['an empty contentType', (b: Body) => ({ ...b, images: [{ ...b.images[0], contentType: '' }] }), 422, 'validation_failed'],
        ['duplicate clientImageId values', (b: Body) => ({ ...b, images: [b.images[0], b.images[0]] }), 422, 'validation_failed'],
        ['a replace with generation 0', (b: Body) => ({ ...b, generation: 0, expectedSubmissionVersion: 1 }), 422, 'validation_failed'],
      ])('%s: %i %s, nothing stored, no idempotency entry', async (_label, mutate, status, code) => {
        const clientId = randomUUID();
        const key = randomUUID();
        const res = await send(clientId, key, mutate(body()));
        // a replace-shaped body for an unknown clientId is 404 (ID-03); the shape rules apply to a record that exists
        const replaceShaped = /generation/.test(_label); // generation or expectedSubmissionVersion present
        const expected = replaceShaped ? { status: 404, code: 'not_found' } : { status, code };
        expect({ status: res.status, code: res.body.code }).toEqual(expected);
        expect(await fenceRowOf(runtime, keyOf(clientId))).toBeUndefined();
        expect(await entryOf(key)).toBeUndefined();
      });

      it('only one of generation and expectedSubmissionVersion on an existing record: 400 request_malformed (neither a create nor a replace)', async () => {
        const { clientId, b } = await create();
        const res = await send(clientId, randomUUID(), { ...b, generation: 1 });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('request_malformed');
      });

      it('a bad body on an EXISTING record is a shape error before idempotency: 422, no entry reserved', async () => {
        const { clientId, b } = await create();
        const key = randomUUID();
        const res = await send(clientId, key, replaceBody({ ...b, notes: 'n'.repeat(501) }));
        expect(res.status).toBe(422);
        expect(await entryOf(key)).toBeUndefined();
      });
    });

    it('a details object the database size guard refuses although its JSON text is under 64 KiB: 422, not a 500, and nothing stored', async () => {
      let seed = 12345;
      const numbers = Array.from({ length: 6000 }, () => (seed = (seed * 1103515245 + 12345) % 2147483648) + 100000);
      const details = { n: numbers };
      expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThan(65_536);
      const clientId = randomUUID();
      const key = randomUUID();
      const res = await send(clientId, key, body({ details }));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('validation_failed');
      expect(await fenceRowOf(runtime, keyOf(clientId))).toBeUndefined();
    });

    it('a bad pair on a create is 400 request_malformed before the evaluator is asked (rule 2, minimal validity)', async () => {
      const before = t.evaluator.callCount;
      const res = await send(randomUUID(), randomUUID(), body({ estateId: 'EST-000001' }));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('request_malformed');
      expect(t.evaluator.callCount).toBe(before);
    });
  });

  // ---- authorization freshness at the commit ---------------------------------------------------------------

  describe('authorization freshness (age checked after the locks, before the commit)', () => {
    const AGE_MS = 400;
    const aged = async () => {
      await t.close();
      await start({ authorization: { ...PROVISIONAL_DEFAULTS, maxAuthorizationAgeMs: AGE_MS } });
    };
    const holdFence = async (clientId: string): Promise<{ release: () => Promise<void> }> => {
      const client: PoolClient = await runtime.connect();
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [clientId]);
      return { release: async () => { await client.query('COMMIT'); client.release(); } };
    };
    const allow = (request: { subject: string; permission: string; estateId: string; divisionId: string; correlationId: string }) => ({
      subject: request.subject,
      scopes: [{ estateId: request.estateId, divisionId: request.divisionId }],
      permission: request.permission,
      decision: 'ALLOW',
      authorizationVersion: 1,
      evaluatedAt: new Date().toISOString(),
      correlationId: request.correlationId,
      sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      validUntil: new Date(Date.now() + 600_000).toISOString(),
    });

    it('an answer that is too old at the commit: abort, evaluate again outside the lock, retry ONCE, then 200; the change is applied once', async () => {
      await aged();
      const { clientId, b } = await create();
      const events: string[] = [];
      spy.onStatement = async (_pid, sql) => { if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) events.push(sql.split(/\s/)[0].toUpperCase()); };
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => { events.push('EVALUATE'); return allow(r); } };
      const calls = t.evaluator.callCount;
      const lock = await holdFence(clientId);
      const pending = send(clientId, randomUUID(), replaceBody(b, { notes: 'slow' })).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200); // lock wait: the authorization answer is now older than the maximum age
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(t.evaluator.callCount - calls).toBe(2); // the first evaluation and exactly one more
      expect(res.body.submissionVersion).toBe(2);
      expect((await pendingOf(runtime, keyOf(clientId))).submission_version).toBe(2); // applied once
      // no evaluation while a transaction was open
      let open = false;
      for (const e of events) {
        if (e === 'BEGIN') open = true;
        else if (e === 'COMMIT' || e === 'ROLLBACK') open = false;
        else if (e === 'EVALUATE') expect(open).toBe(false);
      }
      expect(events.filter((e) => e === 'ROLLBACK').length).toBeGreaterThanOrEqual(1);
    });

    it('too old twice: 503 auth.unavailable with Retry-After 5, nothing changed, the entry stays reserved; no third evaluator call', async () => {
      await aged();
      const { clientId, b } = await create();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const key = randomUUID();
      let second: { release: () => Promise<void> } | undefined;
      let evaluations = 0;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: async (r) => {
          evaluations += 1;
          if (evaluations === 2) {
            second = await holdFence(clientId); // the retry will wait on this lock too
            setTimeout(() => void second?.release(), AGE_MS + 250);
          }
          return allow(r);
        },
      };
      const first = await holdFence(clientId);
      const pending = send(clientId, key, replaceBody(b, { notes: 'slow' })).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await first.release();
      const res = await pending;
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('auth.unavailable');
      expect(res.headers['retry-after']).toBe('5');
      expect(evaluations).toBe(2);
      await sleep(AGE_MS + 400); // let the helper connection finish
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await entryOf(key)).toMatchObject({ state: 'reserved' });
    });

    it('a re-evaluation that denies: 403, and nothing changed', async () => {
      await aged();
      const { clientId, b } = await create();
      const before = await snapshotOf(runtime, keyOf(clientId));
      let evaluations = 0;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: (r) => {
          evaluations += 1;
          if (evaluations === 1) return allow(r);
          return { ...allow(r), decision: 'DENY', scopes: [], denyReason: 'role' };
        },
      };
      const lock = await holdFence(clientId);
      const pending = send(clientId, randomUUID(), replaceBody(b, { notes: 'slow' })).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(403);
      expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('a fresh answer commits without any second evaluation (the normal case)', async () => {
      const { clientId, b } = await create();
      const calls = t.evaluator.callCount;
      expect((await send(clientId, randomUUID(), replaceBody(b))).status).toBe(200);
      expect(t.evaluator.callCount - calls).toBe(1);
    });
  });

  it('the idempotency key of a stale replay is untouched by an authorization denial (a denied caller never sees the answer)', async () => {
    const { clientId, key, b } = await create();
    t.evaluator.revoke(USER, SUBMIT, PAIR);
    expect((await send(clientId, key, b)).status).toBe(403);
    expect(await entryOf(key)).toMatchObject({ state: 'completed', owner_epoch: 1 });
  });
});
