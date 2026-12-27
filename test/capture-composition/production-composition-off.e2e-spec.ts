import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from './../../src/app.module';
import { correlationIdMiddleware } from './../../src/common/correlation-id/correlation-id.middleware';
import { applyApiPrefix } from './../../src/common/http/api-prefix';
import { createIsolatedRootModule } from './isolated-root-module';

// The flag is OFF (test/e2e-setup-env.ts sets it to 'false'). Two applications are built: the DEPLOYED AppModule (which
// does not register the composition) and an ISOLATED test root that imports CaptureCompositionModule explicitly.

async function boot(imports: unknown[]): Promise<NestExpressApplication> {
  const moduleRef = await Test.createTestingModule({ imports: imports as never[] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  app.use(correlationIdMiddleware);
  applyApiPrefix(app);
  await app.init();
  return app;
}

const PATH = '/api/v1/pending-submissions/c1';

async function expectNoCaptureRoutes(app: NestExpressApplication): Promise<void> {
  const server = app.getHttpServer();
  for (const res of [
    await request(server).get(PATH),
    await request(server).put(PATH),
    await request(server).post(`${PATH}/finalize`),
    await request(server).put(`${PATH}/images/i1`),
  ]) {
    expect(res.status).toBe(404);
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  }
  await request(server).get('/api/v1/health/live').expect(200);
  await request(server).get('/api/v1').expect(200);
}

describe('flag off: no Capture routes', () => {
  it('the environment of the other composition spec did not leak into this file', () => {
    expect(process.env.CAPTURE_E2E_ENV_SENTINEL).toBeUndefined();
    expect(process.env.CAPTURE_API_ENABLED).toBe('false');
  });

  it('the deployed AppModule: every Capture path is 404 and the rest answers as before', async () => {
    const app = await boot([AppModule]);
    try {
      await expectNoCaptureRoutes(app);
    } finally {
      await app.close();
    }
  });

  it('an isolated application that imports CaptureCompositionModule with the flag off: every Capture path is 404', async () => {
    const app = await boot([createIsolatedRootModule()]);
    try {
      await expectNoCaptureRoutes(app);
    } finally {
      await app.close();
    }
  });
});
