import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import {
  type EvaluatorRequest,
  EvaluatorDeviceRevokedError,
  EvaluatorSessionInvalidError,
  EvaluatorUnauthorizedError,
} from '../../src/authorization/domain/evaluator.types';
import { KeyResolutionError, type KeyResolver } from '../../src/common/auth/key-provider';
import { ERROR_REGISTRY } from '../../src/common/errors/error-registry';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import {
  OTHER_PAIR,
  SYNTHETIC_PAIR,
  allowAnswer,
  mintToken,
} from '../support/capture-api/synthetic-identity';
import { handlerCalls } from '../support/capture-api/stub-controller';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';

/**
 * B2.1 pipeline, over real HTTP with a test-only stub controller and the synthetic Identity. The handler counter must
 * stay unchanged for every refused request: no handler code runs before authentication and authorization.
 */
const USER = 'synthetic-user-1';
const CLIENT = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301'; // v4
const CLIENT_OTHER = '9b2f6c1e-7d4a-4e5b-8c3d-1a2b3c4d5e6f';
const IMAGE = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
const KEY = 'idem-key-0123456789abcdef'; // 25 characters

const FINALIZE_HEADERS = { 'Idempotency-Key': KEY, 'X-Generation': '1', 'X-Manifest-Version': '1' };
const CORRELATION = /^[0-9a-fA-F-]{8,64}$/;

let t: CaptureTestApp;
const server = () => t.app.getHttpServer();

async function boot(options: Parameters<typeof createCaptureTestApp>[0] = {}) {
  t = await createCaptureTestApp(options);
  t.evaluator.grant(USER, CAPTURE_PERMISSIONS.submit, SYNTHETIC_PAIR);
  t.evaluator.grant(USER, CAPTURE_PERMISSIONS.readOwn, SYNTHETIC_PAIR);
  t.storedPairs.add(USER, CLIENT, SYNTHETIC_PAIR);
  // callers that hold a record but no grant (ID-03: a caller with no record at all is answered 404 before any evaluation)
  for (const who of ['nobody', 'stranger']) t.storedPairs.add(who, CLIENT, SYNTHETIC_PAIR);
  handlerCalls.count = 0;
}
const finalize = (clientId = CLIENT) =>
  request(server()).post(`/api/v1/pending-submissions/${clientId}/finalize`).set(FINALIZE_HEADERS);
const authed = (r: request.Test) => r.set('Authorization', t.bearer());

