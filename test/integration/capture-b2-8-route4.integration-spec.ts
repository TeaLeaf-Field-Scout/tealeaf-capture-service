import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { PROVISIONAL_DEFAULTS } from '../../src/authorization/application/authorize-with-budget';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import {
  fromPgPool,
  type CaptureDb,
  type CaptureDbClient,
  type CaptureStoreConfig,
  type DbResult,
  type ManifestImage,
  type SubmissionKey,
} from '../../src/capture-api/persistence';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';
import { SyntheticObjectStorage } from '../support/capture-api/synthetic-object-storage';
import { TEST_DB, SYNTHETIC_RESOURCE, applyMigrations, openPool, requireEnv } from './support/capture-db';
import {
  CLAIMS_LOCK,
  FENCE_LOCK,
  IMAGES_LOCK,
  PAIR,
  PENDING_LOCK,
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
 * B2.8, route 4: POST /api/v1/pending-submissions/{clientId}/finalize through the B2 test module with the real
 * repositories (runtime role) on PostgreSQL. Evidence is attached either by the real route 3 (synthetic in-memory
 * storage) or, where the test is about finalize only, by the raw statements B2.7 writes. Synthetic data only.
 * The module is not the application. No outbox exists yet (B4): nothing here asserts an event.
 */
suite('Capture B2.8 route 4: finalize (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let t: CaptureTestApp;
  let spy: SpyDb;
  let storage: SyntheticObjectStorage;
  const USER = 'synthetic-user-1';
  const OTHER = 'synthetic-user-2';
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

  interface StartOptions {
    config?: NonNullable<Parameters<typeof createCaptureTestApp>[0]>['config'];
    store?: Partial<CaptureStoreConfig>;
    wrap?: (db: CaptureDb) => CaptureDb;
  }
  const start = async (options: StartOptions = {}) => {
    spy = new SpyDb(fromPgPool(runtime));
    storage = new SyntheticObjectStorage();
    t = await createCaptureTestApp({
      persistence: { db: options.wrap ? options.wrap(spy) : spy, config: { resourceType: SYNTHETIC_RESOURCE, ...options.store } },
      storage,
      ...(options.config ? { config: options.config } : {}),
    });
    t.evaluator.grant(USER, SUBMIT, PAIR);
    t.evaluator.grant(OTHER, SUBMIT, PAIR);
  };
  beforeEach(async () => start());
  afterEach(async () => t.close());

  // ---- helpers ---------------------------------------------------------------------------------------------

  const server = () => t.app.getHttpServer();
  const keyOf = (clientId: string, userId = USER): SubmissionKey => ({ userId, resourceType: SYNTHETIC_RESOURCE, clientId });
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  /** A synthetic "JPEG": the JPEG start marker, then deterministic filler. Never a real photo. */
  const jpeg = (size = 1024): Buffer => {
    const out = Buffer.alloc(size, 7);
    out[0] = 0xff; out[1] = 0xd8; out[2] = 0xff; out[3] = 0xe0;
    out.write(randomUUID(), 8);
    return out;
  };
  const notJpeg = (): Buffer => { const b = jpeg(); b[0] = 0; b[1] = 0; b[2] = 0; return b; };
  const declare = (bytes: Buffer): ManifestImage => ({ clientImageId: randomUUID(), contentType: 'image/jpeg', sizeBytes: bytes.length, sha256: sha(bytes) });

  const body = (images: ManifestImage[] = [photo()], over: Record<string, unknown> = {}) => ({
    estateId: PAIR.estateId,
    divisionId: PAIR.divisionId,
    capturedAt: '2026-12-20T16:41:05+05:30',
    location: { lat: 6.9271, lng: 79.8612, accuracyMeters: 8.5, source: 'device' },
    catalogVersion: 'synthetic-catalog',
    suspectedDiseaseId: 'synthetic-disease',
    symptomIds: ['synthetic-symptom-1', 'synthetic-symptom-2'],
    severity: 'synthetic-severity',
    details: { leafSurface: 'upper' },
    notes: 'synthetic note',
    images,
    ...over,
  });
  const put = (clientId: string, key: string, payload: unknown, userId = USER) =>
    request(server())
      .put(`/api/v1/pending-submissions/${clientId}`)
      .set({ Authorization: t.bearer({ sub: userId }), 'Content-Type': 'application/json', 'Idempotency-Key': key })
      .send(JSON.stringify(payload));
  const upload = (clientId: string, clientImageId: string, bytes: Buffer) =>
    request(server())
      .put(`/api/v1/pending-submissions/${clientId}/images/${clientImageId}`)
      .set({
        Authorization: t.bearer(),
        'Content-Type': 'image/jpeg',
        'Idempotency-Key': randomUUID(),
        'X-Generation': '1',
        'X-Manifest-Version': '1',
      })
      .send(bytes);
  const FIN = { generation: 1, manifestVersion: 1, submissionVersion: 1 };
  interface FinOptions { bearer?: string; contentType?: string; omitKey?: boolean; raw?: string }
  const fin = (clientId: string, key: string = randomUUID(), payload: unknown = FIN, o: FinOptions = {}) => {
    const headers: Record<string, string> = {
      Authorization: o.bearer ?? t.bearer(),
      'Content-Type': o.contentType ?? 'application/json',
    };
    if (!o.omitKey) headers['Idempotency-Key'] = key;
    return request(server()).post(`/api/v1/pending-submissions/${clientId}/finalize`).set(headers).send(o.raw ?? JSON.stringify(payload));
  };

  /** A submission with one declared photo (create through route 1). */
  const declared = async (userId = USER, images: ManifestImage[] = [photo()], over: Record<string, unknown> = {}) => {
    const clientId = randomUUID();
    const res = await put(clientId, randomUUID(), body(images, over), userId);
    expect(res.status).toBe(201);
    return { clientId, image: images[0], images };
  };
  /** A submission whose photo is validated (evidence attached with the statements route 3 writes). */
  const ready = async (userId = USER) => {
    const made = await declared(userId);
    const objectKey = await attachEvidence(runtime, keyOf(made.clientId, userId), made.image.clientImageId);
    return { ...made, objectKey };
  };
  const obsRows = async (clientId: string, userId = USER) =>
    (await runtime.query('SELECT * FROM observations WHERE user_id = $1 AND client_id = $2', [userId, clientId])).rows;
  const entryOf = async (key: string) => (await runtime.query('SELECT * FROM idempotency_entries WHERE idempotency_key = $1', [key])).rows[0];
  const countsOf = async (clientId: string) => {
    const one = async (sql: string) => (await runtime.query(sql, [clientId])).rows[0].n as number;
    return {
      observations: await one('SELECT count(*)::int AS n FROM observations WHERE client_id = $1'),
      revisions: await one('SELECT count(*)::int AS n FROM observation_revisions r JOIN observations o ON o.id = r.observation_id WHERE o.client_id = $1'),
      images: await one('SELECT count(*)::int AS n FROM observation_images WHERE client_id = $1'),
    };
  };
  const NOTHING = { observations: 0, revisions: 0, images: 0 };
  const holdFence = async (clientId: string): Promise<{ release: () => Promise<void> }> => {
    const client: PoolClient = await runtime.connect();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [clientId]);
    return { release: async () => { await client.query('COMMIT'); client.release(); } };
  };
  const stripCorrelation = (b: Record<string, unknown>) => { const { correlationId: _c, ...rest } = b; return rest; };

  // ---- the success path --------------------------------------------------------------------------------------

  describe('a valid finalize', () => {
    it('201 with the exact FinalizeResponse; observation, revision 1, the image, the claim and the fence are written together (tests 5, 6 shape)', async () => {
      const { clientId, image, objectKey } = await ready();
      const key = randomUUID();
      const res = await fin(clientId, key).set('X-Correlation-Id', 'finalize-0001-corr');
      expect(res.status).toBe(201);
      expect(res.headers['x-correlation-id']).toBe('finalize-0001-corr');
      const [obs] = await obsRows(clientId);
      const [img] = (await runtime.query('SELECT * FROM observation_images WHERE client_id = $1', [clientId])).rows;
      const pad = (n: unknown) => String(n).padStart(6, '0');
      expect(res.body).toEqual({
        observationId: `OBS-${pad(obs.business_id)}`,
        revisionId: `OBSR-${pad(obs.business_id)}-1`,
        revisionNumber: 1,
        state: 'finalized',
        submittedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        images: [{ clientImageId: image.clientImageId, imageId: `IMG-${pad(img.business_id)}` }],
      });
      expect(Date.parse(res.body.submittedAt)).toBe(obs.submitted_at.getTime());
      expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['images', 'observationId', 'revisionId', 'revisionNumber', 'state', 'submittedAt']);
      // observation: copied from the pending row and the fence, born at revision 1
      expect(obs).toMatchObject({
        user_id: USER, resource_type: SYNTHETIC_RESOURCE, client_id: clientId, estate_id: PAIR.estateId, division_id: PAIR.divisionId,
        state: 'evidence_complete', revision_number: 1, captured_at_utc_offset_minutes: 330, latitude: 6.9271, longitude: 79.8612,
        location_source: 'device', catalog_version: 'synthetic-catalog', suspected_disease_id: 'synthetic-disease',
        severity: 'synthetic-severity', symptom_ids: ['synthetic-symptom-1', 'synthetic-symptom-2'], details: { leafSurface: 'upper' }, notes: 'synthetic note',
      });
      expect(Number(obs.location_accuracy_meters)).toBe(8.5);
      const [rev] = (await runtime.query('SELECT * FROM observation_revisions WHERE observation_id = $1', [obs.id])).rows;
      expect(rev).toMatchObject({ id: obs.current_revision_id, revision_number: 1 });
      expect(rev.snapshot).toMatchObject({ snapshotVersion: 1, estateId: PAIR.estateId, severity: 'synthetic-severity', imageCount: 1, notes: 'synthetic note' });
      expect(img).toMatchObject({ observation_id: obs.id, client_image_id: image.clientImageId, object_key: objectKey, generation: 1, content_type: image.contentType, sha256: image.sha256 });
      expect(Number(img.size_bytes)).toBe(image.sizeBytes);
      // the claim is finalized evidence, the fence is finalized with the observation, the pending row follows
      expect(await claimsOf(runtime, keyOf(clientId))).toEqual([expect.objectContaining({ object_key: objectKey, kind: 'evidence', finalized: true })]);
      expect(await fenceRowOf(runtime, keyOf(clientId))).toMatchObject({ last_state: 'finalized', observation_id: obs.id, generation: 1 });
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ state: 'finalized', submission_version: 1, manifest_version: 1, generation: 1 });
      expect((await imagesOf(runtime, keyOf(clientId))).map((i) => [i.status, i.object_key])).toEqual([['validated', objectKey]]);
      // the answer is stored in the same transaction, under the finalize operation
      expect(await entryOf(key)).toMatchObject({ operation: 'finalize', state: 'completed', stored_status: 201, resulting_generation: 1, resulting_submission_version: 1, resulting_manifest_version: 1 });
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('the whole flow through the real routes: create, upload (synthetic storage), finalize; finalize touches no storage', async () => {
      const bytes = jpeg();
      const image = declare(bytes);
      const clientId = randomUUID();
      expect((await put(clientId, randomUUID(), body([image]))).status).toBe(201);
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(200);
      const callsBefore = [...storage.calls];
      const res = await fin(clientId);
      expect(res.status).toBe(201);
      expect(storage.calls).toEqual(callsBefore); // no object-storage call in finalize
      const [img] = (await runtime.query('SELECT object_key FROM observation_images WHERE client_id = $1', [clientId])).rows;
      expect(storage.keys).toEqual([img.object_key]); // the evidence stays exactly where the upload put it
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => [c.kind, c.finalized])).toEqual([['evidence', true]]);
    });

    it('the pending row stays as the evidence reference; replace, upload and a create replay now answer 409 submission_already_finalized (test 35)', async () => {
      const { clientId, image, images } = await ready();
      expect((await fin(clientId)).status).toBe(201);
      const replace = await put(clientId, randomUUID(), { ...body(images), generation: 1, expectedSubmissionVersion: 1 });
      expect([replace.status, replace.body.code]).toEqual([409, 'submission_already_finalized']);
      const up = await upload(clientId, image.clientImageId, jpeg());
      expect([up.status, up.body.code]).toEqual([409, 'submission_already_finalized']);
    });

    it('a create key replayed after the finalize commit answers 409 submission_already_finalized, never the old upload targets (test 35)', async () => {
      const clientId = randomUUID();
      const createKey = randomUUID();
      const images = [photo()];
      expect((await put(clientId, createKey, body(images))).status).toBe(201);
      await attachEvidence(runtime, keyOf(clientId), images[0].clientImageId);
      expect((await fin(clientId)).status).toBe(201);
      const replay = await put(clientId, createKey, body(images));
      expect([replay.status, replay.body.code]).toEqual([409, 'submission_already_finalized']);
    });
  });

  // ---- replay ------------------------------------------------------------------------------------------------

  describe('replay and a finalized clientId', () => {
    it('the same key and request: 200 with the identical body, nothing new is written (test 7)', async () => {
      const { clientId } = await ready();
      const key = randomUUID();
      const first = await fin(clientId, key);
      expect(first.status).toBe(201);
      const second = await fin(clientId, key);
      expect(second.status).toBe(200);
      expect(stripCorrelation(second.body)).toEqual(stripCorrelation(first.body));
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('the answer is lost after the commit: the retry returns the same ids (test 39, second half)', async () => {
      const { clientId } = await ready();
      const key = randomUUID();
      const sent = fin(clientId, key);
      const first = await sent; // the response is "lost": the client only keeps the key
      const retry = await fin(clientId, key);
      expect([retry.status, retry.body]).toEqual([200, first.body]);
    });

    it('a replay after the permission was removed is 403 with no ids and no write (test 7)', async () => {
      const { clientId } = await ready();
      const key = randomUUID();
      expect((await fin(clientId, key)).status).toBe(201);
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const denied = await fin(clientId, key);
      expect(denied.status).toBe(403);
      expect(Object.keys(denied.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(JSON.stringify(denied.body)).not.toMatch(/OBS-|OBSR-|IMG-/);
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('a NEW key on a finalized clientId: 200 with the same ids even when the counters are stale (rule 6 before rules 8 to 10)', async () => {
      const { clientId } = await ready();
      const first = await fin(clientId);
      expect(first.status).toBe(201);
      const key = randomUUID();
      const again = await fin(clientId, key, { generation: 9, manifestVersion: 9, submissionVersion: 9 });
      expect(again.status).toBe(200);
      expect(stripCorrelation(again.body)).toEqual(stripCorrelation(first.body));
      expect(await entryOf(key)).toMatchObject({ operation: 'finalize', state: 'completed', stored_status: 200 });
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('a finalized clientId stays finalized after its pending row timed out and after a sweep attempt (no restart, no expiry)', async () => {
      const { clientId } = await ready();
      const first = await fin(clientId);
      await expirePending(runtime, keyOf(clientId));
      const h = harness(runtime);
      const swept = await h.runner.run((ctx) => h.store.sweepOne(ctx, keyOf(clientId)));
      expect(swept.outcome).not.toBe('swept');
      const again = await fin(clientId);
      expect([again.status, stripCorrelation(again.body)]).toEqual([200, stripCorrelation(first.body)]);
      expect(await fenceRowOf(runtime, keyOf(clientId))).toMatchObject({ last_state: 'finalized' });
    });

    it('the same key with a different request is 422 idempotency_key_reused and writes nothing', async () => {
      const { clientId } = await ready();
      const key = randomUUID();
      expect((await fin(clientId, key)).status).toBe(201);
      const reused = await fin(clientId, key, { ...FIN, submissionVersion: 2 });
      expect([reused.status, reused.body.code]).toEqual([422, 'idempotency_key_reused']);
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('the claim of a finalized photo never becomes a deletion claim (test 18, repository side)', async () => {
      const { clientId, objectKey } = await ready();
      await fin(clientId);
      const h = harness(runtime);
      const result = await h.runner.run((ctx) => h.store.invalidateEvidenceClaim(ctx, { key: keyOf(clientId), objectKey }));
      expect(result.outcome).toBe('finalized');
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => [c.kind, c.finalized])).toEqual([['evidence', true]]);
    });
  });

  // ---- the precedence list -----------------------------------------------------------------------------------

  describe('record, state and version rules (rules 5 to 12)', () => {
    it('a missing photo (declared, never uploaded) is 422 submission_incomplete and creates nothing (test 5)', async () => {
      const { clientId } = await declared();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([422, 'submission_incomplete']);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('known behaviour: the same key stays reserved after a refusal (409 request_in_progress until the lease ends); a fresh key finalizes after the upload', async () => {
      const { clientId, image } = await declared();
      const key = randomUUID();
      expect((await fin(clientId, key)).body.code).toBe('submission_incomplete');
      await attachEvidence(runtime, keyOf(clientId), image.clientImageId);
      const same = await fin(clientId, key);
      expect([same.status, same.body.code]).toEqual([409, 'request_in_progress']);
      expect((await fin(clientId, randomUUID())).status).toBe(201);
    });

    it('a stale manifest version is 409 manifest_changed, a stale submission version 409 submission_version_conflict, a stale generation 409 submission_generation_stale (test 13)', async () => {
      const { clientId } = await ready();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const m = await fin(clientId, randomUUID(), { ...FIN, manifestVersion: 2 });
      expect([m.status, m.body.code]).toEqual([409, 'manifest_changed']);
      const s = await fin(clientId, randomUUID(), { ...FIN, submissionVersion: 2 });
      expect([s.status, s.body.code, s.body.details]).toEqual([409, 'submission_version_conflict', { currentSubmissionVersion: 1 }]);
      const g = await fin(clientId, randomUUID(), { ...FIN, generation: 2 });
      expect([g.status, g.body.code, g.body.details]).toEqual([409, 'submission_generation_stale', { clientId, currentGeneration: 1 }]);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('precedence: generation before manifest before submission version before quarantine before incompleteness (rules 8 to 12)', async () => {
      const { clientId } = await declared(); // incomplete as well
      const all = await fin(clientId, randomUUID(), { generation: 3, manifestVersion: 3, submissionVersion: 3 });
      expect(all.body.code).toBe('submission_generation_stale');
      const manifest = await fin(clientId, randomUUID(), { generation: 1, manifestVersion: 3, submissionVersion: 3 });
      expect(manifest.body.code).toBe('manifest_changed');
      const version = await fin(clientId, randomUUID(), { generation: 1, manifestVersion: 1, submissionVersion: 3 });
      expect(version.body.code).toBe('submission_version_conflict');
      const incomplete = await fin(clientId);
      expect(incomplete.body.code).toBe('submission_incomplete');
    });

    it('the manifest changes between validation and finalize: the recheck inside the transaction aborts with 409 manifest_changed (tests 13, 30)', async () => {
      const { clientId } = await ready();
      const gate = spy.gateAfter(/idempotency_entries[\s\S]*FOR UPDATE/i);
      const pending = fin(clientId).then((r) => r);
      await gate.reached; // finalize is inside its transaction, holding only lock 0
      const replaced = await put(clientId, randomUUID(), { ...body([photo()]), generation: 1, expectedSubmissionVersion: 1 });
      expect(replaced.status).toBe(200);
      expect(replaced.body.manifestVersion).toBe(2);
      gate.release();
      const res = await pending;
      expect([res.status, res.body.code]).toEqual([409, 'manifest_changed']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('the metadata changes between the check and finalize: 409 submission_version_conflict, nothing is created (test 30)', async () => {
      const { clientId, images } = await ready();
      const gate = spy.gateAfter(/idempotency_entries[\s\S]*FOR UPDATE/i);
      const pending = fin(clientId).then((r) => r);
      await gate.reached;
      expect((await put(clientId, randomUUID(), { ...body(images, { notes: 'edited' }), generation: 1, expectedSubmissionVersion: 1 })).status).toBe(200);
      gate.release();
      const res = await pending;
      expect([res.status, res.body.code]).toEqual([409, 'submission_version_conflict']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('the photo was invalidated before finalize (its claim is a deletion claim): 422 submission_incomplete, nothing is created (test 30, evidence references)', async () => {
      const { clientId, objectKey } = await ready();
      const h = harness(runtime);
      await h.runner.run((ctx) => h.store.invalidateEvidenceClaim(ctx, { key: keyOf(clientId), objectKey }));
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([422, 'submission_incomplete']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('after a quarantine: 422 submission_quarantined, nothing is created; a stale counter still gets its 409 first', async () => {
      const bytes = notJpeg();
      const image = declare(bytes);
      const clientId = randomUUID();
      expect((await put(clientId, randomUUID(), body([image]))).status).toBe(201);
      expect((await upload(clientId, image.clientImageId, bytes)).body.code).toBe('submission_quarantined');
      const before = await snapshotOf(runtime, keyOf(clientId));
      const stale = await fin(clientId, randomUUID(), { ...FIN, manifestVersion: 4 });
      expect(stale.body.code).toBe('manifest_changed');
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([422, 'submission_quarantined']);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('after the expiry time (before any sweep): 410 submission_expired, nothing is created; a stale counter does not outrank it', async () => {
      const { clientId } = await ready();
      await expirePending(runtime, keyOf(clientId));
      const stale = await fin(clientId, randomUUID(), { generation: 5, manifestVersion: 5, submissionVersion: 5 });
      expect([stale.status, stale.body.code]).toEqual([410, 'submission_expired']);
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([410, 'submission_expired']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => c.finalized)).toEqual([false]);
    });

    it('the expiry passes while finalize waits for the lock: the post-lock check decides, 410 (the clock is read after the locks)', async () => {
      const { clientId } = await ready();
      const lock = await holdFence(clientId);
      const pending = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await expirePending(runtime, keyOf(clientId));
      await lock.release();
      const res = await pending;
      expect([res.status, res.body.code]).toEqual([410, 'submission_expired']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('after the sweep removed the pending row: 410 submission_expired from the fence', async () => {
      const { clientId } = await ready();
      await expirePending(runtime, keyOf(clientId));
      const h = harness(runtime);
      expect((await h.runner.run((ctx) => h.store.sweepOne(ctx, keyOf(clientId)))).outcome).toBe('swept');
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([410, 'submission_expired']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });
  });

  // ---- request shape -----------------------------------------------------------------------------------------

  describe('request shape and the pipeline', () => {
    it('body: not an object or an unknown field is 400 request_malformed; a missing, non-integer or non-positive counter is 422 validation_failed', async () => {
      const { clientId } = await ready();
      const bad = async (payload: unknown, raw?: string) => {
        const res = await fin(clientId, randomUUID(), payload, raw ? { raw } : {});
        return [res.status, res.body.code];
      };
      expect(await bad([1, 2, 3])).toEqual([400, 'request_malformed']);
      expect(await bad(null, 'null')).toEqual([400, 'request_malformed']);
      expect(await bad({ ...FIN, extra: 1 })).toEqual([400, 'request_malformed']);
      expect(await bad({ generation: 1, manifestVersion: 1 })).toEqual([422, 'validation_failed']);
      expect(await bad({ ...FIN, generation: '1' })).toEqual([422, 'validation_failed']);
      expect(await bad({ ...FIN, manifestVersion: 1.5 })).toEqual([422, 'validation_failed']);
      expect(await bad({ ...FIN, submissionVersion: 0 })).toEqual([422, 'validation_failed']);
      expect(await bad({ ...FIN, submissionVersion: null })).toEqual([422, 'validation_failed']);
      expect(await bad(undefined, '{not json')).toEqual([400, 'request_malformed']);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('a body that is not JSON is 415; a missing or invalid Idempotency-Key and a malformed clientId are 400 request_malformed', async () => {
      const { clientId } = await ready();
      expect((await fin(clientId, randomUUID(), FIN, { contentType: 'text/plain' })).status).toBe(415);
      expect((await fin(clientId, randomUUID(), FIN, { omitKey: true })).body.code).toBe('request_malformed');
      expect((await fin(clientId, 'not-a-uuid-key-0123456789')).body.code).toBe('request_malformed');
      expect((await fin('not-a-uuid')).body.code).toBe('request_malformed');
      expect((await fin(clientId.toUpperCase())).body.code).toBe('request_malformed');
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('no bearer token: 401, nothing disclosed, the evaluator is not asked', async () => {
      const { clientId } = await ready();
      const calls = t.evaluator.callCount;
      const res = await request(server()).post(`/api/v1/pending-submissions/${clientId}/finalize`).set({ 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }).send(JSON.stringify(FIN));
      expect(res.status).toBe(401);
      expect(t.evaluator.callCount).toBe(calls);
    });
  });

  // ---- authorization -----------------------------------------------------------------------------------------

  describe('authorization (tests 7, 60, ID-03)', () => {
    it('an unknown clientId and another user\'s clientId answer the identical 404 not_found and the evaluator is never called (ID-03)', async () => {
      const { clientId: mine } = await ready();
      const calls = t.evaluator.callCount;
      const unknown = await fin(randomUUID());
      const foreign = await fin(mine, randomUUID(), FIN, { bearer: t.bearer({ sub: OTHER }) });
      expect([unknown.status, unknown.body.code, foreign.status, foreign.body.code]).toEqual([404, 'not_found', 404, 'not_found']);
      expect(stripCorrelation(foreign.body)).toEqual(stripCorrelation(unknown.body));
      expect(Object.keys(unknown.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(t.evaluator.callCount).toBe(calls);
      expect(await countsOf(mine)).toEqual(NOTHING);
    });

    it('an unauthorized caller learns nothing from finalize: the same 403 in every state, no estate or division, no ids, no write (test 60)', async () => {
      const states: Array<[string, string]> = [];
      const ok = await ready();
      states.push(['ready', ok.clientId]);
      const incomplete = await declared();
      states.push(['incomplete', incomplete.clientId]);
      const expired = await ready();
      await expirePending(runtime, keyOf(expired.clientId));
      states.push(['expired', expired.clientId]);
      const done = await ready();
      expect((await fin(done.clientId)).status).toBe(201);
      states.push(['finalized', done.clientId]);
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const snapshots = new Map<string, string>();
      for (const [name, clientId] of states) snapshots.set(name, await snapshotOf(runtime, keyOf(clientId)));
      const answers: Array<[number, string, string[]]> = [];
      for (const [name, clientId] of states) {
        const res = await fin(clientId);
        answers.push([res.status, res.body.code, Object.keys(res.body).sort((a, c) => a.localeCompare(c))]);
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${PAIR.estateId}|${PAIR.divisionId}|OBS-|IMG-|restartAllowed`));
        expect(await snapshotOf(runtime, keyOf(clientId))).toBe(snapshots.get(name));
      }
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(answers[0][0]).toBe(403);
      expect(await countsOf(ok.clientId)).toEqual(NOTHING);
    });

    it('a denied caller does not even reserve the key (authorization runs before idempotency)', async () => {
      const { clientId } = await ready();
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const key = randomUUID();
      expect((await fin(clientId, key)).status).toBe(403);
      expect(await entryOf(key)).toBeUndefined();
    });
  });

  // ---- concurrency -------------------------------------------------------------------------------------------

  describe('concurrency', () => {
    it('two finalize calls with different keys at once: one 201 and one 200, one observation, the same ids (test 6, observation half)', async () => {
      const { clientId } = await ready();
      const [a, b] = await Promise.all([fin(clientId), fin(clientId)]);
      expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 201]);
      expect(stripCorrelation(a.body)).toEqual(stripCorrelation(b.body));
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('two finalize calls with the SAME key at once: one 201 and the other 409 request_in_progress or the stored 200; one observation', async () => {
      const { clientId } = await ready();
      const key = randomUUID();
      const [a, b] = await Promise.all([fin(clientId, key), fin(clientId, key)]);
      const statuses = [a.status, b.status];
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200 || s === 409)).toHaveLength(1);
      if (a.status === 409) expect(a.body.code).toBe('request_in_progress');
      if (b.status === 409) expect(b.body.code).toBe('request_in_progress');
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('eight finalize calls at once: one winner, no duplicate observation, no deadlock, every answer carries the same ids', async () => {
      const { clientId } = await ready();
      const results = await Promise.all(Array.from({ length: 8 }, () => fin(clientId)));
      const statuses = results.map((r) => r.status).sort((x, y) => x - y);
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(7);
      expect(new Set(results.map((r) => r.body.observationId)).size).toBe(1);
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('two different submissions finalized at once do not interfere (each gets its own ids)', async () => {
      const a = await ready();
      const b = await ready();
      const [ra, rb] = await Promise.all([fin(a.clientId), fin(b.clientId)]);
      expect([ra.status, rb.status]).toEqual([201, 201]);
      expect(ra.body.observationId).not.toBe(rb.body.observationId);
      expect(ra.body.images[0].imageId).not.toBe(rb.body.images[0].imageId);
    });

    it('finalize racing an upload, upload first: the upload attaches, then finalize succeeds on the new evidence', async () => {
      const bytes = jpeg();
      const image = declare(bytes);
      const clientId = randomUUID();
      expect((await put(clientId, randomUUID(), body([image]))).status).toBe(201);
      const lock = await holdFence(clientId);
      const up = upload(clientId, image.clientImageId, bytes).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      const finishing = fin(clientId).then((r) => r);
      await sleep(300); // finalize queues behind the upload on the fence
      await lock.release();
      const [u, f] = await Promise.all([up, finishing]);
      // the lock queue decides the order; both outcomes are consistent, never a half state
      if (u.status === 200 && f.status === 201) {
        expect((await claimsOf(runtime, keyOf(clientId))).filter((c) => c.finalized)).toHaveLength(1);
      } else {
        expect([u.status, f.status, f.body.code]).toEqual([200, 422, 'submission_incomplete']);
        expect(await countsOf(clientId)).toEqual(NOTHING);
      }
      await assertConsistent(clientId);
    });

    it('finalize racing an upload, finalize first: finalize is 422 submission_incomplete, creates nothing, and the upload still attaches', async () => {
      const bytes = jpeg();
      const image = declare(bytes);
      const clientId = randomUUID();
      expect((await put(clientId, randomUUID(), body([image]))).status).toBe(201);
      const lock = await holdFence(clientId);
      const finishing = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      const up = upload(clientId, image.clientImageId, bytes).then((r) => r);
      await sleep(400); // the upload streams its bytes, then queues behind finalize on the fence
      await lock.release();
      const [u, f] = await Promise.all([up, finishing]);
      expect([f.status, f.body.code]).toEqual([422, 'submission_incomplete']);
      expect(u.status).toBe(200);
      expect(await countsOf(clientId)).toEqual(NOTHING);
      expect((await imagesOf(runtime, keyOf(clientId))).map((i) => i.status)).toEqual(['validated']);
      await assertConsistent(clientId);
    });

    it('finalize racing a replace of the manifest: whichever locks the fence first wins; never an observation for a replaced manifest', async () => {
      const { clientId } = await ready();
      const lock = await holdFence(clientId);
      const finishing = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      const replacing = put(clientId, randomUUID(), { ...body([photo()]), generation: 1, expectedSubmissionVersion: 1 }).then((r) => r);
      await sleep(250);
      await lock.release();
      const [f, r] = await Promise.all([finishing, replacing]);
      expect(f.status).toBe(201);
      expect([r.status, r.body.code]).toEqual([409, 'submission_already_finalized']);
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('a lock wait past the limit is 409 request_in_progress and nothing changes; a new key succeeds afterwards (lock timeout)', async () => {
      await t.close();
      await start({ store: { lockTimeoutMs: 300 } });
      const { clientId } = await ready();
      const lock = await holdFence(clientId);
      const before = await snapshotOf(runtime, keyOf(clientId));
      const started = Date.now();
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([409, 'request_in_progress']);
      expect(Date.now() - started).toBeLessThan(5000);
      await lock.release();
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
      expect((await fin(clientId)).status).toBe(201);
    });

    /** Every finalized claim belongs to the one observation image; no unfinalized claim is referenced by one. */
    const assertConsistent = async (clientId: string) => {
      const claims = await claimsOf(runtime, keyOf(clientId));
      const obsImages = (await runtime.query('SELECT object_key FROM observation_images WHERE client_id = $1', [clientId])).rows.map((r) => r.object_key);
      for (const claim of claims) {
        if (claim.finalized) expect(obsImages).toContain(claim.object_key);
        if (obsImages.includes(claim.object_key)) expect(claim).toMatchObject({ kind: 'evidence', finalized: true });
      }
    };
  });

  // ---- atomicity ---------------------------------------------------------------------------------------------

  describe('one transaction: nothing is partial after any failure', () => {
    const statements: Array<[string, RegExp]> = [
      ['the claim update', /UPDATE object_key_claims SET finalized/],
      ['the observation insert', /INSERT INTO observations\s/],
      ['the revision insert', /INSERT INTO observation_revisions/],
      ['the image insert', /INSERT INTO observation_images/],
      ['the fence update', /UPDATE capture_generation_fence SET last_state = 'finalized'/],
      ['the pending update', /UPDATE pending_submissions SET state = 'finalized'/],
      ['the stored answer', /UPDATE idempotency_entries/],
    ];
    it.each(statements)('a failure after %s rolls everything back: 500 internal_error, no row of the finalize survives (no partial rows)', async (_name, pattern) => {
      const { clientId } = await ready();
      const before = await snapshotOf(runtime, keyOf(clientId));
      spy.onStatement = async (_pid, sql) => {
        if (pattern.test(sql)) throw new Error('synthetic failure');
      };
      const res = await fin(clientId);
      spy.onStatement = undefined;
      expect([res.status, res.body.code]).toEqual([500, 'internal_error']);
      expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => c.finalized)).toEqual([false]);
    });

    it('a crash before the commit, then the same key after the lease ends: the new owner finalizes once (test 39, first half; test 40)', async () => {
      await t.close();
      await start({ store: { leaseMs: { json: 500, upload: 120_000 } } });
      const { clientId } = await ready();
      const key = randomUUID();
      spy.onStatement = async (_pid, sql) => {
        if (/INSERT INTO observation_images/.test(sql)) throw new Error('synthetic crash');
      };
      expect((await fin(clientId, key)).status).toBe(500);
      spy.onStatement = undefined;
      expect(await countsOf(clientId)).toEqual(NOTHING);
      const early = await fin(clientId, key);
      expect([early.status, early.body.code]).toEqual([409, 'request_in_progress']);
      await sleep(700);
      const taken = await fin(clientId, key);
      expect(taken.status).toBe(201);
      expect((await entryOf(key)).owner_epoch).toBe(2);
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('the claim UPDATE changes a different number of rows than there are photos: the transaction rolls back (500), nothing is written', async () => {
      await t.close();
      const wrap = (inner: CaptureDb): CaptureDb => ({
        query: (text, values) => inner.query(text, values),
        connect: async (): Promise<CaptureDbClient> => {
          const client = await inner.connect();
          return {
            query: (text: string, values?: unknown[]): Promise<DbResult> =>
              client.query(/UPDATE object_key_claims SET finalized/.test(text) ? text.replace("kind = 'evidence'", "kind = 'deletion'") : text, values),
            release: (d) => client.release(d),
          };
        },
      });
      await start({ wrap });
      const { clientId } = await ready();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await fin(clientId);
      expect([res.status, res.body.code]).toEqual([500, 'internal_error']);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('the database refuses the writes of a stale view (the schema is the last line): a finalized claim cannot be finalized twice', async () => {
      const { clientId, objectKey } = await ready();
      await fin(clientId);
      await expect(runtime.query('UPDATE object_key_claims SET finalized = true WHERE object_key = $1', [objectKey])).rejects.toThrow(/claim_finalized_immutable/);
    });
  });

  // ---- authorization freshness at the commit -----------------------------------------------------------------

  describe('authorization freshness (tests 14, 15, 36, 58, 59: age and budget)', () => {
    const AGE_MS = 400;
    const aged = async () => {
      await t.close();
      await start({ config: { authorization: { ...PROVISIONAL_DEFAULTS, maxAuthorizationAgeMs: AGE_MS } } });
    };
    const allow = (request: { subject: string; permission: string; estateId: string; divisionId: string; correlationId: string }, version: number = 1) => ({
      subject: request.subject,
      scopes: [{ estateId: request.estateId, divisionId: request.divisionId }],
      permission: request.permission,
      decision: 'ALLOW',
      authorizationVersion: version,
      evaluatedAt: new Date().toISOString(),
      correlationId: request.correlationId,
      sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      validUntil: new Date(Date.now() + 600_000).toISOString(),
    });

    it('a lock wait makes the answer too old: abort, evaluate again OUTSIDE the lock, retry once, 201; the version stays the same (test 36)', async () => {
      await aged();
      const { clientId } = await ready();
      const events: string[] = [];
      spy.onStatement = async (_pid, sql) => { if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) events.push(sql.split(/\s/)[0].toUpperCase()); };
      let evaluations = 0;
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => { evaluations += 1; events.push('EVALUATE'); return allow(r, 1); } };
      const lock = await holdFence(clientId);
      const pending = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(201);
      expect(evaluations).toBe(2); // the first evaluation and exactly one more
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 }); // applied once
      let open = false;
      for (const e of events) {
        if (e === 'BEGIN') open = true;
        else if (e === 'COMMIT' || e === 'ROLLBACK') open = false;
        else if (e === 'EVALUATE') expect(open).toBe(false); // no Identity request while a transaction (and its locks) is open
      }
      expect(events.filter((e) => e === 'ROLLBACK').length).toBeGreaterThanOrEqual(1);
    });

    it('too old twice: 503 auth.unavailable with Retry-After 5, nothing created, no third evaluator call (tests 15, 36, 59)', async () => {
      await aged();
      const { clientId } = await ready();
      const before = await snapshotOf(runtime, keyOf(clientId));
      let second: { release: () => Promise<void> } | undefined;
      let evaluations = 0;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: async (r) => {
          evaluations += 1;
          if (evaluations === 2) {
            second = await holdFence(clientId);
            setTimeout(() => void second?.release(), AGE_MS + 250);
          }
          return allow(r, 1);
        },
      };
      const first = await holdFence(clientId);
      const pending = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await first.release();
      const res = await pending;
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('auth.unavailable');
      expect(res.headers['retry-after']).toBe('5');
      expect(evaluations).toBe(2);
      await sleep(AGE_MS + 400);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('the authorization version changes once while finalize waits: the earlier result is discarded, the evaluation is repeated inside the budget, 201 (tests 14, 58)', async () => {
      await aged();
      const { clientId } = await ready();
      const versions: number[] = [];
      let evaluations = 0;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: (r) => {
          evaluations += 1;
          const version = evaluations === 1 ? 1 : 2; // the first answer is superseded; the later ones agree
          versions.push(version);
          return allow(r, version);
        },
      };
      const lock = await holdFence(clientId);
      const pending = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(201);
      expect(versions).toEqual([1, 2, 2]); // the changed version is confirmed by one more evaluation
      expect(await countsOf(clientId)).toEqual({ observations: 1, revisions: 1, images: 1 });
    });

    it('the authorization version changes on every evaluation: the budget runs out, 503 auth.unavailable with Retry-After 5, nothing created (tests 15, 59)', async () => {
      await aged();
      const { clientId } = await ready();
      const before = await snapshotOf(runtime, keyOf(clientId));
      let evaluations = 0;
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => { evaluations += 1; return allow(r, evaluations); } };
      const lock = await holdFence(clientId);
      const pending = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect([res.status, res.body.code, res.headers['retry-after']]).toEqual([503, 'auth.unavailable', '5']);
      expect(evaluations).toBeLessThanOrEqual(3); // at most three evaluator calls per request
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('the new evaluation denies (permission removed while finalize waited): 403 and nothing is created', async () => {
      await aged();
      const { clientId } = await ready();
      const before = await snapshotOf(runtime, keyOf(clientId));
      let evaluations = 0;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: (r) => {
          evaluations += 1;
          return evaluations === 1 ? allow(r) : { ...allow(r), decision: 'DENY', scopes: [], denyReason: 'role' };
        },
      };
      const lock = await holdFence(clientId);
      const pending = fin(clientId).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(403);
      expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });

    it('a fresh answer finalizes with one evaluation only (the normal case)', async () => {
      const { clientId } = await ready();
      const calls = t.evaluator.callCount;
      expect((await fin(clientId)).status).toBe(201);
      expect(t.evaluator.callCount - calls).toBe(1);
    });

    it('Identity down: 503 auth.unavailable with Retry-After, nothing created, no reservation', async () => {
      const { clientId } = await ready();
      t.evaluator.behaviour = { kind: 'transport_error' };
      const key = randomUUID();
      const res = await fin(clientId, key);
      expect([res.status, res.body.code]).toEqual([503, 'auth.unavailable']);
      expect(res.headers['retry-after']).toBeDefined();
      expect(await entryOf(key)).toBeUndefined();
      expect(await countsOf(clientId)).toEqual(NOTHING);
    });
  });

  // ---- lock order --------------------------------------------------------------------------------------------

  describe('lock order and the clock', () => {
    it('the statements run in the single lock order, the clock is read once after the locks and before the writes', async () => {
      const { clientId } = await ready();
      spy.statements.length = 0;
      expect((await fin(clientId)).status).toBe(201);
      const sql = spy.statements.map((s) => s.sql);
      const at = (re: RegExp) => sql.findIndex((s) => re.test(s));
      const order = [
        at(/idempotency_entries[\s\S]*FOR UPDATE/i),
        at(FENCE_LOCK),
        at(PENDING_LOCK),
        at(IMAGES_LOCK),
        at(CLAIMS_LOCK),
        at(/clock_timestamp\(\)::text/),
        at(/UPDATE object_key_claims SET finalized/),
        at(/INSERT INTO observations\s/),
        at(/INSERT INTO observation_revisions/),
        at(/INSERT INTO observation_images/),
        at(/UPDATE capture_generation_fence SET last_state = 'finalized'/),
        at(/UPDATE pending_submissions SET state = 'finalized'/),
        at(/UPDATE idempotency_entries/),
        at(/^COMMIT/),
      ];
      expect(order.every((i) => i >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(sql.filter((s) => /clock_timestamp\(\)::text/.test(s))).toHaveLength(1);
    });

    it('the one database instant decides the expiry and stamps submittedAt', async () => {
      const { clientId } = await ready();
      const res = await fin(clientId);
      const [obs] = await obsRows(clientId);
      expect(Math.abs(Date.now() - Date.parse(res.body.submittedAt))).toBeLessThan(10_000);
      expect(obs.submitted_at.toISOString()).toBe(res.body.submittedAt);
    });
  });

  // ---- sequence ids ------------------------------------------------------------------------------------------

  describe('ids', () => {
    it('business ids come from the sequences and are never reused: two finalizes get increasing, distinct OBS and IMG ids', async () => {
      const a = await ready();
      const b = await ready();
      const ra = await fin(a.clientId);
      const rb = await fin(b.clientId);
      const num = (id: string) => Number(id.split('-')[1]);
      expect(num(rb.body.observationId)).toBeGreaterThan(num(ra.body.observationId));
      expect(num(rb.body.images[0].imageId)).toBeGreaterThan(num(ra.body.images[0].imageId));
      expect(ra.body.revisionId).toBe(`OBSR-${ra.body.observationId.split('-')[1]}-1`);
      const ids = [ra.body.observationId, ra.body.revisionId, ra.body.images[0].imageId, ra.body.submittedAt].join(' ');
      expect(ids).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/); // no internal uuid in any id
    });
  });
});
