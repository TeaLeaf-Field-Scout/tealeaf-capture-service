import { Controller, Get, RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';
import { API_PREFIX, applyApiPrefix } from '../../src/common/http/api-prefix';
import { SYNTHETIC_PAIR } from '../support/capture-api/synthetic-identity';
import { createCaptureTestApp, type CaptureTestApp } from '../support/capture-api/test-module';

/**
 * The public paths are `/api/v1/...`, set ONCE by applyApiPrefix (main.ts, the test apps and the development harness
 * all call it). A controller that repeated the prefix would be served at /api/v1/api/v1/... and the phone's paths would
 * break: this spec proves the paths are exact, and that the Capture middleware still runs under the prefix.
 */
const USER = 'synthetic-user-1';
const CLIENT = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301'; // v4

describe('global prefix api/v1', () => {
  describe('Capture routes (built with the shared helper, like every test app)', () => {
    let t: CaptureTestApp;
    beforeEach(async () => {
      t = await createCaptureTestApp();
      t.evaluator.grant(USER, CAPTURE_PERMISSIONS.readOwn, SYNTHETIC_PAIR);
      t.storedPairs.add(USER, CLIENT, SYNTHETIC_PAIR);
    });
    afterEach(() => t.close());

    it('serves /api/v1/pending-submissions/{id} (an unauthenticated call reaches the pipeline: 401, not 404)', async () => {
      const res = await request(t.app.getHttpServer()).get(`/api/v1/pending-submissions/${CLIENT}`);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('auth.token_missing');
    });

    it('serves it to an authorized caller, with the correlation id of the middleware', async () => {
      const res = await request(t.app.getHttpServer())
        .get(`/api/v1/pending-submissions/${CLIENT}`)
        .set('Authorization', t.bearer())
        .set('X-Correlation-Id', 'prefix-check-1234');
      expect(res.status).toBe(200);
      expect(res.headers['x-correlation-id']).toBe('prefix-check-1234');
    });

    it('does NOT serve the doubled path /api/v1/api/v1/pending-submissions/{id}', async () => {
      const res = await request(t.app.getHttpServer()).get(`/api/v1/api/v1/pending-submissions/${CLIENT}`).set('Authorization', t.bearer());
      expect(res.status).toBe(404);
    });

    it('does NOT serve the path without the prefix', async () => {
      const res = await request(t.app.getHttpServer()).get(`/pending-submissions/${CLIENT}`).set('Authorization', t.bearer());
      expect(res.status).toBe(404);
    });
  });

  describe('the helper', () => {
    it('uses the prefix api/v1 and lets excluded routes stay outside it (the harness /dev routes)', async () => {
      expect(API_PREFIX).toBe('api/v1');
      @Controller('dev')
      class OutsideController {
        @Get('ping')
        ping() {
          return { ok: true };
        }
      }
      @Controller('inside')
      class InsideController {
        @Get()
        get() {
          return { ok: true };
        }
      }
      const moduleRef = await Test.createTestingModule({ controllers: [OutsideController, InsideController] }).compile();
      const app = moduleRef.createNestApplication<NestExpressApplication>();
      applyApiPrefix(app, { exclude: [{ path: 'dev/ping', method: RequestMethod.GET }] });
      await app.init();
      try {
        const server = app.getHttpServer();
        expect((await request(server).get('/dev/ping')).status).toBe(200);
        expect((await request(server).get('/api/v1/dev/ping')).status).toBe(404);
        expect((await request(server).get('/api/v1/inside')).status).toBe(200);
        expect((await request(server).get('/inside')).status).toBe(404);
      } finally {
        await app.close();
      }
    });
  });
});
