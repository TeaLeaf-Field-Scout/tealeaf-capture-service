import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Pool } from 'pg';
import { startDevHarness, type RunningDevHarness } from '../dev-harness/capture-dev-main';
import { DevHarnessRefused } from '../dev-harness/dev-gates';
import { DEV_USERS } from '../dev-harness/dev-identity';
import { runSmoke, syntheticJpeg } from '../dev-harness/smoke';
import { TEST_DB, openPool, requireEnv } from './support/capture-db';

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;
jest.setTimeout(90_000);

/**
 * B2.D: the development-only entrypoint, started the way a developer starts it (explicit flag, loopback socket, the
 * runtime role on the scratch database capture_test_db, synthetic Identity, temporary-folder storage) and driven over
 * real HTTP. capture_db is never touched. Synthetic data only.
 */
suite('Capture B2.D development harness (capture_test_db)', () => {
  let runtime: Pool;
  let h: RunningDevHarness;
  const env = (): NodeJS.ProcessEnv => ({
    ...process.env,
    NODE_ENV: 'test',
    CAPTURE_DEV_HARNESS: '1',
    CAPTURE_DEV_DB_VAR: 'TEST_DATABASE_URL',
    CAPTURE_DEV_PORT: '0',
  });

  beforeAll(async () => {
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
    h = await startDevHarness(env(), { quiet: true });
  });
  afterAll(async () => {
    await h?.close();
    await runtime?.query(`DELETE FROM pending_submissions WHERE user_id LIKE 'dev-user-%' AND state <> 'finalized'`);
    await runtime?.end();
  });

  const user1 = DEV_USERS[0];
  const user2 = DEV_USERS[1];
  const json = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, base = h.baseUrl) =>
    fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => ({
      status: r.status,
      body: (await r.json().catch(() => ({}))) as Record<string, any>,
      headers: r.headers,
    }));
  const tokenOf = async (user: string, expiresInSeconds?: number, base = h.baseUrl) => {
    const res = await json('POST', '/dev/token', { user, ...(expiresInSeconds ? { expiresInSeconds } : {}) }, {}, base);
    expect(res.status).toBe(200);
    return res.body as { accessToken: string; estateId: string; divisionId: string; expiresAt: string };
  };
  const manifest = (bytes: Buffer, clientImageId = randomUUID()) => ({
    clientImageId, contentType: 'image/jpeg', sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const createBody = (pair: { estateId: string; divisionId: string }, images: unknown[]) => ({
    estateId: pair.estateId,
    divisionId: pair.divisionId,
    capturedAt: '2026-12-20T16:41:05+05:30',
    location: { lat: 6.9271, lng: 79.8612, accuracyMeters: 8.5, source: 'device' },
    catalogVersion: 'dev-catalog', suspectedDiseaseId: 'dev-disease', symptomIds: [], severity: 'dev-severity', images,
  });
  const authed = (t: { accessToken: string }, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${t.accessToken}`, ...extra });
  /** create one submission and return what an upload needs */
  const created = async (user = user1.subject, bytes = syntheticJpeg(2048)) => {
    const t = await tokenOf(user);
    const image = manifest(bytes);
    const clientId = randomUUID();
    const res = await json('PUT', `/api/v1/pending-submissions/${clientId}`, createBody(t, [image]), authed(t, { 'Idempotency-Key': randomUUID() }));
    expect(res.status).toBe(201);
    return { t, clientId, image, bytes };
  };
  const upload = (c: { t: { accessToken: string }; clientId: string; image: { clientImageId: string } }, body: Buffer, contentType = 'image/jpeg') =>
    fetch(`${h.baseUrl}/api/v1/pending-submissions/${c.clientId}/images/${c.image.clientImageId}`, {
      method: 'PUT',
      headers: { ...authed(c.t), 'Content-Type': contentType, 'Idempotency-Key': randomUUID(), 'X-Generation': '1', 'X-Manifest-Version': '1' },
      body: body as unknown as BodyInit,
    }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> }));

  // ---- start-up gates, over the real function ---------------------------------------------------------------

  it('refuses to start without the flag, in production, and on a non-loopback bind (nothing is opened)', async () => {
    await expect(startDevHarness({ ...env(), CAPTURE_DEV_HARNESS: undefined }, { quiet: true })).rejects.toBeInstanceOf(DevHarnessRefused);
    await expect(startDevHarness({ ...env(), NODE_ENV: 'production' }, { quiet: true })).rejects.toBeInstanceOf(DevHarnessRefused);
    await expect(startDevHarness({ ...env(), CAPTURE_DEV_HOST: '0.0.0.0' }, { quiet: true })).rejects.toBeInstanceOf(DevHarnessRefused);
  });

  it('listens on 127.0.0.1 only: the address is loopback and a non-loopback address of this machine is refused', async () => {
    const address = h.app.getHttpServer().address() as net.AddressInfo;
    expect(address.address).toBe('127.0.0.1');
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!lan) return; // no other interface on this machine: nothing to probe
    const result = await new Promise<string>((resolve) => {
      const socket = net.connect({ host: lan.address, port: h.port, timeout: 2000 });
      socket.once('connect', () => { socket.destroy(); resolve('connected'); });
      socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });
      socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    });
    expect(result).not.toBe('connected');
  });

  // ---- the token endpoint ------------------------------------------------------------------------------------

  describe('POST /dev/token', () => {
    it('issues a bearer token with the user, device and uuid pair; the harness lists its users', async () => {
      const res = await json('POST', '/dev/token', { user: user1.subject });
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['accessToken', 'deviceId', 'divisionId', 'estateId', 'expiresAt', 'subject', 'tokenType']);
      expect(res.body).toMatchObject({ tokenType: 'Bearer', subject: user1.subject, deviceId: user1.deviceId, estateId: user1.estateId, divisionId: user1.divisionId });
      const ping = await json('GET', '/dev/ping');
      expect(ping.body.harness).toBe('DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY');
      expect(ping.body.users.map((u: { subject: string }) => u.subject)).toEqual(DEV_USERS.map((u) => u.subject));
    });
    it('validates its input: unknown user 404, a bad body or expiry 400', async () => {
      expect((await json('POST', '/dev/token', { user: 'nobody' })).status).toBe(404);
      expect((await json('POST', '/dev/token', {})).status).toBe(400);
      expect((await json('POST', '/dev/token', { user: user1.subject, expiresInSeconds: 0 })).status).toBe(400);
      expect((await json('POST', '/dev/token', { user: user1.subject, expiresInSeconds: 99_999 })).status).toBe(400);
      expect((await json('POST', '/dev/token', { user: user1.subject, expiresInSeconds: 1.5 })).status).toBe(400);
    });
    it('exists only in the harness: the Capture routes are under /api/v1 and /dev is not one of them', async () => {
      expect((await json('GET', '/api/v1/dev/token')).status).toBe(404);
    });
  });

  // ---- token lifecycle and scenarios -------------------------------------------------------------------------

  describe('token lifecycle and scenarios', () => {
    it('a token expires: 401 auth.token_expired', async () => {
      const c = await created();
      const short = await tokenOf(user1.subject, 1);
      expect((await json('GET', `/api/v1/pending-submissions/${c.clientId}`, undefined, authed(short))).status).toBe(200);
      await new Promise((r) => setTimeout(r, 2200));
      const res = await json('GET', `/api/v1/pending-submissions/${c.clientId}`, undefined, authed(short));
      expect([res.status, res.body.code]).toEqual([401, 'auth.token_expired']);
    });
    it('no token and a garbage token are 401', async () => {
      const c = await created();
      const none = await json('GET', `/api/v1/pending-submissions/${c.clientId}`);
      const junk = await json('GET', `/api/v1/pending-submissions/${c.clientId}`, undefined, { Authorization: 'Bearer junk' });
      expect([none.status, junk.status]).toEqual([401, 401]);
    });
    it('a token of ANOTHER harness run is rejected (the key pair lives in memory, one per process)', async () => {
      const other = await startDevHarness(env(), { quiet: true });
      try {
        const foreign = await tokenOf(user1.subject, undefined, other.baseUrl);
        const c = await created();
        const res = await json('GET', `/api/v1/pending-submissions/${c.clientId}`, undefined, authed(foreign));
        expect([res.status, res.body.code]).toEqual([401, 'auth.token_invalid']);
      } finally {
        await other.close();
      }
    });
    it('the session-ended user is 401 auth.session_invalid and the revoked-device user 403 auth.device_revoked', async () => {
      const ended = DEV_USERS.find((u) => u.scenario === 'session_invalid') as (typeof DEV_USERS)[number];
      const revoked = DEV_USERS.find((u) => u.scenario === 'device_revoked') as (typeof DEV_USERS)[number];
      const clientId = randomUUID();
      const bytes = syntheticJpeg(1024);
      for (const [u, status, code] of [[ended, 401, 'auth.session_invalid'], [revoked, 403, 'auth.device_revoked']] as const) {
        const t = await tokenOf(u.subject);
        const res = await json('PUT', `/api/v1/pending-submissions/${clientId}`, createBody(t, [manifest(bytes)]), authed(t, { 'Idempotency-Key': randomUUID() }));
        expect([res.status, res.body.code]).toEqual([status, code]);
        expect(Object.keys(res.body).sort((a, c) => a.localeCompare(c))).toEqual(['code', 'correlationId']);
      }
    });
    it('ALLOW only for the user\'s own pair: another user\'s pair is 403 and creates nothing; an unknown pair fails closed', async () => {
      const t = await tokenOf(user1.subject);
      const clientId = randomUUID();
      const bytes = syntheticJpeg(1024);
      const foreignPair = await json('PUT', `/api/v1/pending-submissions/${clientId}`, createBody(user2, [manifest(bytes)]), authed(t, { 'Idempotency-Key': randomUUID() }));
      expect(foreignPair.status).toBe(403);
      expect(JSON.stringify(foreignPair.body)).not.toContain(user2.estateId);
      const unknown = await json('PUT', `/api/v1/pending-submissions/${randomUUID()}`, createBody({ estateId: randomUUID(), divisionId: randomUUID() }, [manifest(bytes)]), authed(t, { 'Idempotency-Key': randomUUID() }));
      expect(unknown.status).toBe(403);
      const rows = await runtime.query('SELECT 1 FROM capture_generation_fence WHERE client_id = $1', [clientId]);
      expect(rows.rowCount).toBe(0);
    });
    it('another user cannot see a clientId: the identical 404 not_found', async () => {
      const c = await created();
      const t2 = await tokenOf(user2.subject);
      const foreign = await json('GET', `/api/v1/pending-submissions/${c.clientId}`, undefined, authed(t2));
      const unknown = await json('GET', `/api/v1/pending-submissions/${randomUUID()}`, undefined, authed(t2));
      expect([foreign.status, foreign.body.code, unknown.status, unknown.body.code]).toEqual([404, 'not_found', 404, 'not_found']);
    });
  });

  // ---- the whole stack over a real socket --------------------------------------------------------------------

  describe('the whole HTTP flow', () => {
    it('create -> upload -> finalize -> receipt passes every smoke step, and prints no token', async () => {
      const lines: string[] = [];
      const steps = await runSmoke(h.baseUrl, user1.subject, (line) => lines.push(line));
      expect(steps.map((s) => [s.name, s.pass])).toEqual([['token', true], ['create', true], ['upload', true], ['finalize', true], ['receipt', true]]);
      expect(lines.every((l) => /^(PASS|FAIL)  /.test(l))).toBe(true);
      expect(lines.join('\n')).not.toMatch(/eyJ|Bearer|accessToken/);
    });
    it('the smoke script reports FAIL for a step that fails (a revoked device) and stops', async () => {
      const lines: string[] = [];
      const steps = await runSmoke(h.baseUrl, 'dev-user-device-revoked', (l) => lines.push(l));
      expect(steps.map((s) => [s.name, s.pass])).toEqual([['token', true], ['create', false]]);
      expect(lines[1]).toMatch(/^FAIL  create/);
    });
    it('a raw image/jpeg body of 3 MiB goes through the whole stack to the temporary folder (no JSON parser in the way)', async () => {
      const bytes = syntheticJpeg(3 * 1024 * 1024);
      const c = await created(user1.subject, bytes);
      const before = readdirSync(h.storageFolder).length;
      const res = await upload(c, bytes);
      expect([res.status, res.body.status, res.body.sizeBytes]).toEqual([200, 'validated', bytes.length]);
      const files = readdirSync(h.storageFolder);
      expect(files.length).toBe(before + 1);
    });
    it('the size limit is 15 MiB: exactly 15 MiB is accepted, one byte more is 413 and nothing is stored', async () => {
      const limit = 15 * 1024 * 1024;
      const exact = syntheticJpeg(limit);
      const c = await created(user1.subject, exact);
      expect((await upload(c, exact)).status).toBe(200);
      const over = syntheticJpeg(limit + 1);
      const d = await created(user1.subject, over);
      const before = readdirSync(h.storageFolder).length;
      const res = await upload(d, over);
      expect([res.status, res.body.code]).toEqual([413, 'payload_too_large']);
      expect(readdirSync(h.storageFolder).length).toBe(before);
    });
    it('application/octet-stream is 415 (B2.7 allow-list: image/jpeg only)', async () => {
      const c = await created();
      const res = await upload(c, c.bytes, 'application/octet-stream');
      expect([res.status, res.body.code]).toEqual([415, 'unsupported_media_type']);
    });
    it('a JSON body above the hardening limit is still refused on a Capture route (413)', async () => {
      const t = await tokenOf(user1.subject);
      const res = await json('PUT', `/api/v1/pending-submissions/${randomUUID()}`, { pad: 'x'.repeat(300_000) }, authed(t, { 'Idempotency-Key': randomUUID() }));
      expect(res.status).toBe(413);
    });
  });

  // ---- teardown ----------------------------------------------------------------------------------------------

  it('close() stops the server and deletes the temporary storage folder; closing twice is harmless', async () => {
    const second = await startDevHarness(env(), { quiet: true });
    const smoke = await runSmoke(second.baseUrl, user1.subject, () => undefined);
    expect(smoke.every((s) => s.pass)).toBe(true);
    expect(existsSync(second.storageFolder)).toBe(true);
    expect(readdirSync(second.storageFolder).length).toBe(1); // the uploaded synthetic photo
    await second.close();
    await second.close();
    expect(existsSync(second.storageFolder)).toBe(false);
    await expect(fetch(`${second.baseUrl}/dev/ping`)).rejects.toBeDefined();
  });
});
