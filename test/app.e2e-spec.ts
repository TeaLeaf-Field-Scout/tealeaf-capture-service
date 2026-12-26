import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { correlationIdMiddleware } from './../src/common/correlation-id/correlation-id.middleware';
import { applyApiPrefix } from './../src/common/http/api-prefix';
import {
  BODY_LIMIT,
  applyHttpHardening,
} from './../src/common/http/http-hardening';

// Hermetic e2e: the dummy environment is set by test/e2e-setup-env.ts (jest setupFiles),
// before this file's imports run. No real env file or database is needed.

describe('AppController (e2e)', () => {
  let app: NestExpressApplication & INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>();
    app.use(correlationIdMiddleware);
    applyHttpHardening(app);
    applyApiPrefix(app); // as main.ts: the health and root routes are served under /api/v1
    await app.init();
  });

  it('/api/v1 (GET)', () => {
    return request(app.getHttpServer())
      .get('/api/v1')
      .expect(200)
      .expect('Hello World!');
  });

  it('/api/v1/health/live (GET) needs no dependencies', () => {
    return request(app.getHttpServer())
      .get('/api/v1/health/live')
      .expect(200)
      .expect({ status: 'ok' });
  });

  describe('X-Correlation-Id', () => {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    it('is generated when missing', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/health/live')
        .expect(200);
      expect(res.headers['x-correlation-id']).toMatch(uuid);
    });

    it('echoes a valid incoming id', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/health/live')
        .set('X-Correlation-Id', 'client-id_12345')
        .expect(200);
      expect(res.headers['x-correlation-id']).toBe('client-id_12345');
    });

    it('replaces an invalid incoming id', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/health/live')
        .set('X-Correlation-Id', 'bad id!')
        .expect(200);
      expect(res.headers['x-correlation-id']).not.toBe('bad id!');
      expect(res.headers['x-correlation-id']).toMatch(uuid);
    });

    it('is also present on a 404 response', async () => {
      const res = await request(app.getHttpServer())
        .get('/does-not-exist')
        .expect(404);
      expect(res.headers['x-correlation-id']).toMatch(uuid);
    });
  });

  describe('hardening', () => {
    it('does not send x-powered-by', async () => {
      const res = await request(app.getHttpServer()).get('/api/v1/health/live');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });

    it('returns 413 for a JSON body over the limit', async () => {
      expect(BODY_LIMIT).toBe('256kb');
      const res = await request(app.getHttpServer())
        .post('/api/v1')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ filler: 'x'.repeat(300 * 1024) }));
      expect(res.status).toBe(413);
      expect(res.headers['x-correlation-id']).toBeDefined();
    });

    it('returns 413 for a urlencoded body over the limit', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1')
        .type('form')
        .send('filler=' + 'x'.repeat(300 * 1024));
      expect(res.status).toBe(413);
    });

    it('does not return 413 for a body under the limit', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1')
        .send({ small: 'x'.repeat(1024) });
      expect(res.status).not.toBe(413);
    });
  });

  afterEach(async () => {
    await app.close();
  });
});
