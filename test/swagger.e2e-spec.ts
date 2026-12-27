import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from './../src/app.module';
import { correlationIdMiddleware } from './../src/common/correlation-id/correlation-id.middleware';
import { applyApiPrefix } from './../src/common/http/api-prefix';
import { setupSwagger } from './../src/common/http/swagger';

// Hermetic: the dummy environment comes from test/e2e-setup-env.ts. No database is needed (the pg pool is lazy and
// no readiness route is called).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function createApp(swaggerEnabled: boolean): Promise<NestExpressApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  app.use(correlationIdMiddleware);
  applyApiPrefix(app); // as main.ts, before Swagger
  setupSwagger(app, swaggerEnabled);
  await app.init();
  return app;
}

describe('Swagger at /api/docs (e2e)', () => {
  describe('enabled', () => {
    let app: NestExpressApplication;
    beforeAll(async () => {
      app = await createApp(true);
    });
    afterAll(async () => {
      await app.close();
    });

    it('serves the UI at /api/docs', async () => {
      const res = await request(app.getHttpServer()).get('/api/docs');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/html/);
    });

    it('documents the health routes only', async () => {
      const res = await request(app.getHttpServer()).get('/api/docs-json').expect(200);
      const paths = Object.keys((res.body as { paths: Record<string, unknown> }).paths).sort();
      expect(paths).toEqual(['/api/v1/health/live', '/api/v1/health/ready']);
    });

    it('lists no Capture route and not the starter route', async () => {
      const res = await request(app.getHttpServer()).get('/api/docs-json').expect(200);
      const paths = Object.keys((res.body as { paths: Record<string, unknown> }).paths);
      expect(paths.filter((p) => p.includes('pending-submissions'))).toEqual([]);
      expect(paths.filter((p) => p.includes('observations'))).toEqual([]);
      expect(paths).not.toContain('/api/v1');
      expect(paths).not.toContain('/api/v1/');
    });

    it('still serves the routes themselves under the prefix', async () => {
      await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
      await request(app.getHttpServer()).get('/api/v1').expect(200);
    });
  });

  describe('disabled', () => {
    let app: NestExpressApplication;
    beforeAll(async () => {
      app = await createApp(false);
    });
    afterAll(async () => {
      await app.close();
    });

    it.each(['/api/docs', '/api/docs-json'])('%s is 404 with a correlation id', async (path) => {
      const res = await request(app.getHttpServer()).get(path);
      expect(res.status).toBe(404);
      expect(res.headers['x-correlation-id']).toMatch(UUID);
    });

    it('the application itself is unaffected', async () => {
      await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
    });
  });
});
