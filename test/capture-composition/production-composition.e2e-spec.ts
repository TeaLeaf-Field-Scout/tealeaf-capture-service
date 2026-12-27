// FIRST import: sets CAPTURE_API_ENABLED=true in the real process environment before the isolated root module is built.
import './enable-capture-env';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from './../../src/app.module';
import { createIsolatedRootModule } from './isolated-root-module';
import {
  CAPTURE_AUTHORIZATION_EVALUATOR,
  CAPTURE_STORED_PAIR_RESOLVER,
} from './../../src/capture-api/capture-api.tokens';
import { IDENTITY_KEY_RESOLVER } from './../../src/capture-composition/capture-composition.tokens';
import { markReal } from './../../src/capture-composition/port-brand';
import { correlationIdMiddleware } from './../../src/common/correlation-id/correlation-id.middleware';
import { applyApiPrefix } from './../../src/common/http/api-prefix';
import { setupSwagger } from './../../src/common/http/swagger';
import {
  SYNTHETIC_AUDIENCE,
  SYNTHETIC_ISSUER,
  SYNTHETIC_PAIR,
  SyntheticIdentityEvaluator,
  SyntheticStoredPairs,
  mintToken,
  syntheticKeys,
} from './../support/capture-api/synthetic-identity';

// The production composition mounted in an ISOLATED test application (flag on), with the placeholders that exist today.
// The deployed AppModule does not register it. No database is used (the pg pool is lazy and every request here ends before a query) and nothing is fetched.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301';
const USER = 'synthetic-user-1';
const RECEIPT = `/api/v1/pending-submissions/${CLIENT}`;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Structurally valid RS256 token with an arbitrary signature: it reaches the key resolver and nothing else. */
const forgedToken = (): string => {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: SYNTHETIC_ISSUER, aud: SYNTHETIC_AUDIENCE, sub: USER, exp: now + 600, iat: now - 5 };
  return `${b64({ alg: 'RS256', typ: 'JWT', kid: 'any-key' })}.${b64(body)}.${'A'.repeat(342)}`;
};

async function build(configure?: (builder: TestingModuleBuilder) => void): Promise<NestExpressApplication> {
  const builder = Test.createTestingModule({ imports: [createIsolatedRootModule()] });
  configure?.(builder);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  app.use(correlationIdMiddleware); // as main.ts (the Capture module applies it a second time: idempotent)
  applyApiPrefix(app);
  setupSwagger(app, true);
  await app.init();
  return app;
}

/** The number of X-Correlation-Id headers the server really sent. */
const correlationHeaderCount = (res: request.Response): number =>
  (res as unknown as { res: { rawHeaders: string[] } }).res.rawHeaders.filter(
    (h, i) => i % 2 === 0 && h.toLowerCase() === 'x-correlation-id',
  ).length;

function expectOneCorrelationId(res: request.Response, expected?: string): void {
  expect(correlationHeaderCount(res)).toBe(1);
  const id = res.headers['x-correlation-id'];
  expect(id).toMatch(expected ? /./ : UUID);
  if (expected) expect(id).toBe(expected);
}

