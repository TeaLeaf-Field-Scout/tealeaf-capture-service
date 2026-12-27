import { Test } from '@nestjs/testing';
import type { DynamicModule } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  CaptureApiModule,
  type CaptureApiFeatures,
  type CaptureApiPorts,
} from './../../src/capture-api/capture-api.module';
import {
  CAPTURE_AUTHORIZATION_EVALUATOR,
  CAPTURE_PIPELINE_RUNTIME,
  CAPTURE_STORED_PAIR_RESOLVER,
  CAPTURE_TOKEN_VERIFIER,
} from './../../src/capture-api/capture-api.tokens';
import { CAPTURE_OBJECT_STORAGE } from './../../src/capture-api/storage/object-storage.port';
import {
  runInTransactionScope,
  TransactionBoundaryViolation,
} from './../../src/capture-api/persistence/transaction/transaction-boundary';
import { applyApiPrefix } from './../../src/common/http/api-prefix';

// Fake ports live in this test file only. No database is used: unauthenticated requests stop at the guard.

interface Fakes {
  ports: CaptureApiPorts;
  verifier: object;
  evaluator: { evaluate: jest.Mock };
  storedPairs: object;
  storage: { put: jest.Mock };
}

function fakes(withPersistence: boolean, withStorage: boolean): Fakes {
  const verifier = { verify: jest.fn() };
  const evaluator = { evaluate: jest.fn() };
  const storedPairs = { find: jest.fn() };
  const storage = { put: jest.fn() };
  const ports = {
    verifier,
    evaluator,
    storedPairs,
    ...(withPersistence ? { persistence: { db: { connect: jest.fn(), query: jest.fn() } } } : {}),
    ...(withStorage ? { storage } : {}),
  } as unknown as CaptureApiPorts;
  return { ports, verifier, evaluator, storedPairs, storage };
}

interface Variant {
  name: string;
  withPersistence: boolean;
  withStorage: boolean;
  features: CaptureApiFeatures;
  routes: { create: boolean; finalize: boolean; receipt: boolean; image: boolean };
}

const variants: Variant[] = [
  {
    name: 'no persistence',
    withPersistence: false,
    withStorage: false,
    features: { persistence: false, storage: false },
    routes: { create: false, finalize: false, receipt: false, image: false },
  },
  {
    name: 'persistence only (no image route)',
    withPersistence: true,
    withStorage: false,
    features: { persistence: true, storage: false },
    routes: { create: true, finalize: true, receipt: true, image: false },
  },
  {
    name: 'persistence and storage (image route)',
    withPersistence: true,
    withStorage: true,
    features: { persistence: true, storage: true },
    routes: { create: true, finalize: true, receipt: true, image: true },
  },
  {
    name: 'storage without persistence (no routes)',
    withPersistence: false,
    withStorage: true,
    features: { persistence: false, storage: false },
    routes: { create: false, finalize: false, receipt: false, image: false },
  },
];

type Mode = 'forRoot' | 'forRootAsync';

