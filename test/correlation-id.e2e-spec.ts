import { Controller, Get, Module } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  correlationIdMiddleware,
  type CorrelationIdRequest,
} from './../src/common/correlation-id/correlation-id.middleware';

// The middleware is applied twice, as it is when main.ts applies it globally and the Capture module applies it again.
// A middleware BETWEEN the two runs records the id it sees at that moment; the response must carry that same id.
// Without the idempotent middleware the second run replaces the first id, so the two differ (this test fails).

@Controller('probe')
class ProbeController {
  @Get()
  probe(): string {
    return 'ok';
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('correlation id applied twice (e2e)', () => {
  let app: NestExpressApplication;
  let seenBetween: string | undefined;
  let seenAfter: string | undefined;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.use(correlationIdMiddleware); // first run (main.ts)
    app.use((req: Request, _res: Response, next: NextFunction) => {
      seenBetween = (req as CorrelationIdRequest).correlationId; // anything that reads the id right away
      next();
    });
    app.use(correlationIdMiddleware); // second run (the Capture module)
    app.use((req: Request, _res: Response, next: NextFunction) => {
      seenAfter = (req as CorrelationIdRequest).correlationId;
      next();
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    seenBetween = undefined;
    seenAfter = undefined;
  });

  it('a request without an id gets ONE id, the same everywhere', async () => {
    const res = await request(app.getHttpServer()).get('/probe').expect(200);
    const header = res.headers['x-correlation-id'];
    expect(header).toMatch(UUID);
    expect(seenBetween).toBe(header);
    expect(seenAfter).toBe(header);
  });

  it('an invalid incoming id is replaced once, not twice', async () => {
    const res = await request(app.getHttpServer()).get('/probe').set('X-Correlation-Id', 'bad id!').expect(200);
    const header = res.headers['x-correlation-id'];
    expect(header).toMatch(UUID);
    expect(header).not.toBe('bad id!');
    expect(seenBetween).toBe(header);
    expect(seenAfter).toBe(header);
  });

  it('a valid incoming id is kept by both runs', async () => {
    const res = await request(app.getHttpServer()).get('/probe').set('X-Correlation-Id', 'client-id_12345').expect(200);
    expect(res.headers['x-correlation-id']).toBe('client-id_12345');
    expect(seenBetween).toBe('client-id_12345');
    expect(seenAfter).toBe('client-id_12345');
  });
});
