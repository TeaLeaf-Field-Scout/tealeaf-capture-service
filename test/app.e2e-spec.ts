import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { correlationIdMiddleware } from './../src/common/correlation-id/correlation-id.middleware';

// Hermetic e2e: placeholder, credential-free values so no real env file or database is needed.
// The pg Pool connects lazily, so nothing tries to reach a database in this test.
process.env.NODE_ENV ??= 'test';
process.env.PORT ??= '3001';
process.env.DATABASE_URL ??= 'postgresql://capture_runtime@127.0.0.1:1/unused';
process.env.STORAGE_ENABLED = 'false';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(correlationIdMiddleware);
    await app.init();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('/health/live (GET) needs no dependencies', () => {
    return request(app.getHttpServer())
      .get('/health/live')
      .expect(200)
      .expect({ status: 'ok' });
  });

  describe('X-Correlation-Id', () => {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    it('is generated when missing', async () => {
      const res = await request(app.getHttpServer())
        .get('/health/live')
        .expect(200);
      expect(res.headers['x-correlation-id']).toMatch(uuid);
    });

    it('echoes a valid incoming id', async () => {
      const res = await request(app.getHttpServer())
        .get('/health/live')
        .set('X-Correlation-Id', 'client-id_12345')
        .expect(200);
      expect(res.headers['x-correlation-id']).toBe('client-id_12345');
    });

    it('replaces an invalid incoming id', async () => {
      const res = await request(app.getHttpServer())
        .get('/health/live')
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

  afterEach(async () => {
    await app.close();
  });
});
