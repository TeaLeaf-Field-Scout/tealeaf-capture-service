import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { PROVISIONAL_DEFAULTS } from '../../src/authorization/application/authorize-with-budget';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import {
  TransactionBoundaryViolation,
  TransactionRunner,
  fromPgPool,
  type ManifestImage,
  type SubmissionKey,
} from '../../src/capture-api/persistence';
import { CAPTURE_OBJECT_STORAGE } from '../../src/capture-api/storage/object-storage.port';
import { StorageError } from '../../src/infrastructure/storage/storage.port';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';
import { SyntheticObjectStorage } from '../support/capture-api/synthetic-object-storage';
import { TEST_DB, SYNTHETIC_RESOURCE, applyMigrations, newOwner, openPool, requireEnv, seedFinalized } from './support/capture-db';
import {
  CLAIMS_LOCK,
  FENCE_LOCK,
  IMAGES_LOCK,
  PAIR,
  PENDING_LOCK,
  SpyDb,
  claimsOf,
  expirePending,
  harness,
  imagesOf,
  metadata,
  pendingOf,
  photo,
  sleep,
  snapshotOf,
  waitForBlocked,
} from './support/b2-support';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.7, route 3: PUT /api/v1/pending-submissions/{clientId}/images/{clientImageId} (the raw photo) through the B2 test
 * module with the real repositories (runtime role) on PostgreSQL and the synthetic in-memory object storage.
 * Synthetic data only. The module is not the application; real storage semantics wait for B3.
 */