async function createApp(
  mode: Mode,
  variant: Variant,
  f: Fakes,
  onFactory?: () => void,
): Promise<NestExpressApplication> {
  const imported: DynamicModule =
    mode === 'forRoot'
      ? CaptureApiModule.forRoot(f.ports)
      : CaptureApiModule.forRootAsync({
          features: variant.features,
          useFactory: async () => {
            onFactory?.();
            await new Promise((resolve) => setImmediate(resolve));
            return f.ports;
          },
        });
  const moduleRef = await Test.createTestingModule({ imports: [imported] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  applyApiPrefix(app); // the public paths of main.ts: /api/v1/pending-submissions/...
  await app.init();
  return app;
}

async function statuses(app: NestExpressApplication): Promise<Record<string, number>> {
  const server = app.getHttpServer();
  const base = '/api/v1/pending-submissions/c1';
  return {
    create: (await request(server).put(base)).status,
    finalize: (await request(server).post(`${base}/finalize`)).status,
    receipt: (await request(server).get(base)).status,
    image: (await request(server).put(`${base}/images/i1`)).status,
    doublePrefix: (await request(server).put(`/api/v1${base}`)).status,
    noPrefix: (await request(server).put('/pending-submissions/c1')).status,
  };
}

describe.each(variants)('forRoot and forRootAsync (e2e): $name', (variant) => {
  let syncApp: NestExpressApplication;
  let asyncApp: NestExpressApplication;
  let syncFakes: Fakes;
  let asyncFakes: Fakes;
  const factoryCalls = jest.fn();

  beforeAll(async () => {
    syncFakes = fakes(variant.withPersistence, variant.withStorage);
    asyncFakes = fakes(variant.withPersistence, variant.withStorage);
    syncApp = await createApp('forRoot', variant, syncFakes);
    asyncApp = await createApp('forRootAsync', variant, asyncFakes, factoryCalls);
  });
  afterAll(async () => {
    await syncApp.close();
    await asyncApp.close();
  });

  it('the route matrix is the same in both modes and matches what the ports allow', async () => {
    const fromSync = await statuses(syncApp);
    const fromAsync = await statuses(asyncApp);
    expect(fromAsync).toEqual(fromSync);
    for (const [route, exists] of Object.entries(variant.routes)) {
      if (exists) expect(fromAsync[route]).not.toBe(404);
      else expect(fromAsync[route]).toBe(404);
    }
  });

  it('the global prefix is applied once: a doubled or missing prefix is 404 in both modes', async () => {
    const fromSync = await statuses(syncApp);
    const fromAsync = await statuses(asyncApp);
    expect(fromSync.doublePrefix).toBe(404);
    expect(fromSync.noPrefix).toBe(404);
    expect(fromAsync.doublePrefix).toBe(404);
    expect(fromAsync.noPrefix).toBe(404);
  });

  it('the factory is called exactly once, however many requests and lookups follow', async () => {
    await statuses(asyncApp);
    asyncApp.get(CAPTURE_TOKEN_VERIFIER, { strict: false });
    asyncApp.get(CAPTURE_PIPELINE_RUNTIME, { strict: false });
    expect(factoryCalls).toHaveBeenCalledTimes(1);
  });

  it('the base tokens resolve to the very objects the caller supplied (the evaluator is wrapped, as in forRoot)', () => {
    expect(asyncApp.get(CAPTURE_TOKEN_VERIFIER, { strict: false })).toBe(asyncFakes.verifier);
    expect(asyncApp.get(CAPTURE_STORED_PAIR_RESOLVER, { strict: false })).toBe(asyncFakes.storedPairs);
    const evaluator = asyncApp.get<{ evaluate: (...a: unknown[]) => unknown }>(CAPTURE_AUTHORIZATION_EVALUATOR, { strict: false });
    expect(evaluator).not.toBe(asyncFakes.evaluator); // wrapped, like forRoot
    expect(syncApp.get(CAPTURE_AUTHORIZATION_EVALUATOR, { strict: false })).not.toBe(syncFakes.evaluator);
    evaluator.evaluate({ a: 1 });
    expect(asyncFakes.evaluator.evaluate).toHaveBeenCalledTimes(1);
  });

  it('the evaluator refuses to answer while a transaction is open, in both modes', async () => {
    for (const app of [syncApp, asyncApp]) {
      const evaluator = app.get<{ evaluate: (...a: unknown[]) => unknown }>(CAPTURE_AUTHORIZATION_EVALUATOR, { strict: false });
      await expect(runInTransactionScope(async () => evaluator.evaluate({}))).rejects.toBeInstanceOf(TransactionBoundaryViolation);
    }
  });

  if (variant.routes.image) {
    it('the storage is the guarded port: a call while a transaction is open throws, outside it works (both modes)', async () => {
      for (const [app, f] of [
        [syncApp, syncFakes],
        [asyncApp, asyncFakes],
      ] as const) {
        const storage = app.get<{ put: (...a: unknown[]) => unknown }>(CAPTURE_OBJECT_STORAGE, { strict: false });
        expect(storage).not.toBe(f.storage); // wrapped
        await expect(runInTransactionScope(async () => storage.put('k'))).rejects.toBeInstanceOf(TransactionBoundaryViolation);
        expect(f.storage.put).not.toHaveBeenCalled();
        storage.put('k');
        expect(f.storage.put).toHaveBeenCalledTimes(1);
      }
    });
  } else {
    it('no storage provider exists (the module has no default)', () => {
      expect(() => asyncApp.get(CAPTURE_OBJECT_STORAGE, { strict: false })).toThrow();
      expect(() => syncApp.get(CAPTURE_OBJECT_STORAGE, { strict: false })).toThrow();
    });
  }
});
