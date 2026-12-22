import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  EvaluatorDeviceRevokedError,
  EvaluatorSessionInvalidError,
} from '../../src/authorization/domain/evaluator.types';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import { fromPgPool, type ManifestImage, type SubmissionKey } from '../../src/capture-api/persistence';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';
import { SyntheticObjectStorage } from '../support/capture-api/synthetic-object-storage';
import { allowAnswer } from '../support/capture-api/synthetic-identity';
import { TEST_DB, SYNTHETIC_RESOURCE, applyMigrations, openPool, requireEnv } from './support/capture-db';
import { PAIR, SpyDb, attachEvidence, claimsOf, expirePending, fenceRowOf, harness, imagesOf, pendingOf, photo, snapshotOf } from './support/b2-support';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.4, route 5: GET /api/v1/pending-submissions/{clientId} (the receipt) through the B2 test module with the real
 * repositories (runtime role) on PostgreSQL. Synthetic data only. The module is not the application.
 */
suite('Capture B2.4 route 5: receipt (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let t: CaptureTestApp;
  let spy: SpyDb;
  let queried: string[] = [];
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

  const start = async () => {
    spy = new SpyDb(fromPgPool(runtime));
    queried = [];
    const plain = spy.query.bind(spy);
    spy.query = (text, values) => { queried.push(text); return plain(text, values); };
    t = await createCaptureTestApp({
      persistence: { db: spy, config: { resourceType: SYNTHETIC_RESOURCE } },
      storage: new SyntheticObjectStorage(),
    });
    t.evaluator.grant(USER, SUBMIT, PAIR);
    t.evaluator.grant(OTHER, SUBMIT, PAIR);
  };
  beforeEach(async () => start());
  afterEach(async () => t.close());

  // ---- helpers ---------------------------------------------------------------------------------------------

  const server = () => t.app.getHttpServer();
  const keyOf = (clientId: string, userId = USER): SubmissionKey => ({ userId, resourceType: SYNTHETIC_RESOURCE, clientId });
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const jpeg = (ok = true): Buffer => { const b = Buffer.alloc(1024, 7); if (ok) { b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; } b.write(randomUUID(), 8); return b; };
  const declare = (b: Buffer): ManifestImage => ({ clientImageId: randomUUID(), contentType: 'image/jpeg', sizeBytes: b.length, sha256: sha(b) });
  const body = (images: ManifestImage[] = [photo()]) => ({
    estateId: PAIR.estateId,
    divisionId: PAIR.divisionId,
    capturedAt: '2026-12-20T16:41:05+05:30',
    location: { lat: 6.9271, lng: 79.8612, accuracyMeters: 8.5, source: 'device' },
    catalogVersion: 'synthetic-catalog',
    suspectedDiseaseId: 'synthetic-disease',
    symptomIds: ['synthetic-symptom-1'],
    severity: 'synthetic-severity',
    details: { leafSurface: 'upper' },
    notes: 'private synthetic note',
    images,
  });
  const put = (clientId: string, payload: unknown, userId = USER) =>
    request(server()).put(`/api/v1/pending-submissions/${clientId}`)
      .set({ Authorization: t.bearer({ sub: userId }), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() })
      .send(JSON.stringify(payload));
  const upload = (clientId: string, imageId: string, bytes: Buffer) =>
    request(server()).put(`/api/v1/pending-submissions/${clientId}/images/${imageId}`)
      .set({ Authorization: t.bearer(), 'Content-Type': 'image/jpeg', 'Idempotency-Key': randomUUID(), 'X-Generation': '1', 'X-Manifest-Version': '1' })
      .send(bytes);
  const finalize = (clientId: string) =>
    request(server()).post(`/api/v1/pending-submissions/${clientId}/finalize`)
      .set({ Authorization: t.bearer(), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() })
      .send(JSON.stringify({ generation: 1, manifestVersion: 1, submissionVersion: 1 }));
  const get = (clientId: string, bearer?: string) =>
    request(server()).get(`/api/v1/pending-submissions/${clientId}`).set({ Authorization: bearer ?? t.bearer() });
  const declared = async (images = [photo()], userId = USER) => {
    const clientId = randomUUID();
    expect((await put(clientId, body(images), userId)).status).toBe(201);
    return { clientId, image: images[0] };
  };
  const ready = async () => {
    const m = await declared();
    const objectKey = await attachEvidence(runtime, keyOf(m.clientId), m.image.clientImageId);
    return { ...m, objectKey };
  };
  const KEYS = ['clientId', 'divisionId', 'estateId', 'expiresAt', 'generation', 'images', 'manifestVersion', 'observationId', 'restartAllowed', 'revisionId', 'state', 'submissionVersion'];
  const sorted = (o: object) => Object.keys(o).sort((a, c) => a.localeCompare(c));
  const strip = (b: Record<string, unknown>) => { const { correlationId: _c, ...rest } = b; return rest; };
  const rowCounts = async () => {
    const q = async (sql: string) => (await runtime.query(sql)).rows[0].n as number;
    return [
      await q('SELECT count(*)::int AS n FROM idempotency_entries'),
      await q('SELECT count(*)::int AS n FROM observations'),
      await q('SELECT count(*)::int AS n FROM pending_submissions'),
      await q('SELECT count(*)::int AS n FROM object_key_claims'),
    ];
  };

  // ---- the receipt in every state ---------------------------------------------------------------------------

  describe('every state', () => {
    it('evidence_pending: the exact DTO shape, photos declared, imageId and observation ids null, expiry seven days out (test 24 shape)', async () => {
      const { clientId, image } = await declared();
      const res = await get(clientId).set('X-Correlation-Id', 'receipt-0001-corr');
      expect(res.status).toBe(200);
      expect(res.headers['x-correlation-id']).toBe('receipt-0001-corr');
      expect(sorted(res.body)).toEqual(KEYS);
      expect(res.body).toEqual({
        clientId, state: 'evidence_pending', generation: 1, submissionVersion: 1, manifestVersion: 1,
        estateId: PAIR.estateId, divisionId: PAIR.divisionId,
        images: [{ clientImageId: image.clientImageId, status: 'declared', imageId: null }],
        expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        restartAllowed: false, observationId: null, revisionId: null,
      });
      expect(Math.abs(Date.parse(res.body.expiresAt) - Date.now() - 7 * 24 * 3600 * 1000)).toBeLessThan(60_000);
    });

    it('after an upload the photo is validated and the receipt equals the route 1 receipt in shape (versions follow replace)', async () => {
      const bytes = jpeg();
      const image = declare(bytes);
      const { clientId } = await declared([image]);
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(200);
      const res = await get(clientId);
      expect(res.body.images).toEqual([{ clientImageId: image.clientImageId, status: 'validated', imageId: null }]);
      const replaced = await put(clientId, { ...body([image]), generation: 1, expectedSubmissionVersion: 1 });
      expect(replaced.status).toBe(200);
      const after = await get(clientId);
      expect(after.body).toMatchObject({ submissionVersion: 2, manifestVersion: 1, state: 'evidence_pending' });
    });

    it('quarantined: state quarantined, the held photo is rejected, nothing else is revealed', async () => {
      const bytes = jpeg(false);
      const image = declare(bytes);
      const { clientId } = await declared([image]);
      expect((await upload(clientId, image.clientImageId, bytes)).body.code).toBe('submission_quarantined');
      const res = await get(clientId);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ state: 'quarantined', restartAllowed: false, observationId: null });
      expect(res.body.images).toEqual([{ clientImageId: image.clientImageId, status: 'rejected', imageId: null }]);
    });

    it('expired by the clock before any sweep: state expired, restartAllowed, photos shown as deleted', async () => {
      const { clientId, image } = await ready();
      await expirePending(runtime, keyOf(clientId));
      const res = await get(clientId);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ state: 'expired', generation: 1, restartAllowed: true, observationId: null, revisionId: null });
      expect(res.body.images).toEqual([{ clientImageId: image.clientImageId, status: 'deleted', imageId: null }]);
    });

    it('expired and swept (pending row gone): answered from the fence, images empty, expiresAt = the expiry time itself (test 24)', async () => {
      const { clientId } = await ready();
      await expirePending(runtime, keyOf(clientId));
      const pendingExpiry = (await pendingOf(runtime, keyOf(clientId))).expires_at as Date;
      const h = harness(runtime);
      expect((await h.runner.run((ctx) => h.store.sweepOne(ctx, keyOf(clientId)))).outcome).toBe('swept');
      expect(await pendingOf(runtime, keyOf(clientId))).toBeUndefined();
      const res = await get(clientId);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        clientId, state: 'expired', generation: 1, submissionVersion: 1, manifestVersion: 1,
        estateId: PAIR.estateId, divisionId: PAIR.divisionId, images: [],
        expiresAt: pendingExpiry.toISOString(), restartAllowed: true, observationId: null, revisionId: null,
      });
    });

    it('finalized: the ids equal the finalize answer, photos are validated with their IMG ids, and repeated reads are identical (tests 24, 35)', async () => {
      const { clientId, image } = await ready();
      const fin = await finalize(clientId);
      expect(fin.status).toBe(201);
      const first = await get(clientId);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({
        clientId, state: 'finalized', generation: 1, submissionVersion: 1, manifestVersion: 1,
        estateId: PAIR.estateId, divisionId: PAIR.divisionId,
        images: [{ clientImageId: image.clientImageId, status: 'validated', imageId: fin.body.images[0].imageId }],
        expiresAt: expect.any(String), restartAllowed: false,
        observationId: fin.body.observationId, revisionId: fin.body.revisionId,
      });
      expect(first.body.observationId).toMatch(/^OBS-\d{6,}$/);
      expect(first.body.revisionId).toBe(`OBSR-${first.body.observationId.split('-')[1]}-1`);
      for (let i = 0; i < 3; i += 1) expect(strip((await get(clientId)).body)).toEqual(strip(first.body));
    });

    it('finalized and the pending row, its images and tombstone are gone: still 200 from the fence and the observation (test 24)', async () => {
      const { clientId } = await ready();
      const fin = await finalize(clientId);
      const before = (await get(clientId)).body;
      const gone = await runtime.query('DELETE FROM pending_submissions WHERE client_id = $1', [clientId]); // the cleanup (B5) removes it
      expect(gone.rowCount).toBe(1);
      expect(await imagesOf(runtime, keyOf(clientId))).toEqual([]);
      const res = await get(clientId);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...before, expiresAt: null }); // no column holds the old expiry: null (ruling needed)
      expect(res.body.observationId).toBe(fin.body.observationId);
      expect(res.body.images).toEqual(fin.body.images.map((i: { clientImageId: string; imageId: string }) => ({ ...i, status: 'validated' })));
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => c.finalized)).toEqual([true]);
    });
  });

  // ---- no side effects, no sensitive fields -----------------------------------------------------------------

  describe('read only', () => {
    it('writes nothing: row counts, every row of the submission and its updated_at are unchanged; no transaction, no lock, no write statement (test 25)', async () => {
      const { clientId } = await ready();
      await finalize(clientId);
      const counts = await rowCounts();
      const snap = await snapshotOf(runtime, keyOf(clientId));
      const fence = await fenceRowOf(runtime, keyOf(clientId));
      spy.statements.length = 0;
      queried.length = 0;
      for (let i = 0; i < 3; i += 1) expect((await get(clientId)).status).toBe(200);
      expect(await rowCounts()).toEqual(counts);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(snap);
      expect((await fenceRowOf(runtime, keyOf(clientId))).updated_at).toEqual(fence.updated_at);
      expect(spy.statements).toEqual([]); // no transaction connection was opened
      expect(queried.length).toBeGreaterThan(0);
      expect(queried.filter((q) => /^\s*(BEGIN|INSERT|UPDATE|DELETE)|FOR\s+(UPDATE|SHARE)/i.test(q))).toEqual([]);
    });

    it('a receipt read does not touch an expired submission either (the clock decides, the sweep stays a separate step)', async () => {
      const { clientId } = await ready();
      await expirePending(runtime, keyOf(clientId));
      const snap = await snapshotOf(runtime, keyOf(clientId));
      expect((await get(clientId)).body.state).toBe('expired');
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(snap);
    });

    it('carries no coordinates, notes, details, object keys, hashes, signed links or internal ids in any state', async () => {
      const states: string[] = [];
      const a = await ready();
      states.push(a.clientId);
      const b = await ready();
      await finalize(b.clientId);
      states.push(b.clientId);
      for (const clientId of states) {
        const text = JSON.stringify((await get(clientId)).body);
        for (const secret of ['6.9271', '79.8612', 'private synthetic note', 'leafSurface', 'synthetic-disease', 'synthetic-catalog', a.objectKey, 'sha256', 'objectKey', 'url', 'http', 'image/']) {
          expect(text).not.toContain(secret);
        }
      }
      const finalizedText = JSON.stringify((await get(b.clientId)).body);
      const uuids = finalizedText.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
      expect(uuids.sort((x, y) => x.localeCompare(y))).toEqual([b.clientId, b.image.clientImageId, PAIR.estateId, PAIR.divisionId].sort((x, y) => x.localeCompare(y)));
    });

    it('the application logs nothing sensitive for a receipt read', async () => {
      const { clientId } = await ready();
      const lines: string[] = [];
      const spies = (['log', 'error', 'warn', 'debug'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }),
      );
      const out = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never);
      try {
        expect((await get(clientId)).status).toBe(200);
      } finally {
        spies.forEach((s) => s.mockRestore());
        out.mockRestore();
      }
      expect(lines.join('\n')).not.toMatch(/6\.9271|79\.8612|private synthetic note|Bearer |eyJ/);
    });
  });

  // ---- ownership and authorization ---------------------------------------------------------------------------

  describe('ownership and authorization (tests 25, 43, ID-03)', () => {
    it('an unknown clientId and another user\'s clientId answer the identical 404 not_found and the evaluator is never called (ID-03)', async () => {
      const { clientId } = await ready();
      const calls = t.evaluator.callCount;
      const unknown = await get(randomUUID());
      const foreign = await get(clientId, t.bearer({ sub: OTHER }));
      expect([unknown.status, unknown.body.code, foreign.status, foreign.body.code]).toEqual([404, 'not_found', 404, 'not_found']);
      expect(strip(foreign.body)).toEqual(strip(unknown.body));
      expect(sorted(unknown.body)).toEqual(['code', 'correlationId']);
      expect(t.evaluator.callCount).toBe(calls);
    });

    it('the same clientId from two users stays isolated: each reads only their own receipt (test 43)', async () => {
      const clientId = randomUUID();
      const mine = body([photo()]);
      const theirs = body([photo(), ]);
      expect((await put(clientId, mine)).status).toBe(201);
      expect((await put(clientId, theirs, OTHER)).status).toBe(201);
      const a = await get(clientId);
      const b = await get(clientId, t.bearer({ sub: OTHER }));
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.images[0].clientImageId).toBe(mine.images[0].clientImageId);
      expect(b.body.images[0].clientImageId).toBe(theirs.images[0].clientImageId);
      expect(a.body.images[0].clientImageId).not.toBe(b.body.images[0].clientImageId);
    });

    it('scope or permission denial: 403 with only code and correlationId, the same in every state, no estate or division, no ids (test 25)', async () => {
      const ok = await ready();
      const done = await ready();
      await finalize(done.clientId);
      const old = await ready();
      await expirePending(runtime, keyOf(old.clientId));
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const answers: string[] = [];
      for (const clientId of [ok.clientId, done.clientId, old.clientId]) {
        const res = await get(clientId);
        expect(res.status).toBe(403);
        expect(sorted(res.body)).toEqual(['code', 'correlationId']);
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${PAIR.estateId}|${PAIR.divisionId}|OBS-|IMG-|restartAllowed|state`));
        answers.push(res.body.code);
      }
      expect(new Set(answers).size).toBe(1);
    });

    it('a role denial and a scope denial keep the registry codes and still disclose nothing about the record', async () => {
      const { clientId } = await ready();
      t.evaluator.revoke(USER, SUBMIT, PAIR); // role granted elsewhere would be 'scope'; a user with no grant is 'role'
      const res = await get(clientId);
      expect(['auth.forbidden', 'auth.forbidden_role', 'auth.forbidden_scope']).toContain(res.body.code);
      expect(sorted(res.body)).toEqual(['code', 'correlationId']);
    });

    it('token failures: no bearer, a garbage bearer: 401 and the evaluator is not asked', async () => {
      const { clientId } = await ready();
      const calls = t.evaluator.callCount;
      const none = await request(server()).get(`/api/v1/pending-submissions/${clientId}`);
      const bad = await get(clientId, 'Bearer not-a-token');
      expect([none.status, bad.status]).toEqual([401, 401]);
      expect(none.body.code).toMatch(/^auth\.token_/);
      expect(bad.body.code).toMatch(/^auth\.token_/);
      expect(t.evaluator.callCount).toBe(calls);
    });

    it('an ended session is 401 auth.session_invalid and a revoked device 403 auth.device_revoked, with no ids', async () => {
      const { clientId } = await ready();
      t.evaluator.behaviour = { kind: 'throw', error: new EvaluatorSessionInvalidError() };
      const s = await get(clientId);
      expect([s.status, s.body.code, sorted(s.body)]).toEqual([401, 'auth.session_invalid', ['code', 'correlationId']]);
      t.evaluator.behaviour = { kind: 'throw', error: new EvaluatorDeviceRevokedError() };
      const d = await get(clientId);
      expect([d.status, d.body.code, sorted(d.body)]).toEqual([403, 'auth.device_revoked', ['code', 'correlationId']]);
    });

    it('a malformed clientId is 400 request_malformed before anything is read or evaluated', async () => {
      const calls = t.evaluator.callCount;
      for (const id of ['not-a-uuid', randomUUID().toUpperCase()]) {
        const res = await get(id);
        expect([res.status, res.body.code]).toEqual([400, 'request_malformed']);
      }
      expect(t.evaluator.callCount).toBe(calls);
    });

    it('Identity down or hanging: 503 auth.unavailable with Retry-After 5, nothing is read for the caller', async () => {
      const { clientId } = await ready();
      t.evaluator.behaviour = { kind: 'transport_error' };
      const down = await get(clientId);
      expect([down.status, down.body.code, down.headers['retry-after']]).toEqual([503, 'auth.unavailable', '5']);
      t.evaluator.behaviour = { kind: 'hang' };
      const hung = await get(clientId);
      expect([hung.status, hung.body.code]).toEqual([503, 'auth.unavailable']); // the fail-closed boundary timeout
    });
  });

  // ---- authorization freshness -------------------------------------------------------------------------------

  describe('authorization freshness (the pipeline rules; a read has no commit check)', () => {
    it('an answer that is too old is evaluated again inside the budget, then 200 (age overrun)', async () => {
      const { clientId } = await ready();
      let calls = 0;
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => { calls += 1; return allowAnswer(r, { evaluatedAtOffsetMs: calls === 1 ? -60_000 : 0 }); } };
      const res = await get(clientId);
      expect(res.status).toBe(200);
      expect(calls).toBe(2);
    });

    it('answers that are always too old exhaust the budget: 503 auth.unavailable with Retry-After 5, no receipt', async () => {
      const { clientId } = await ready();
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => allowAnswer(r, { evaluatedAtOffsetMs: -60_000 }) };
      const res = await get(clientId);
      expect([res.status, res.body.code, res.headers['retry-after']]).toEqual([503, 'auth.unavailable', '5']);
      expect(sorted(res.body)).toEqual(['code', 'correlationId']);
    });

    it('an authorization version that differs from an earlier one changes nothing for a read: one evaluation, 200', async () => {
      const { clientId } = await ready();
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => allowAnswer(r, { authorizationVersion: 7 }) };
      const calls = t.evaluator.callCount;
      expect((await get(clientId)).status).toBe(200);
      expect(t.evaluator.callCount - calls).toBe(1);
    });

    it('a wrong-pair ALLOW fails closed: 503, no receipt', async () => {
      const { clientId } = await ready();
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => allowAnswer({ ...r, estateId: 'EST-999999' }) };
      const res = await get(clientId);
      expect([res.status, res.body.code]).toEqual([503, 'auth.unavailable']);
    });

    it('the evaluator is asked once, for the STORED pair and the submit permission, ', async () => {
      const { clientId } = await ready();
      const calls = t.evaluator.callCount;
      expect((await get(clientId)).status).toBe(200);
      expect(t.evaluator.callCount - calls).toBe(1);
      expect(t.evaluator.requests.at(-1)).toMatchObject({ subject: USER, permission: SUBMIT, estateId: PAIR.estateId, divisionId: PAIR.divisionId });
    });
  });

  // ---- consistency -------------------------------------------------------------------------------------------

  it('is one statement: a receipt read between finalize and anything else never sees a half-finalized state (fence, observation and photos agree)', async () => {
    const { clientId } = await ready();
    queried.length = 0;
    await get(clientId);
    expect(queried.filter((q) => /json_agg/.test(q))).toHaveLength(1); // one statement reads fence, observation and photos
    const racing = Promise.all(Array.from({ length: 10 }, () => get(clientId)));
    const fin = await finalize(clientId);
    const results = await racing;
    for (const r of results) {
      if (r.body.state === 'finalized') {
        expect(r.body.observationId).toBe(fin.body.observationId);
        expect(r.body.images[0].imageId).toBe(fin.body.images[0].imageId);
      } else {
        expect(r.body).toMatchObject({ state: 'evidence_pending', observationId: null, revisionId: null });
        expect(r.body.images[0].imageId).toBeNull();
      }
    }
  });
});