suite('Capture B2.7 route 3: image upload (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let t: CaptureTestApp;
  let spy: SpyDb;
  let storage: SyntheticObjectStorage;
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

  interface StartOptions {
    config?: NonNullable<Parameters<typeof createCaptureTestApp>[0]>['config'];
    upload?: { maxPhotoBytes?: number };
    leaseMs?: { json: number; upload: number };
  }
  const start = async (options: StartOptions = {}) => {
    spy = new SpyDb(fromPgPool(runtime));
    storage = new SyntheticObjectStorage();
    t = await createCaptureTestApp({
      persistence: { db: spy, config: { resourceType: SYNTHETIC_RESOURCE, ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}) } },
      storage,
      ...(options.upload ? { upload: options.upload } : {}),
      ...(options.config ? { config: options.config } : {}),
    });
    t.evaluator.grant(USER, SUBMIT, PAIR);
    t.evaluator.grant('synthetic-user-2', SUBMIT, PAIR);
  };
  beforeEach(async () => start());
  afterEach(async () => t.close());

  // ---- helpers ---------------------------------------------------------------------------------------------

  /** A synthetic "JPEG": the JPEG start marker, then deterministic filler. Never a real photo. */
  const jpeg = (size = 2048, seed: string = randomUUID()): Buffer => {
    const out = Buffer.alloc(size);
    out[0] = 0xff; out[1] = 0xd8; out[2] = 0xff; out[3] = 0xe0;
    let block = createHash('sha256').update(seed).digest();
    for (let at = 4; at < size; at += block.length) {
      block.copy(out, at, 0, Math.min(block.length, size - at));
      block = createHash('sha256').update(block).digest();
    }
    return out;
  };
  const notJpeg = (size = 2048): Buffer => { const b = jpeg(size); b[0] = 0x00; b[1] = 0x00; b[2] = 0x00; return b; };
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const declare = (bytes: Buffer, contentType = 'image/jpeg'): ManifestImage => ({
    clientImageId: randomUUID(),
    contentType,
    sizeBytes: bytes.length,
    sha256: sha(bytes),
  });
  const body = (images: ManifestImage[]) => ({
    estateId: PAIR.estateId,
    divisionId: PAIR.divisionId,
    capturedAt: '2026-12-20T16:41:05+05:30',
    location: { lat: 6.9271, lng: 79.8612, accuracyMeters: 8.5, source: 'device' },
    catalogVersion: 'synthetic-catalog',
    suspectedDiseaseId: 'synthetic-disease',
    symptomIds: ['synthetic-symptom-1'],
    severity: 'synthetic-severity',
    images,
  });
  const keyOf = (clientId: string, userId = USER): SubmissionKey => ({ userId, resourceType: SYNTHETIC_RESOURCE, clientId });
  const server = () => t.app.getHttpServer();
  const createSubmission = async (bytes = jpeg(), userId = USER) => {
    const image = declare(bytes);
    const clientId = randomUUID();
    const res = await request(server())
      .put(`/api/v1/pending-submissions/${clientId}`)
      .set({ Authorization: t.bearer({ sub: userId }), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() })
      .send(JSON.stringify(body([image])));
    expect(res.status).toBe(201);
    return { clientId, image, bytes };
  };
  const replaceManifest = async (clientId: string, images: ManifestImage[], expectedSubmissionVersion: number, generation = 1) => {
    const res = await request(server())
      .put(`/api/v1/pending-submissions/${clientId}`)
      .set({ Authorization: t.bearer(), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() })
      .send(JSON.stringify({ ...body(images), generation, expectedSubmissionVersion }));
    expect(res.status).toBe(200);
    return res.body as { manifestVersion: number; submissionVersion: number; state: string };
  };
  interface UploadOptions {
    key?: string;
    type?: string;
    generation?: number | string;
    manifest?: number | string;
    bearer?: string;
    omit?: string[];
  }
  const upload = (clientId: string, clientImageId: string, bytes: Buffer, o: UploadOptions = {}) => {
    const headers: Record<string, string> = {
      Authorization: o.bearer ?? t.bearer(),
      'Content-Type': o.type ?? 'image/jpeg',
      'Idempotency-Key': o.key ?? randomUUID(),
      'X-Generation': String(o.generation ?? 1),
      'X-Manifest-Version': String(o.manifest ?? 1),
    };
    for (const name of o.omit ?? []) delete headers[name];
    return request(server()).put(`/api/v1/pending-submissions/${clientId}/images/${clientImageId}`).set(headers).send(bytes);
  };
  const entryOf = async (key: string) => (await runtime.query('SELECT * FROM idempotency_entries WHERE idempotency_key = $1', [key])).rows[0];
  const quarantineOf = async (clientId: string) =>
    (await runtime.query('SELECT * FROM quarantine_records WHERE user_id = $1 AND client_id = $2', [USER, clientId])).rows;
  const keyShape = /^[0-9a-f]{64}$/;

  // ---- the success path --------------------------------------------------------------------------------------

  describe('a valid upload', () => {
    it('200 with the exact ImageUploadResponse; evidence claim, validated image, the object stored; the answer stored (test 5 shape)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const before = await pendingOf(runtime, keyOf(clientId));
      const key = randomUUID();
      const res = await upload(clientId, image.clientImageId, bytes, { key }).set('X-Correlation-Id', 'upload-0001-corr');
      expect(res.status).toBe(200);
      expect(res.headers['x-correlation-id']).toBe('upload-0001-corr');
      expect(res.body).toEqual({
        clientImageId: image.clientImageId,
        status: 'validated',
        sizeBytes: bytes.length,
        sha256: sha(bytes),
        generation: 1,
        manifestVersion: 1,
      });
      const [row] = await imagesOf(runtime, keyOf(clientId));
      expect(row).toMatchObject({ status: 'validated' });
      expect(row.object_key).toMatch(keyShape); // random, 256 bits, carries no ids
      expect(row.object_key).not.toContain(clientId);
      expect(row.validated_at).toBeInstanceOf(Date);
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({
        object_key: row.object_key, kind: 'evidence', finalized: false, user_id: USER, resource_type: SYNTHETIC_RESOURCE,
        client_id: clientId, client_image_id: image.clientImageId, generation: 1,
      });
      expect(storage.keys).toEqual([row.object_key]);
      expect(storage.bytesOf(row.object_key)?.equals(bytes)).toBe(true);
      expect(await entryOf(key)).toMatchObject({
        operation: 'upload', state: 'completed', stored_status: 200, resulting_generation: 1, resulting_manifest_version: 1, resulting_submission_version: null,
      });
      // an upload changes neither the submission version nor the state nor the expiry
      const after = await pendingOf(runtime, keyOf(clientId));
      expect(after).toMatchObject({ state: 'evidence_pending', submission_version: 1, manifest_version: 1 });
      expect(after.expires_at).toEqual(before.expires_at);
      expect(t.evaluator.callCount).toBe(2); // create + upload, each authorized once
    });

    it('a replay returns the stored answer, writes nothing and still evaluates current authorization first', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const key = randomUUID();
      const first = await upload(clientId, image.clientImageId, bytes, { key });
      const calls = t.evaluator.callCount;
      const writes = storage.calls.length;
      const again = await upload(clientId, image.clientImageId, bytes, { key });
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
      expect(t.evaluator.callCount - calls).toBe(1);
      expect(storage.calls.length).toBe(writes); // the replay streamed nothing
      expect(await claimsOf(runtime, keyOf(clientId))).toHaveLength(1);
    });

    it('a replay after revocation is refused (403) and never returns the stored answer', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const key = randomUUID();
      expect((await upload(clientId, image.clientImageId, bytes, { key })).status).toBe(200);
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const res = await upload(clientId, image.clientImageId, bytes, { key });
      expect(res.status).toBe(403);
      expect(Object.keys(res.body).sort()).toEqual(['code', 'correlationId']);
    });

    it('the same key with another declaration is 422 idempotency_key_reused, never the stored answer', async () => {
      const a = await createSubmission();
      const key = randomUUID();
      expect((await upload(a.clientId, a.image.clientImageId, a.bytes, { key })).status).toBe(200);
      const b = await createSubmission();
      const res = await upload(b.clientId, b.image.clientImageId, b.bytes, { key });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('idempotency_key_reused');
    });

    it('a replay after the manifest changed is 409 manifest_changed (stored-answer rule); the replaced photo evidence turned into a deletion claim (tests 2, 54)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const key = randomUUID();
      expect((await upload(clientId, image.clientImageId, bytes, { key })).status).toBe(200);
      const [evidence] = await claimsOf(runtime, keyOf(clientId));
      const next = await replaceManifest(clientId, [declare(jpeg())], 1);
      expect(next.manifestVersion).toBe(2);
      const res = await upload(clientId, image.clientImageId, bytes, { key });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('manifest_changed');
      const [claim] = await claimsOf(runtime, keyOf(clientId));
      expect(claim).toMatchObject({ object_key: evidence.object_key, kind: 'deletion', finalized: false });
    });

    it('re-uploading a validated photo with a fresh key replaces the evidence: the old claim is a deletion claim, one evidence claim remains', async () => {
      const { clientId, image, bytes } = await createSubmission();
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(200);
      const [first] = await imagesOf(runtime, keyOf(clientId));
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(200);
      const [second] = await imagesOf(runtime, keyOf(clientId));
      expect(second.object_key).not.toBe(first.object_key);
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims.find((c) => c.object_key === first.object_key)).toMatchObject({ kind: 'deletion' });
      expect(claims.filter((c) => c.kind === 'evidence').map((c) => c.object_key)).toEqual([second.object_key]);
    });
  });

  // ---- refusals before and after the bytes -------------------------------------------------------------------

  describe('size, hash, type and content', () => {
    it('a different length than declared: 422 image_hash_mismatch with only the clientImageId; nothing stored, nothing changed (test 3)', async () => {
      const { clientId, image } = await createSubmission(jpeg(2048));
      const before = await snapshotOf(runtime, keyOf(clientId));
      const res = await upload(clientId, image.clientImageId, jpeg(1000)).set('X-Correlation-Id', 'upload-size-corr');
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ code: 'image_hash_mismatch', correlationId: 'upload-size-corr', details: { clientImageId: image.clientImageId } });
      expect(storage.size).toBe(0);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
    });

    it('a wrong hash (same length): 422, the bytes are discarded, the submission stays evidence_pending, nothing is quarantined; a retry with the right bytes succeeds (test 3)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const before = await snapshotOf(runtime, keyOf(clientId));
      const wrong = jpeg(bytes.length, 'another-photo');
      const res = await upload(clientId, image.clientImageId, wrong);
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: 'image_hash_mismatch', details: { clientImageId: image.clientImageId } });
      expect(storage.size).toBe(0);
      expect(storage.calls.filter((c) => c.startsWith('delete:'))).toHaveLength(1);
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      expect(await quarantineOf(clientId)).toHaveLength(0);
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ state: 'evidence_pending' });
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(200); // retryable (fresh key)
    });

    it('a wrong hash is never stored as the key result: the same key is still reserved until its lease ends (known behaviour, open item)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const key = randomUUID();
      expect((await upload(clientId, image.clientImageId, jpeg(bytes.length, 'other'), { key })).status).toBe(422);
      expect(await entryOf(key)).toMatchObject({ state: 'reserved', stored_status: null });
      const retry = await upload(clientId, image.clientImageId, bytes, { key });
      expect(retry.status).toBe(409);
      expect(retry.body.code).toBe('request_in_progress');
    });

    it.each(['image/png', 'application/octet-stream', 'image/jpeg; charset=binary', 'text/plain'])(
      'a content type outside the allow-list (%s): 415, before any storage call or idempotency entry',
      async (type) => {
        const { clientId, image, bytes } = await createSubmission();
        const key = randomUUID();
        const res = await upload(clientId, image.clientImageId, bytes, { type, key });
        expect(res.status).toBe(415);
        expect(res.body.code).toBe('unsupported_media_type');
        expect(storage.calls).toEqual([]);
        expect(await entryOf(key)).toBeUndefined();
      },
    );

    it('a content type that differs from the declaration (but is allowed): 422 image_hash_mismatch, nothing stored', async () => {
      const bytes = jpeg();
      const image = declare(bytes, 'image/png'); // a manifest can declare any type in B2.5; this route never accepts it
      const clientId = randomUUID();
      await request(server())
        .put(`/api/v1/pending-submissions/${clientId}`)
        .set({ Authorization: t.bearer(), 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() })
        .send(JSON.stringify(body([image])))
        .expect(201);
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('image_hash_mismatch');
      expect(storage.calls).toEqual([]);
    });

    it('Content-Length above the maximum: 413 payload_too_large BEFORE the body is read; nothing in storage (provisional 15 MiB, here 4096)', async () => {
      await t.close();
      await start({ upload: { maxPhotoBytes: 4096 } });
      const big = jpeg(5000);
      const { clientId, image } = await createSubmission(big);
      const key = randomUUID();
      const res = await upload(clientId, image.clientImageId, big, { key });
      expect(res.status).toBe(413);
      expect(res.body.code).toBe('payload_too_large');
      expect(storage.calls).toEqual([]);
      expect(await entryOf(key)).toBeUndefined();
    });

    it('a client that drops the connection mid-body leaves nothing in storage and no claim (the aborted write is discarded)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const { port } = server().listen(0).address() as AddressInfo;
      const socket = net.connect(port, '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        `PUT /api/v1/pending-submissions/${clientId}/images/${image.clientImageId} HTTP/1.1\r\nHost: x\r\nAuthorization: ${t.bearer()}\r\n` +
          `Content-Type: image/jpeg\r\nContent-Length: ${bytes.length}\r\nIdempotency-Key: ${randomUUID()}\r\nX-Generation: 1\r\nX-Manifest-Version: 1\r\n\r\n`,
      );
      socket.write(bytes.subarray(0, 100));
      await sleep(300);
      socket.destroy();
      await sleep(500);
      expect(storage.size).toBe(0);
      expect(await claimsOf(runtime, keyOf(clientId))).toHaveLength(0);
      expect((await imagesOf(runtime, keyOf(clientId)))[0]).toMatchObject({ status: 'declared', object_key: null });
    });

    // UNVERIFIED: written for B3 slice 2 and NOT run by its author (integration tests need Docker). The owner runs it.
    it('a storage outage is 503 storage.unavailable with Retry-After, nothing is attached, and the answer is not stored (B3 slice 2)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      storage.putObject = () => Promise.reject(new StorageError('unavailable', 'Storage unavailable', { reason: 'network', outcomeUnknown: true }));
      const key = randomUUID();
      const res = await upload(clientId, image.clientImageId, bytes, { key }).set('X-Correlation-Id', 'storage-0001-corr');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ code: 'storage.unavailable', correlationId: 'storage-0001-corr' });
      expect(res.headers['retry-after']).toBe('5');
      expect((await imagesOf(runtime, keyOf(clientId)))[0]).toMatchObject({ status: 'declared', object_key: null });
      expect(await entryOf(key)).not.toMatchObject({ status: 'completed' });
    });

    it('a failed content check quarantines (test 4): 422 submission_quarantined; image rejected, state quarantined, deletion claim, quarantine record 30/90 days; the file is kept apart; nothing stored under the key', async () => {
      const bytes = notJpeg();
      const { clientId, image } = await createSubmission(bytes);
      const key = randomUUID();
      const res = await upload(clientId, image.clientImageId, bytes, { key });
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: 'submission_quarantined' });
      const [row] = await imagesOf(runtime, keyOf(clientId));
      expect(row).toMatchObject({ status: 'rejected' });
      expect(row.object_key).toMatch(keyShape);
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ object_key: row.object_key, kind: 'deletion', finalized: false });
      const pending = await pendingOf(runtime, keyOf(clientId));
      expect(pending).toMatchObject({ state: 'quarantined', submission_version: 1, manifest_version: 1 });
      expect(pending.quarantined_at).toBeInstanceOf(Date);
      const [record] = await quarantineOf(clientId);
      expect(record).toMatchObject({ sha256: sha(bytes), generation: 1 });
      const day = 24 * 3600 * 1000;
      expect(Math.round((record.files_delete_after - record.quarantined_at) / day)).toBe(30);
      expect(Math.round((record.record_delete_after - record.quarantined_at) / day)).toBe(90);
      expect(storage.has(row.object_key)).toBe(true); // kept apart for inspection; B5 deletes it by its claim
      expect(await entryOf(key)).toMatchObject({ state: 'reserved', stored_status: null }); // a failure is never stored
    });

    it('while quarantined: an upload of the held photo is 422 submission_quarantined and nothing changes; the replacement photo is accepted only after the manifest replacement (test 61)', async () => {
      const bytes = notJpeg();
      const { clientId, image } = await createSubmission(bytes);
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(422);
      const before = await snapshotOf(runtime, keyOf(clientId));
      const held = await upload(clientId, image.clientImageId, bytes);
      expect(held.status).toBe(422);
      expect(held.body.code).toBe('submission_quarantined');
      expect(await snapshotOf(runtime, keyOf(clientId))).toBe(before);
      // the replacement photo with the unchanged manifest version is refused (the state is still quarantined)
      const fresh = jpeg();
      const replacement = declare(fresh);
      const next = await replaceManifest(clientId, [replacement], 1);
      expect(next).toMatchObject({ state: 'evidence_pending', manifestVersion: 2 });
      const ok = await upload(clientId, replacement.clientImageId, fresh, { manifest: 2 });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ status: 'validated', manifestVersion: 2 });
    });
  });

  // ---- records: unknown, expired, finalized, stale -----------------------------------------------------------

  describe('record rules and precedence', () => {
    it('an unknown clientId and another user clientId: the same 404 not_found, the evaluator never called (ID-03)', async () => {
      const mine = await createSubmission();
      const theirs = await createSubmission(jpeg(), 'synthetic-user-2');
      const calls = t.evaluator.callCount;
      const unknown = await upload(randomUUID(), randomUUID(), jpeg()).set('X-Correlation-Id', 'unknown-corr');
      const other = await upload(theirs.clientId, theirs.image.clientImageId, theirs.bytes).set('X-Correlation-Id', 'unknown-corr');
      expect(unknown.status).toBe(404);
      expect(other.status).toBe(404);
      expect(other.body).toEqual(unknown.body);
      expect(unknown.body).toEqual({ code: 'not_found', correlationId: 'unknown-corr' });
      expect(t.evaluator.callCount).toBe(calls);
      expect(storage.calls).toEqual([]);
      expect(mine.clientId).toBeDefined();
    });

    it('an unknown clientImageId of a known submission: 404 not_found, nothing stored', async () => {
      const { clientId, bytes } = await createSubmission();
      const res = await upload(clientId, randomUUID(), bytes);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('not_found');
      expect(storage.calls).toEqual([]);
    });

    it('a scope denial discloses no estate or division detail', async () => {
      const { clientId, image, bytes } = await createSubmission();
      t.evaluator.revoke(USER, SUBMIT, PAIR);
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain(PAIR.estateId);
      expect(JSON.stringify(res.body)).not.toContain(PAIR.divisionId);
      expect(storage.calls).toEqual([]);
    });

    it('expired by the database clock before any sweep: 410 submission_expired with restartAllowed; nothing stored (test 16)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      await expirePending(runtime, keyOf(clientId));
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({ code: 'submission_expired', details: { restartAllowed: true } });
      expect(storage.calls).toEqual([]);
    });

    it('a delayed upload that arrives after expiry and restart: 409 submission_generation_stale with the new generation; nothing attached (test 16)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      await expirePending(runtime, keyOf(clientId));
      const h = harness(runtime);
      const restarted = await h.runner.run((ctx) =>
        h.store.restart(ctx, { key: keyOf(clientId), expectedExpiredGeneration: 1, pair: PAIR, metadata: metadata(), images: [photo()] }),
      );
      expect(restarted).toMatchObject({ outcome: 'restarted', generation: 2 });
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'submission_generation_stale', details: { clientId, currentGeneration: 2 } });
      expect(storage.calls).toEqual([]);
      expect(await claimsOf(runtime, keyOf(clientId))).toHaveLength(0);
    });

    it('a finalized submission: 409 submission_already_finalized', async () => {
      const owner = { ...newOwner(), userId: USER };
      await seedFinalized(runtime, owner);
      const res = await upload(owner.clientId, randomUUID(), jpeg());
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'submission_already_finalized', details: { clientId: owner.clientId } });
      expect(storage.calls).toEqual([]);
    });

    it('a stale generation: 409 submission_generation_stale with the current one; a stale manifest version: 409 manifest_changed; nothing stored', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const gen = await upload(clientId, image.clientImageId, bytes, { generation: 2 });
      expect(gen.status).toBe(409);
      expect(gen.body).toMatchObject({ code: 'submission_generation_stale', details: { clientId, currentGeneration: 1 } });
      const man = await upload(clientId, image.clientImageId, bytes, { manifest: 2 });
      expect(man.status).toBe(409);
      expect(man.body.code).toBe('manifest_changed');
      expect(storage.calls).toEqual([]);
    });

    it('precedence: expired outranks a stale generation; a stale generation outranks a stale manifest and an unknown image', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const stale = await upload(clientId, randomUUID(), bytes, { generation: 5, manifest: 7 });
      expect(stale.body.code).toBe('submission_generation_stale');
      await expirePending(runtime, keyOf(clientId));
      const expired = await upload(clientId, image.clientImageId, bytes, { generation: 5, manifest: 7 });
      expect(expired.status).toBe(410);
    });

    it.each([
      ['Idempotency-Key'],
      ['X-Generation'],
      ['X-Manifest-Version'],
    ])('a missing %s header: 400 request_malformed before the evaluator', async (name) => {
      const { clientId, image, bytes } = await createSubmission();
      const calls = t.evaluator.callCount;
      const res = await upload(clientId, image.clientImageId, bytes, { omit: [name] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('request_malformed');
      expect(t.evaluator.callCount).toBe(calls);
    });

    it('an Idempotency-Key that is not a lowercase UUID v4: 400 request_malformed, nothing stored', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const res = await upload(clientId, image.clientImageId, bytes, { key: 'not-a-uuid-at-all-1234' });
      expect(res.status).toBe(400);
      expect(storage.calls).toEqual([]);
    });
  });

  // ---- authorization freshness, lost ownership, concurrency --------------------------------------------------

  describe('authorization age, lost ownership and concurrency', () => {
    const AGE_MS = 400;
    const aged = async (leaseMs?: { json: number; upload: number }) => {
      await t.close();
      await start({ config: { authorization: { ...PROVISIONAL_DEFAULTS, maxAuthorizationAgeMs: AGE_MS } }, ...(leaseMs ? { leaseMs } : {}) });
    };
    const holdFence = async (clientId: string): Promise<{ release: () => Promise<void> }> => {
      const client: PoolClient = await runtime.connect();
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1 FOR UPDATE', [clientId]);
      return { release: async () => { await client.query('COMMIT'); client.release(); } };
    };
    const allow = (r: { subject: string; permission: string; estateId: string; divisionId: string; correlationId: string }) => ({
      subject: r.subject,
      scopes: [{ estateId: r.estateId, divisionId: r.divisionId }],
      permission: r.permission,
      decision: 'ALLOW',
      authorizationVersion: 1,
      evaluatedAt: new Date().toISOString(),
      correlationId: r.correlationId,
      sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      validUntil: new Date(Date.now() + 600_000).toISOString(),
    });

    it('an answer too old at the commit: abort, evaluate again outside the lock, retry ONCE, then 200; one object, one claim, no storage or evaluation inside a transaction', async () => {
      await aged();
      const { clientId, image, bytes } = await createSubmission();
      const events: string[] = [];
      spy.onStatement = async (_pid, sql) => { if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) events.push(sql.split(/\s/)[0].toUpperCase()); };
      const put = storage.putObject.bind(storage);
      const remove = storage.deleteObject.bind(storage);
      storage.putObject = async (input) => { events.push('STORAGE'); return put(input); };
      storage.deleteObject = async (k) => { events.push('STORAGE'); return remove(k); };
      t.evaluator.behaviour = { kind: 'raw', answer: (r) => { events.push('EVALUATE'); return allow(r); } };
      const calls = t.evaluator.callCount;
      const lock = await holdFence(clientId);
      const pending = upload(clientId, image.clientImageId, bytes).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(t.evaluator.callCount - calls).toBe(2);
      expect(storage.size).toBe(1);
      expect(await claimsOf(runtime, keyOf(clientId))).toHaveLength(1);
      let open = false;
      for (const e of events) {
        if (e === 'BEGIN') open = true;
        else if (e === 'COMMIT' || e === 'ROLLBACK') open = false;
        else expect(open).toBe(false); // no Identity and no storage call inside a transaction
      }
      expect(events.filter((e) => e === 'ROLLBACK').length).toBeGreaterThanOrEqual(1);
    });

    it('a slow upload revoked before the attach (test 56): 403, the bytes are never attached, a deletion claim is recorded, the object is removed', async () => {
      await aged();
      const { clientId, image, bytes } = await createSubmission();
      const before = await snapshotOf(runtime, keyOf(clientId));
      let evaluations = 0;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: (r) => { evaluations += 1; return evaluations === 1 ? allow(r) : { ...allow(r), decision: 'DENY', scopes: [], denyReason: 'role' }; },
      };
      const lock = await holdFence(clientId);
      const pending = upload(clientId, image.clientImageId, bytes).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(403);
      expect(Object.keys(res.body).sort()).toEqual(['code', 'correlationId']);
      expect((await imagesOf(runtime, keyOf(clientId)))[0]).toMatchObject({ status: 'declared', object_key: null });
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ kind: 'deletion', finalized: false });
      expect(storage.size).toBe(0);
      const after = JSON.parse(await snapshotOf(runtime, keyOf(clientId)));
      expect({ ...after, claims: [] }).toEqual({ ...JSON.parse(before), claims: [] }); // no business change
    });

    it('too old twice: 503 auth.unavailable, nothing attached, the object gets a deletion claim; no third evaluator call', async () => {
      await aged();
      const { clientId, image, bytes } = await createSubmission();
      let evaluations = 0;
      let second: { release: () => Promise<void> } | undefined;
      t.evaluator.behaviour = {
        kind: 'raw',
        answer: async (r) => {
          evaluations += 1;
          if (evaluations === 2) {
            second = await holdFence(clientId);
            setTimeout(() => void second?.release(), AGE_MS + 250);
          }
          return allow(r);
        },
      };
      const calls = t.evaluator.callCount;
      const first = await holdFence(clientId);
      const pending = upload(clientId, image.clientImageId, bytes).then((r) => r);
      await waitForBlocked(runtime, (w) => /capture_generation_fence/i.test(w.query));
      await sleep(AGE_MS + 200);
      await first.release();
      const res = await pending;
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('auth.unavailable');
      expect(t.evaluator.callCount - calls).toBe(2);
      await sleep(AGE_MS + 400);
      expect((await imagesOf(runtime, keyOf(clientId)))[0]).toMatchObject({ status: 'declared', object_key: null });
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => c.kind)).toEqual(['deletion']);
      expect(storage.size).toBe(0);
    });

    it('a lost lease (takeover after the object was written, old epoch): no evidence attached, a deletion claim recorded, no business change, the loser gets 409 request_in_progress (tests 40, 55)', async () => {
      await t.close();
      await start({ leaseMs: { json: 30_000, upload: 300 } });
      const { clientId, image, bytes } = await createSubmission();
      const key = randomUUID();
      storage.onAfterWrite = async () => {
        await sleep(450); // the lease (300 ms) ends; another request takes the key over
        const taken = await runtime.query(
          `UPDATE idempotency_entries SET owner_epoch = owner_epoch + 1, lease_until = clock_timestamp() + interval '1 minute'
            WHERE user_id = $1 AND operation = 'upload' AND idempotency_key = $2 AND state = 'reserved'`,
          [USER, key],
        );
        expect(taken.rowCount).toBe(1);
      };
      const res = await upload(clientId, image.clientImageId, bytes, { key });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('request_in_progress');
      expect((await imagesOf(runtime, keyOf(clientId)))[0]).toMatchObject({ status: 'declared', object_key: null });
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ kind: 'deletion' });
      expect(storage.size).toBe(0);
      expect(await entryOf(key)).toMatchObject({ state: 'reserved', owner_epoch: 2 });
      expect(await pendingOf(runtime, keyOf(clientId))).toMatchObject({ state: 'evidence_pending', submission_version: 1 });
    });

    it('a stale record found INSIDE the transaction (manifest replaced while the bytes arrived): 409 manifest_changed, a deletion claim for the key, nothing attached (test 17 shape)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      storage.onAfterWrite = async () => { await replaceManifest(clientId, [declare(jpeg())], 1); };
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('manifest_changed');
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims.map((c) => c.kind)).toEqual(['deletion']);
      expect(claims.some((c) => c.kind === 'evidence')).toBe(false);
      expect(storage.size).toBe(0);
    });

    it('an expiry that happens while the bytes arrive: 410 inside the transaction, deletion claim, nothing attached (test 17)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      storage.onAfterWrite = async () => { await expirePending(runtime, keyOf(clientId)); };
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(410);
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => c.kind)).toEqual(['deletion']);
      expect((await imagesOf(runtime, keyOf(clientId)))[0]).toMatchObject({ status: 'declared', object_key: null });
      expect(storage.size).toBe(0);
    });

    it('a failed deletion of the unreferenced object does not hide the answer; the deletion claim is the durable record (test 55)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      storage.onAfterWrite = async () => { await expirePending(runtime, keyOf(clientId)); storage.failNextDelete = true; };
      const res = await upload(clientId, image.clientImageId, bytes);
      expect(res.status).toBe(410);
      expect((await claimsOf(runtime, keyOf(clientId))).map((c) => c.kind)).toEqual(['deletion']);
      expect(storage.size).toBe(1); // still there; the claim lets the cleanup (B5) find it
    });

    it('two concurrent uploads with the SAME key: one 200, the other 200 (replay) or 409 in progress; one evidence claim, no double attach (test 38 claim side)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const key = randomUUID();
      const [a, b] = await Promise.all([
        upload(clientId, image.clientImageId, bytes, { key }),
        upload(clientId, image.clientImageId, bytes, { key }),
      ]);
      const statuses = [a.status, b.status].sort((x, y) => x - y);
      expect(statuses[0]).toBe(200);
      expect([200, 409]).toContain(statuses[1]);
      const claims = await claimsOf(runtime, keyOf(clientId));
      expect(claims.filter((c) => c.kind === 'evidence')).toHaveLength(1);
      const [row] = await imagesOf(runtime, keyOf(clientId));
      expect(claims.find((c) => c.kind === 'evidence')?.object_key).toBe(row.object_key);
      expect(await entryOf(key)).toMatchObject({ state: 'completed', stored_status: 200 });
    });

    it('two concurrent uploads of one image with DIFFERENT keys: both serialize on the locks; exactly one evidence claim, referenced by the image; every other claim is a deletion claim (test 38)', async () => {
      const { clientId, image, bytes } = await createSubmission();
      const results = await Promise.all([
        upload(clientId, image.clientImageId, bytes),
        upload(clientId, image.clientImageId, bytes),
        upload(clientId, image.clientImageId, bytes),
      ]);
      expect(results.every((r) => r.status === 200)).toBe(true);
      const claims = await claimsOf(runtime, keyOf(clientId));
      const [row] = await imagesOf(runtime, keyOf(clientId));
      expect(claims).toHaveLength(3);
      expect(claims.filter((c) => c.kind === 'evidence').map((c) => c.object_key)).toEqual([row.object_key]);
      expect(claims.filter((c) => c.kind === 'deletion')).toHaveLength(2);
      expect(row.status).toBe('validated');
    });
  });

  // ---- structure ---------------------------------------------------------------------------------------------

  describe('lock order, transaction boundary and composition', () => {
    it('the recorded SQL of one upload follows the single lock order: idempotency 0, fence 1, pending 2, images 3, claims 4, answer in the same transaction', async () => {
      const { clientId, image, bytes } = await createSubmission();
      expect((await upload(clientId, image.clientImageId, bytes)).status).toBe(200); // first: no old claim
      spy.statements.length = 0;
      const key = randomUUID();
      expect((await upload(clientId, image.clientImageId, bytes, { key })).status).toBe(200); // re-upload: claims are locked too
      const sql = spy.statements.map((s) => s.sql);
      const at = (re: RegExp, from = 0) => {
        const i = sql.findIndex((s, n) => n >= from && re.test(s));
        expect(i).toBeGreaterThanOrEqual(0);
        return i;
      };
      const idem = at(/FROM idempotency_entries[\s\S]*FOR UPDATE/i);
      const fence = at(FENCE_LOCK, idem);
      const pending = at(PENDING_LOCK, fence);
      const images = at(IMAGES_LOCK, pending);
      const claims = at(CLAIMS_LOCK, images);
      const claimInsert = at(/INSERT INTO object_key_claims/i, claims);
      const attach = at(/UPDATE pending_images/i, claimInsert);
      const complete = at(/UPDATE idempotency_entries/i, attach);
      const commit = at(/^COMMIT/i, complete);
      expect(commit).toBeGreaterThan(complete);
      // the upload transaction used one connection
      const pids = new Set(spy.statements.slice(idem, commit + 1).map((s) => s.pid));
      expect(pids.size).toBe(1);
    });

    it('the module guards the storage port: a call while a transaction is open throws TransactionBoundaryViolation (the B2.2 guard covers storage)', async () => {
      const guarded = t.app.get(CAPTURE_OBJECT_STORAGE, { strict: false }) as SyntheticObjectStorage;
      const runner = t.app.get(TransactionRunner, { strict: false });
      const put = { key: 'k'.repeat(64), body: Buffer.from([1]), contentType: 'image/jpeg' };
      await expect(runner.run(async () => guarded.putObject(put))).rejects.toBeInstanceOf(TransactionBoundaryViolation);
      await expect(runner.run(async () => guarded.deleteObject('k'.repeat(64)))).rejects.toBeInstanceOf(TransactionBoundaryViolation);
      expect(storage.calls).toEqual([]);
      await guarded.deleteObject('k'.repeat(64)); // outside a transaction it works
      expect(storage.calls).toEqual([`delete:${'k'.repeat(64)}`]);
    });

    it('object keys are random per attempt and carry no ids (Revision 7.4, ruling 11)', async () => {
      const a = await createSubmission();
      const b = await createSubmission();
      await upload(a.clientId, a.image.clientImageId, a.bytes);
      await upload(b.clientId, b.image.clientImageId, b.bytes);
      expect(storage.keys).toHaveLength(2);
      for (const k of storage.keys) {
        expect(k).toMatch(keyShape);
        for (const id of [a.clientId, a.image.clientImageId, b.clientId, b.image.clientImageId, USER]) expect(k).not.toContain(id);
      }
    });
  });
});