/** Sends a request with a header repeated on two lines (supertest cannot). */
function rawRequest(method: string, path: string, headers: Record<string, string | string[]>) {
  return new Promise<{ status: number; body: Record<string, unknown>; correlation?: string }>((resolve, reject) => {
    const listener = server().listen(0);
    const { port } = listener.address() as AddressInfo;
    const req = httpRequest({ port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        listener.close();
        resolve({
          status: res.statusCode ?? 0,
          body: data ? (JSON.parse(data) as Record<string, unknown>) : {},
          correlation: res.headers['x-correlation-id'] as string | undefined,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  await t?.close();
});

describe('correlation id (step 1)', () => {
  beforeEach(() => boot());

  it('echoes a valid X-Correlation-Id on success', async () => {
    const res = await authed(finalize()).set('X-Correlation-Id', 'abcd-1234-efgh').expect(201);
    expect(res.headers['x-correlation-id']).toBe('abcd-1234-efgh');
  });

  it('creates one when missing or invalid, and never reflects an invalid one', async () => {
    const missing = await authed(finalize()).expect(201);
    expect(missing.headers['x-correlation-id']).toMatch(CORRELATION);
    const bad = await authed(finalize()).set('X-Correlation-Id', 'bad value <script>').expect(201);
    expect(bad.headers['x-correlation-id']).not.toContain('script');
  });

  it.each<[string, () => request.Test, number]>([
    ['201 success', () => authed(finalize()), 201],
    ['400 request_malformed', () => request(server()).post(`/api/v1/pending-submissions/NOT-A-UUID/finalize`).set(FINALIZE_HEADERS), 400],
    ['401 no token', () => finalize(), 401],
    ['403 denied', () => finalize().set('Authorization', `Bearer ${mintToken(t.keys, { sub: 'nobody' })}`), 403],
    ['404 unknown clientId', () => authed(finalize(CLIENT_OTHER)), 404],
    ['503 identity down', () => { t.evaluator.behaviour = { kind: 'transport_error' }; return authed(finalize()); }, 503],
    ['500 handler fault', () => authed(request(server()).post(`/api/v1/pending-submissions/${CLIENT}/boom`)), 500],
  ])('is echoed on %s, in the header and in the body of an error', async (_label, send, status) => {
    const res = await send().set('X-Correlation-Id', 'trace-0001-abcd');
    expect(res.status).toBe(status);
    expect(res.headers['x-correlation-id']).toBe('trace-0001-abcd');
    if (status >= 400) expect(res.body.correlationId).toBe('trace-0001-abcd');
  });
});

describe('strict headers (step 2) and route parameters (step 3), before any authentication', () => {
  beforeEach(() => boot());

  const refusedUntouched = () => {
    expect(handlerCalls.count).toBe(0);
    expect(t.evaluator.callCount).toBe(0);
    expect(t.storedPairs.lookups).toHaveLength(0); // nothing about the record was even looked at
  };

  it.each([
    ['15 characters', 'idem-key-012345'],
    ['129 characters', 'a'.repeat(129)],
    ['a space', 'idem key 0123456789'],
    ['a plus sign', 'idem+key+0123456789'],
  ])('refuses an Idempotency-Key with %s', async (_label, value) => {
    const res = await request(server()).post(`/api/v1/pending-submissions/${CLIENT}/finalize`)
      .set({ ...FINALIZE_HEADERS, 'Idempotency-Key': value }).set('Authorization', t.bearer());
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'request_malformed', correlationId: expect.any(String) });
    refusedUntouched();
  });

  it('accepts 16 and 128 character keys', async () => {
    await authed(request(server()).post(`/api/v1/pending-submissions/${CLIENT}/finalize`).set({ ...FINALIZE_HEADERS, 'Idempotency-Key': 'a'.repeat(16) })).expect(201);
    await authed(request(server()).post(`/api/v1/pending-submissions/${CLIENT}/finalize`).set({ ...FINALIZE_HEADERS, 'Idempotency-Key': 'a'.repeat(128) })).expect(201);
  });

  it.each(['X-Generation', 'X-Manifest-Version'])('refuses a %s that is not a canonical decimal integer', async (name) => {
    for (const value of ['01', '+1', '-1', '0x1', '1.0', '1e3', '0', 'one', '9007199254740993']) {
      const res = await request(server()).post(`/api/v1/pending-submissions/${CLIENT}/finalize`)
        .set({ ...FINALIZE_HEADERS, [name]: value }).set('Authorization', t.bearer());
      expect({ value, status: res.status, code: res.body.code }).toEqual({ value, status: 400, code: 'request_malformed' });
    }
    refusedUntouched();
  });

  it('refuses a missing required header', async () => {
    for (const name of Object.keys(FINALIZE_HEADERS)) {
      const headers: Record<string, string> = { ...FINALIZE_HEADERS };
      delete headers[name];
      const res = await request(server()).post(`/api/v1/pending-submissions/${CLIENT}/finalize`).set(headers).set('Authorization', t.bearer());
      expect({ name, status: res.status }).toEqual({ name, status: 400 });
    }
    refusedUntouched();
  });

  it.each(['Idempotency-Key', 'X-Generation', 'X-Manifest-Version'])('refuses %s sent twice (two header lines, and one comma joined line)', async (name) => {
    const base: Record<string, string | string[]> = { ...FINALIZE_HEADERS, Authorization: t.bearer(), Host: 'localhost' };
    const twice = await rawRequest('POST', `/api/v1/pending-submissions/${CLIENT}/finalize`, {
      ...base,
      [name]: name === 'Idempotency-Key' ? [KEY, KEY] : ['1', '1'],
    });
    expect({ status: twice.status, code: twice.body.code }).toEqual({ status: 400, code: 'request_malformed' });
    const joined = await rawRequest('POST', `/api/v1/pending-submissions/${CLIENT}/finalize`, {
      ...base,
      [name]: name === 'Idempotency-Key' ? `${KEY}, ${KEY}` : '1, 1',
    });
    expect(joined.status).toBe(400);
    expect(twice.correlation).toMatch(CORRELATION);
    refusedUntouched();
  });

  it('does not require headers the route does not declare, and ignores stray ones', async () => {
    const res = await authed(request(server()).get(`/api/v1/pending-submissions/${CLIENT}`).set('X-Generation', 'garbage')).expect(200);
    expect(res.body.headers).toEqual({});
  });

  it('delivers the parsed values to the handler', async () => {
    const res = await authed(finalize()).expect(201);
    expect(res.body).toMatchObject({
      handled: true,
      headers: { idempotencyKey: KEY, generation: 1, manifestVersion: 1 },
      params: { clientId: CLIENT },
      pairSource: 'stored',
    });
  });

  it.each([
    ['upper case', CLIENT.toUpperCase()],
    ['version 1', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['version 7', '0190a5b0-7c3e-7a1b-8c3d-1a2b3c4d5e6f'],
    ['not a uuid', 'not-a-uuid'],
    ['too short', '3f2504e0-4f89-4d3a-9a0c'],
  ])('refuses a clientId that is %s, disclosing nothing', async (_label, value) => {
    const res = await request(server()).post(`/api/v1/pending-submissions/${value}/finalize`).set(FINALIZE_HEADERS).set('Authorization', t.bearer());
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'request_malformed', correlationId: expect.any(String) });
    refusedUntouched();
  });

  it('refuses a malformed clientImageId; a well-formed one passes', async () => {
    const path = (id: string) => `/api/v1/pending-submissions/${CLIENT}/images/${id}`;
    const bad = await request(server()).put(path(IMAGE.toUpperCase())).set(FINALIZE_HEADERS).set('Authorization', t.bearer());
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('request_malformed');
    await authed(request(server()).put(path(IMAGE)).set(FINALIZE_HEADERS)).expect(200);
  });

  it('a malformed identifier is 400 even for an unauthenticated caller (test 64: structural validity comes first)', async () => {
    const res = await request(server()).post(`/api/v1/pending-submissions/NOPE/finalize`).set(FINALIZE_HEADERS);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('request_malformed');
  });
});

describe('bearer verification (step 4)', () => {
  beforeEach(() => boot());

  it.each([
    ['no Authorization header', undefined, 'auth.token_missing'],
    ['a Basic scheme', 'Basic dXNlcjpwYXNz', 'auth.token_missing'],
    ['a token that is not a JWT', 'Bearer not-a-jwt', 'auth.token_malformed'],
  ])('%s: 401 %s', async (_label, header, code) => {
    const req = finalize();
    const res = await (header ? req.set('Authorization', header) : req);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code, correlationId: expect.any(String) });
    expect(handlerCalls.count).toBe(0);
    expect(t.evaluator.callCount).toBe(0);
  });

  it('an expired token: 401 auth.token_expired', async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const res = await finalize().set('Authorization', `Bearer ${mintToken(t.keys, { exp: past, iat: past - 60 })}`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('auth.token_expired');
  });

  it('test 47: a token signed with an unknown key id is 401 auth.token_invalid, with no internal reason', async () => {
    const res = await finalize().set('Authorization', `Bearer ${mintToken(t.keys, {}, { kid: 'unknown-key' })}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'auth.token_invalid', correlationId: expect.any(String) });
  });

  it.each([
    ['another issuer', { iss: 'someone-else' }],
    ['another audience', { aud: 'someone-else' }],
  ])('%s is 401 auth.token_invalid (issuer and audience are configured, test 66)', async (_label, claims) => {
    const res = await finalize().set('Authorization', `Bearer ${mintToken(t.keys, claims)}`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('auth.token_invalid');
  });

  it('HS256 and "none" tokens are refused (no shared secret exists)', async () => {
    const hs = mintToken(t.keys, {}, { alg: 'HS256' });
    expect((await finalize().set('Authorization', `Bearer ${hs}`)).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"sub":"x"}').toString('base64url')}.`;
    expect((await finalize().set('Authorization', `Bearer ${none}`)).status).toBe(401);
  });

  it('test 66: the verifier works without a device claim (the default token carries none)', async () => {
    await authed(finalize()).expect(201);
  });
});

describe('test 47: key lookup failures are 503, not 401', () => {
  it('a key resolver that fails answers 503 auth.unavailable with Retry-After and no internal reason', async () => {
    const failing: KeyResolver = { resolveKey: () => Promise.reject(new KeyResolutionError('identity unreachable: secret detail')) };
    await boot({ keyResolver: failing });
    const res = await authed(finalize());
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toEqual({ code: 'auth.unavailable', correlationId: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(handlerCalls.count).toBe(0);
  });

  it('a key resolver that never settles is 503 within the deadline', async () => {
    const hanging: KeyResolver = { resolveKey: () => new Promise(() => undefined) };
    await boot({ keyResolver: hanging, config: { tokenVerificationDeadlineMs: 150 } });
    const started = performance.now();
    const res = await authed(finalize());
    expect(res.status).toBe(503);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(t.evaluator.callCount).toBe(0);
  });
});

describe('authorization (step 5): decisions of the merged mapping', () => {
  beforeEach(() => boot({ config: { retryBaseDelayMs: 1 } }));

  const unchanged = () => expect(handlerCalls.count).toBe(0);
  const send = () => authed(finalize());
  const deny = (extra: object = {}) => ({
    kind: 'raw' as const,
    answer: (r: EvaluatorRequest) => ({ ...allowAnswer(r), decision: 'DENY', scopes: [], ...extra }),
  });

  it('test 46: an evaluator DENY without a reason is 403 auth.forbidden; role and scope reasons map to their codes', async () => {
    t.evaluator.behaviour = deny();
    let res = await send();
    expect([res.status, res.body.code]).toEqual([403, 'auth.forbidden']);
    t.evaluator.behaviour = deny({ denyReason: 'role' });
    res = await send();
    expect([res.status, res.body.code]).toEqual([403, 'auth.forbidden_role']);
    t.evaluator.behaviour = deny({ denyReason: 'scope' });
    res = await send();
    expect([res.status, res.body.code]).toEqual([403, 'auth.forbidden_scope']);
    unchanged();
  });

  it('a scope denial carries NO estate or division details (nor any other detail)', async () => {
    t.evaluator.behaviour = deny({ denyReason: 'scope' });
    const res = await send();
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'auth.forbidden_scope', correlationId: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toMatch(/EST-|DIV-|estate|division/i);
  });

  it('the synthetic Identity denies what is not granted (role, then scope) and never allows by default', async () => {
    const stranger = `Bearer ${mintToken(t.keys, { sub: 'stranger' })}`;
    const res = await finalize().set('Authorization', stranger);
    expect([res.status, res.body.code]).toEqual([403, 'auth.forbidden_role']);
    t.storedPairs.add(USER, CLIENT_OTHER, OTHER_PAIR); // a stored pair the user holds no grant for
    const scope = await authed(finalize(CLIENT_OTHER));
    expect([scope.status, scope.body.code]).toEqual([403, 'auth.forbidden_scope']);
    unchanged();
  });

  it.each([
    ['test 31: 200 with no decision', (r: never) => { const a = allowAnswer(r) as Record<string, unknown>; delete a.decision; return a; }],
    ['an unknown decision', (r: never) => ({ ...allowAnswer(r), decision: 'MAYBE' })],
    ['a malformed answer', () => 'not an object'],
    ['test 44: an ALLOW for another permission', (r: never) => ({ ...allowAnswer(r), permission: 'capture.other' })],
    ['test 44: an ALLOW for another estate and division pair', (r: { estateId: string; divisionId: string }) => ({ ...allowAnswer(r as never), scopes: [{ estateId: 'EST-999999', divisionId: r.divisionId }] })],
    ['an ALLOW for another subject', (r: never) => ({ ...allowAnswer(r), subject: 'someone-else' })],
    ['an ALLOW for another correlation id', (r: never) => ({ ...allowAnswer(r), correlationId: 'other-correlation' })],
  ])('%s fails closed: 503 auth.unavailable, nothing changes', async (_label, answer) => {
    t.evaluator.behaviour = { kind: 'raw', answer: answer as never };
    const res = await send();
    expect([res.status, res.body.code, res.headers['retry-after']]).toEqual([503, 'auth.unavailable', '5']);
    unchanged();
  });

  it('test 37: an ended session is 401 auth.session_invalid, a revoked device 403 auth.device_revoked, no retry', async () => {
    t.evaluator.behaviour = { kind: 'throw', error: new EvaluatorSessionInvalidError() };
    let res = await send();
    expect([res.status, res.body.code, t.evaluator.callCount]).toEqual([401, 'auth.session_invalid', 1]);
    t.evaluator.behaviour = { kind: 'throw', error: new EvaluatorDeviceRevokedError() };
    res = await send();
    expect([res.status, res.body.code, t.evaluator.callCount]).toEqual([403, 'auth.device_revoked', 2]);
    unchanged();
  });

  it('test 57: Identity rejecting a stale bearer is 401 and is NOT retried (one evaluator call)', async () => {
    t.evaluator.behaviour = { kind: 'throw', error: new EvaluatorUnauthorizedError() };
    const res = await send();
    expect([res.status, res.body.code, t.evaluator.callCount]).toEqual([401, 'auth.token_invalid', 1]);
    unchanged();
  });

  it('test 9: Identity down (transport errors) is 503 with Retry-After 5, after exactly the allowed 3 calls', async () => {
    t.evaluator.behaviour = { kind: 'transport_error' };
    const res = await send();
    expect([res.status, res.headers['retry-after'], t.evaluator.callCount]).toEqual([503, '5', 3]);
    unchanged();
  });

  it('a stale authorization result is re-evaluated once, inside the budget (2 calls) and then accepted', async () => {
    let n = 0;
    t.evaluator.behaviour = { kind: 'raw', answer: (r) => allowAnswer(r, { evaluatedAtOffsetMs: n++ === 0 ? -10_000 : 0 }) };
    const res = await send();
    expect([res.status, t.evaluator.callCount]).toEqual([201, 2]);
    expect(res.body.evaluatorCalls).toBe(2);
  });

  it('test 59 (age overruns): results that stay stale exhaust the budget: 503 with Retry-After 5, at most 3 calls', async () => {
    t.evaluator.behaviour = { kind: 'raw', answer: (r) => allowAnswer(r, { evaluatedAtOffsetMs: -10_000 }) };
    let res = await send();
    expect([res.status, res.headers['retry-after']]).toEqual([503, '5']);
    expect(t.evaluator.callCount).toBeLessThanOrEqual(3);
    unchanged();
  });

  it('test 58 (pipeline part): one authorization is evaluated once; a version change is only visible to a second authorize() of the same session (before the commit, later slices)', async () => {
    t.evaluator.behaviour = { kind: 'raw', answer: (r) => allowAnswer(r, { authorizationVersion: 7 }) };
    const res = await send();
    expect([res.status, t.evaluator.callCount]).toEqual([201, 1]);
  });

  it('the pair evaluated is the stored pair, even when the caller requests another (no caller-chosen scope)', async () => {
    await authed(request(server()).put(`/api/v1/pending-submissions/${CLIENT}`).set({ 'Idempotency-Key': KEY, 'X-Test-Estate': 'EST-777777', 'X-Test-Division': 'DIV-777777' })).expect(200);
    expect(t.evaluator.requests[0]).toMatchObject({ estateId: SYNTHETIC_PAIR.estateId, divisionId: SYNTHETIC_PAIR.divisionId, permission: CAPTURE_PERMISSIONS.submit, subject: USER });
  });

  it('with no stored record the requested pair is evaluated (create)', async () => {
    t.evaluator.grant(USER, CAPTURE_PERMISSIONS.submit, OTHER_PAIR);
    const res = await authed(request(server()).put(`/api/v1/pending-submissions/${CLIENT_OTHER}`).set({ 'Idempotency-Key': KEY, 'X-Test-Estate': OTHER_PAIR.estateId, 'X-Test-Division': OTHER_PAIR.divisionId })).expect(200);
    expect(res.body.pairSource).toBe('requested');
    expect(t.evaluator.requests[0]).toMatchObject(OTHER_PAIR);
  });

  it('the correlation id of the request reaches the evaluator', async () => {
    await send().set('X-Correlation-Id', 'trace-for-identity').expect(201);
    expect(t.evaluator.requests[0].correlationId).toBe('trace-for-identity');
  });
});

describe('ID-03: an unknown clientId fails closed with no inferred authorization context', () => {
  beforeEach(() => boot());

  it('stored_only route: 404 not_found, and the evaluator is never called (no guessed or empty pair)', async () => {
    const res = await authed(finalize(CLIENT_OTHER));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', correlationId: expect.any(String) });
    expect(t.evaluator.callCount).toBe(0);
    expect(handlerCalls.count).toBe(0);
  });

  it("another user's clientId answers exactly like an unknown one (test 43)", async () => {
    t.storedPairs.add('someone-else', CLIENT_OTHER, SYNTHETIC_PAIR);
    const other = await authed(finalize(CLIENT_OTHER));
    const unknown = await authed(finalize('7c9e6679-7425-40de-944b-e07fc1f90ae7'));
    expect(other.status).toBe(404);
    expect({ ...other.body, correlationId: 'x' }).toEqual({ ...unknown.body, correlationId: 'x' });
    expect(t.evaluator.callCount).toBe(0);
  });

  it('a create with no stored record and no requested pair is 404 with no evaluator call', async () => {
    const res = await authed(request(server()).put(`/api/v1/pending-submissions/${CLIENT_OTHER}`).set({ 'Idempotency-Key': KEY }));
    expect([res.status, res.body.code, t.evaluator.callCount]).toEqual([404, 'not_found', 0]);
  });

  it('the 404 comes only after the bearer is verified: no token is a 401 whether the record exists or not', async () => {
    const known = await finalize();
    const unknown = await finalize(CLIENT_OTHER);
    expect([known.status, unknown.status]).toEqual([401, 401]);
    expect(known.body.code).toBe(unknown.body.code);
    expect(t.storedPairs.lookups).toHaveLength(0);
  });
});

describe('nothing is disclosed before authentication and authorization (tests 8, 60, 64)', () => {
  beforeEach(() => boot());

  it('refusals carry only code and correlationId: no state, evidence, generation or existence', async () => {
    const responses = [
      await finalize(), // 401
      await finalize().set('Authorization', `Bearer ${mintToken(t.keys, { sub: 'nobody' })}`), // 403
      await authed(finalize(CLIENT_OTHER)), // 404
      await request(server()).post('/api/v1/pending-submissions/x/finalize').set(FINALIZE_HEADERS), // 400
    ];
    for (const res of responses) {
      expect(Object.keys(res.body).sort((a, b) => a.localeCompare(b))).toEqual(['code', 'correlationId']);
      expect(JSON.stringify(res.body)).not.toMatch(/generation|manifest|evidence_pending|finalized|image|observation/i);
    }
    expect(handlerCalls.count).toBe(0);
  });

  it('a denied caller gets the same 403 whether or not the record exists for them, and the handler never runs', async () => {
    t.storedPairs.add('nobody', CLIENT, SYNTHETIC_PAIR);
    const denied = await finalize().set('Authorization', `Bearer ${mintToken(t.keys, { sub: 'nobody' })}`);
    expect([denied.status, denied.body.code]).toEqual([403, 'auth.forbidden_role']);
    expect(handlerCalls.count).toBe(0);
  });

  it('test 64: a well-formed clientId for an unauthorized caller reveals no record', async () => {
    const res = await finalize().set('Authorization', `Bearer ${mintToken(t.keys, { sub: 'nobody' })}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'auth.forbidden_role', correlationId: expect.any(String) });
  });

  it('test 63 (pipeline part): the evaluator is called after the stored-pair read and before the handler; the pipeline itself touches no database', async () => {
    const order: string[] = [];
    const lookup = t.storedPairs.resolve.bind(t.storedPairs);
    t.storedPairs.resolve = async (q) => {
      order.push('lookup');
      return lookup(q);
    };
    const original = t.evaluator.evaluate.bind(t.evaluator);
    t.evaluator.evaluate = async (r, s) => {
      order.push('evaluate');
      return original(r, s);
    };
    await authed(finalize()).expect(201);
    order.push('handler-done');
    expect(order).toEqual(['lookup', 'evaluate', 'handler-done']);
  });

  it('an unexpected fault in a handler is 500 internal_error without any internals', async () => {
    const res = await authed(request(server()).post(`/api/v1/pending-submissions/${CLIENT}/boom`));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'internal_error', correlationId: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toMatch(/SELECT|stack|internal_table/);
  });

  it('test 50 (pipeline part): every code the pipeline answers has the registry status', async () => {
    const seen = new Map<string, number>();
    const note = (res: request.Response) => seen.set(res.body.code as string, res.status);
    note(await request(server()).post('/api/v1/pending-submissions/x/finalize').set(FINALIZE_HEADERS));
    note(await finalize());
    note(await finalize().set('Authorization', 'Bearer x.y.z'));
    note(await finalize().set('Authorization', `Bearer ${mintToken(t.keys, { sub: 'nobody' })}`));
    note(await authed(finalize(CLIENT_OTHER)));
    t.evaluator.behaviour = { kind: 'transport_error' };
    note(await authed(finalize()));
    expect(seen.size).toBeGreaterThanOrEqual(5);
    for (const [code, status] of seen) expect(ERROR_REGISTRY[code as keyof typeof ERROR_REGISTRY]).toBe(status);
  });
});

describe('overall authorization deadline at the pipeline boundary (fail closed)', () => {
  const budget = (retryBudgetMs: number) => ({ maxAuthorizationAgeMs: 3000, retryBudgetMs, maxEvaluatorCalls: 3 });

  it('an evaluator that never settles gives 503 within the deadline, and Retry-After', async () => {
    await boot({ config: { authorization: budget(200) } });
    t.evaluator.behaviour = { kind: 'hang' };
    const started = performance.now();
    const res = await authed(finalize());
    const elapsed = performance.now() - started;
    expect([res.status, res.body.code, res.headers['retry-after']]).toEqual([503, 'auth.unavailable', '5']);
    expect(elapsed).toBeLessThan(1500);
    expect(t.evaluator.callCount).toBe(1); // no retry of a call that never answered
    expect(handlerCalls.count).toBe(0);
  });

  it("the boundary alone holds even when the orchestrator's own scheduler never fires; the abandoned call is told to stop", async () => {
    let scheduled = 0;
    await boot({
      config: { authorization: budget(200) },
      runtime: {
        // timer 1 is the token verification deadline, timer 2 the authorization boundary: both real; every later one (the orchestrator's) never fires
        scheduler: {
          schedule(callback, delayMs) {
            scheduled += 1;
            if (scheduled > 2) return () => undefined;
            const timer = setTimeout(callback, delayMs);
            return () => clearTimeout(timer);
          },
        },
      },
    });
    t.evaluator.behaviour = { kind: 'hang' };
    const started = performance.now();
    const res = await authed(finalize());
    expect([res.status, res.body.code]).toEqual([503, 'auth.unavailable']);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(t.evaluator.signals[0]?.aborted).toBe(true); // cleanup: the in-flight call was aborted
    expect(t.evaluator.callCount).toBe(1);
  });

  it('an answer that arrives after the deadline is ignored (no allow, no unhandled rejection)', async () => {
    await boot({ config: { authorization: budget(150) } });
    let late: (() => void) | undefined;
    t.evaluator.behaviour = {
      kind: 'raw',
      answer: (r) => new Promise((resolve) => { late = () => resolve(allowAnswer(r)); }) as never,
    };
    const res = await authed(finalize());
    expect(res.status).toBe(503);
    late?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handlerCalls.count).toBe(0);
  });

  it('the retry budget is respected: failed calls plus waits never outlast it', async () => {
    await boot({ config: { retryBaseDelayMs: 40, authorization: budget(300) } });
    t.evaluator.behaviour = { kind: 'transport_error' };
    const started = performance.now();
    const res = await authed(finalize());
    expect(res.status).toBe(503);
    expect(performance.now() - started).toBeLessThan(300 + 400);
    expect(t.evaluator.callCount).toBeLessThanOrEqual(3);
  });
});
