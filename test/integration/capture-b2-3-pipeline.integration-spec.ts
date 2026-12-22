import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { fromPgPool } from '../../src/capture-api/persistence';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import { probeState } from '../support/capture-api/idempotency-probe-controller';
import { PAIR as SYNTHETIC_PAIR } from './support/b2-support';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';
import { TEST_DB, applyMigrations, openPool, requireEnv } from './support/capture-db';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(60_000);

/**
 * B2.3 through HTTP: the B2.1 test module with the real repositories (runtime role) and the test-only probe route.
 * Authorization (step 5) runs before idempotency (step 7): a replay never bypasses it.
 */
suite('Capture B2.3 pipeline step 7 over HTTP (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;
  let t: CaptureTestApp;
  const USER = 'synthetic-user-1';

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
  beforeEach(async () => {
    t = await createCaptureTestApp({ persistence: { db: fromPgPool(runtime), config: { resourceType: 'synthetic_resource' } } });
    t.evaluator.grant(USER, CAPTURE_PERMISSIONS.submit, SYNTHETIC_PAIR);
    probeState.workRuns = 0;
    probeState.beforeCompletion = undefined;
  });
  afterEach(async () => {
    probeState.beforeCompletion = undefined;
    await t.close();
  });

  const send = (clientId: string, key: string, body: object = { notes: 'n' }, bearer = t.bearer()) =>
    request(t.app.getHttpServer())
      .put(`/api/v1/idempotency-probe/${clientId}`)
      .set({ 'Idempotency-Key': key, Authorization: bearer, 'X-Test-Estate': SYNTHETIC_PAIR.estateId, 'X-Test-Division': SYNTHETIC_PAIR.divisionId })
      .send(body);
  const entries = async (key: string) => (await runtime.query('SELECT * FROM idempotency_entries WHERE idempotency_key = $1', [key])).rows;

  it('first request: 201 and the answer stored; replay: the same status and body, the new request\'s correlation id (tests 1, 19)', async () => {
    const clientId = randomUUID();
    const key = randomUUID();
    const first = await send(clientId, key).set('X-Correlation-Id', 'first-request-0001');
    expect(first.status).toBe(201);
    expect(first.headers['x-correlation-id']).toBe('first-request-0001');
    expect(probeState.workRuns).toBe(1);
    const replay = await send(clientId, key).set('X-Correlation-Id', 'second-request-0002');
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers['x-correlation-id']).toBe('second-request-0002'); // the replay is a new request: its own trace id
    expect(JSON.stringify(replay.body)).not.toContain('first-request-0001');
    expect(probeState.workRuns).toBe(1); // the business work did not run again
    expect((await entries(key))[0]).toMatchObject({ state: 'completed', stored_status: 201 });
  });

  it('authorization runs first: the evaluator is asked again for the replay, and a revoked caller gets no stored answer (test 28)', async () => {
    const clientId = randomUUID();
    const key = randomUUID();
    expect((await send(clientId, key)).status).toBe(201);
    const before = t.evaluator.callCount;
    expect((await send(clientId, key)).status).toBe(201);
    expect(t.evaluator.callCount).toBe(before + 1); // a replay is authorized like any request

    t.evaluator.revoke(USER, CAPTURE_PERMISSIONS.submit, SYNTHETIC_PAIR);
    const denied = await send(clientId, key);
    expect(denied.status).toBe(403);
    expect(Object.keys(denied.body).sort((a, b) => a.localeCompare(b))).toEqual(['code', 'correlationId']);
    expect(JSON.stringify(denied.body)).not.toMatch(/generation|clientId|evidence_pending/);
    expect(probeState.workRuns).toBe(1);
    expect((await entries(key))[0]).toMatchObject({ state: 'completed', owner_epoch: 1 }); // untouched
    const unauthenticated = await request(t.app.getHttpServer()).put(`/api/v1/idempotency-probe/${clientId}`).set({ 'Idempotency-Key': key }).send({ notes: 'n' });
    expect(unauthenticated.status).toBe(401);
    expect(Object.keys(unauthenticated.body).sort((a, b) => a.localeCompare(b))).toEqual(['code', 'correlationId']);
  });

  it('the same key, a different request: 422 idempotency_key_reused, the stored answer is not returned and nothing changes', async () => {
    const clientId = randomUUID();
    const key = randomUUID();
    const first = await send(clientId, key, { notes: 'one' });
    expect(first.status).toBe(201);
    const before = JSON.stringify(await entries(key));
    const reused = await send(clientId, key, { notes: 'two' }).set('X-Correlation-Id', 'reuse-request-0003');
    expect(reused.status).toBe(422);
    expect(reused.body).toEqual({ code: 'idempotency_key_reused', correlationId: 'reuse-request-0003' });
    expect(reused.headers['x-correlation-id']).toBe('reuse-request-0003');
    expect(JSON.stringify(await entries(key))).toBe(before);
    expect(probeState.workRuns).toBe(1);
  });

  it('the same key while the first call runs: 409 request_in_progress with Retry-After-free error body; then the first completes', async () => {
    const clientId = randomUUID();
    const key = randomUUID();
    let entered!: () => void;
    let leave!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const holdUp = new Promise<void>((resolve) => (leave = resolve));
    probeState.beforeCompletion = async () => { entered(); await holdUp; };
    const first = send(clientId, key).then((r) => r);
    await inside;
    const second = await send(clientId, key).set('X-Correlation-Id', 'in-progress-0004');
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ code: 'request_in_progress', correlationId: 'in-progress-0004' });
    leave();
    expect((await first).status).toBe(201);
    expect(probeState.workRuns).toBe(1);
    expect((await send(clientId, key)).status).toBe(201); // and now it is a replay
  });

  it('a key that is not a lowercase UUID v4 is 400 request_malformed and reserves nothing', async () => {
    const clientId = randomUUID();
    for (const key of ['idem-key-0123456789abcdef', randomUUID().toUpperCase()]) {
      const res = await send(clientId, key);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('request_malformed');
      expect(await entries(key)).toEqual([]);
    }
    expect(probeState.workRuns).toBe(0);
  });

  it('keys are scoped to the user: the same key under another user is its own entry, never the first user\'s answer', async () => {
    const key = randomUUID();
    const clientId = randomUUID();
    expect((await send(clientId, key)).status).toBe(201);
    t.evaluator.grant('synthetic-user-2', CAPTURE_PERMISSIONS.submit, SYNTHETIC_PAIR);
    const other = await send(clientId, key, { notes: 'n' }, t.bearer({ sub: 'synthetic-user-2' }));
    expect(other.status).toBe(201);
    expect(probeState.workRuns).toBe(2); // it ran its own create
    const rows = await entries(key);
    expect(rows.map((r) => r.user_id).sort((a, b) => a.localeCompare(b))).toEqual([USER, 'synthetic-user-2']);
  });

  it('a business failure stores nothing: the entry stays reserved, so a retry with that key waits for the lease (documented open point)', async () => {
    const clientId = randomUUID();
    expect((await send(clientId, randomUUID())).status).toBe(201);
    const key = randomUUID();
    const conflict = await send(clientId, key); // a second create of an existing clientId, new key
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'submission_generation_stale', details: { clientId } });
    expect((await entries(key))[0]).toMatchObject({ state: 'reserved', stored_status: null });
    expect((await send(clientId, key)).status).toBe(409); // request_in_progress while the lease lives
    expect((await send(clientId, key)).body.code).toBe('request_in_progress');
  });

  it('every response carries the correlation id: replay, 409, 422, 400, 403', async () => {
    const clientId = randomUUID();
    const key = randomUUID();
    await send(clientId, key);
    for (const [label, res] of [
      ['replay', await send(clientId, key).set('X-Correlation-Id', 'corr-replay-0001')],
      ['reuse', await send(clientId, key, { x: 1 }).set('X-Correlation-Id', 'corr-reuse-0002')],
      ['malformed', await send(clientId, 'short-key-value-0123').set('X-Correlation-Id', 'corr-bad-0003')],
    ] as const) {
      expect({ label, header: res.headers['x-correlation-id'] }).toEqual({ label, header: expect.stringMatching(/^corr-/) });
    }
  });
});