describe('production composition mounted in AppModule (flag on, placeholders)', () => {
  let app: NestExpressApplication;
  beforeAll(async () => {
    app = await build();
  });
  afterAll(async () => {
    await app.close();
  });

  it('the environment of this file is as the helper set it, and the issuer and audience match the test identity', () => {
    expect(process.env.CAPTURE_API_ENABLED).toBe('true');
    expect(process.env.IDENTITY_TOKEN_ISSUER).toBe(SYNTHETIC_ISSUER);
    expect(process.env.IDENTITY_TOKEN_AUDIENCE).toBe(SYNTHETIC_AUDIENCE);
  });

  it('401 without a token, with one correlation id', async () => {
    const res = await request(app.getHttpServer()).get(RECEIPT);
    expect(res.status).toBe(401);
    expectOneCorrelationId(res);
    expect((res.body as { correlationId?: string }).correlationId).toBe(res.headers['x-correlation-id']);
  });

  it('503 auth.unavailable with Retry-After for a structurally valid token and the placeholder key resolver', async () => {
    const res = await request(app.getHttpServer()).get(RECEIPT).set('Authorization', `Bearer ${forgedToken()}`);
    expect(res.status).toBe(503);
    expect((res.body as { code?: string }).code).toBe('auth.unavailable');
    expect(res.headers['retry-after']).toBeDefined();
    expectOneCorrelationId(res);
  });

  it('a client-supplied correlation id is kept, once, on every kind of response', async () => {
    const id = 'client-id_12345';
    const server = app.getHttpServer();
    for (const res of [
      await request(server).get(RECEIPT).set('X-Correlation-Id', id),
      await request(server).get(RECEIPT).set('X-Correlation-Id', id).set('Authorization', `Bearer ${forgedToken()}`),
      await request(server).get('/api/v1/health/live').set('X-Correlation-Id', id),
      await request(server).get('/api/v1/api/v1/pending-submissions/c1').set('X-Correlation-Id', id),
    ]) {
      expectOneCorrelationId(res, id);
    }
  });

  it('the prefix is applied once: /api/v1/pending-submissions/... answers and /api/v1/api/v1/... is 404 (with one id)', async () => {
    const server = app.getHttpServer();
    const answers = await request(server).get('/api/v1/pending-submissions/c1');
    expect(answers.status).not.toBe(404);
    expectOneCorrelationId(answers);
    const doubled = await request(server).get('/api/v1/api/v1/pending-submissions/c1');
    expect(doubled.status).toBe(404);
    expectOneCorrelationId(doubled);
    expect((await request(server).get('/pending-submissions/c1')).status).toBe(404);
  });

  it('the existing application is unchanged: health is 200 and an unknown path is 404, each with one id', async () => {
    const live = await request(app.getHttpServer()).get('/api/v1/health/live');
    expect(live.status).toBe(200);
    expectOneCorrelationId(live);
    const unknown = await request(app.getHttpServer()).get('/api/v1/nothing-here');
    expect(unknown.status).toBe(404);
    expectOneCorrelationId(unknown);
  });

  it('placeholder storage and Identity: route 3 stays mounted and protected (401 without a token, never 404)', async () => {
    const res = await request(app.getHttpServer()).put(`${RECEIPT}/images/6ba7b810-9dad-41d1-80b4-00c04fd430c8`);
    expect(res.status).not.toBe(404);
    expect([400, 401]).toContain(res.status);
    expectOneCorrelationId(res);
  });

  it('the DEPLOYED AppModule ignores the flag: even with it on, it has no Capture routes', async () => {
    const deployed = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const deployedApp = deployed.createNestApplication<NestExpressApplication>();
    deployedApp.use(correlationIdMiddleware);
    applyApiPrefix(deployedApp);
    await deployedApp.init();
    try {
      const res = await request(deployedApp.getHttpServer()).get('/api/v1/pending-submissions/c1');
      expect(res.status).toBe(404);
      await request(deployedApp.getHttpServer()).get('/api/v1/health/live').expect(200);
    } finally {
      await deployedApp.close();
    }
  });

  it('/api/docs-json still lists the health paths only', async () => {
    const res = await request(app.getHttpServer()).get('/api/docs-json').expect(200);
    const paths = Object.keys((res.body as { paths: Record<string, unknown> }).paths).sort();
    expect(paths).toEqual(['/api/v1/health/live', '/api/v1/health/ready']);
  });
});

describe('production composition with test-only overrides (keys, stored pair, evaluator)', () => {
  const keys = syntheticKeys();
  const storedPairs = new SyntheticStoredPairs().add(USER, CLIENT, SYNTHETIC_PAIR);
  const withTestIdentity = (builder: TestingModuleBuilder) => {
    builder.overrideProvider(IDENTITY_KEY_RESOLVER).useValue(markReal(keys.keyResolver));
    builder.overrideProvider(CAPTURE_STORED_PAIR_RESOLVER).useValue(storedPairs);
  };

  it('403 when the evaluator denies (a real RS256 token from test-only keys, the evaluator replaced)', async () => {
    const evaluator = new SyntheticIdentityEvaluator(); // no grants: DENY
    const app = await build((builder) => {
      withTestIdentity(builder);
      builder.overrideProvider(CAPTURE_AUTHORIZATION_EVALUATOR).useValue(evaluator);
    });
    try {
      const res = await request(app.getHttpServer()).get(RECEIPT).set('Authorization', `Bearer ${mintToken(keys)}`);
      expect(res.status).toBe(403);
      expectOneCorrelationId(res);
      expect(evaluator.callCount).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('503 auth.unavailable when the evaluator is the placeholder (transport error), within a bounded time', async () => {
    const app = await build(withTestIdentity);
    try {
      const started = Date.now();
      const res = await request(app.getHttpServer()).get(RECEIPT).set('Authorization', `Bearer ${mintToken(keys)}`);
      const elapsedMs = Date.now() - started;
      expect(res.status).toBe(503);
      expect((res.body as { code?: string }).code).toBe('auth.unavailable');
      expect(res.headers['retry-after']).toBeDefined();
      expectOneCorrelationId(res);
      expect(elapsedMs).toBeLessThan(5000);
    } finally {
      await app.close();
    }
  });

  it('a replacement key resolver without a brand is rejected at startup', async () => {
    // A fresh resolver: the one in `keys` was marked by the tests above (a brand stays with the object).
    const unmarked = syntheticKeys().keyResolver;
    await expect(
      build((builder) => {
        builder.overrideProvider(IDENTITY_KEY_RESOLVER).useValue(unmarked); // not marked
      }),
    ).rejects.toThrow(/no brand/);
  });
});
