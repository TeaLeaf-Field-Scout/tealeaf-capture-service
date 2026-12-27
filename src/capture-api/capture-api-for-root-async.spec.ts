import { Test } from '@nestjs/testing';
import { CAPTURE_TOKEN_VERIFIER } from './capture-api.tokens';
import { CaptureApiModule, type CaptureApiFeatures, type CaptureApiPorts } from './capture-api.module';
import { CAPTURE_OBJECT_STORAGE } from './storage/object-storage.port';
import { UploadController } from './upload/upload.controller';

// Fake ports live in this test file only. Nothing here is production code.
const base = () => ({
  verifier: { verify: () => undefined },
  evaluator: { evaluate: () => undefined },
  storedPairs: { find: () => undefined },
});
const db = () => ({ connect: () => undefined, query: () => undefined });
const fakeStorage = () => ({ put: () => undefined });

interface Variant {
  name: string;
  ports: () => CaptureApiPorts;
  features: CaptureApiFeatures;
}

const variants: Variant[] = [
  { name: 'no persistence', ports: () => base() as never, features: { persistence: false, storage: false } },
  {
    name: 'persistence only',
    ports: () => ({ ...base(), persistence: { db: db() } }) as never,
    features: { persistence: true, storage: false },
  },
  {
    name: 'persistence and storage',
    ports: () => ({ ...base(), persistence: { db: db() }, storage: fakeStorage() }) as never,
    features: { persistence: true, storage: true },
  },
  {
    name: 'storage without persistence',
    ports: () => ({ ...base(), storage: fakeStorage() }) as never,
    features: { persistence: false, storage: false },
  },
  {
    name: 'persistence, storage and overrides',
    ports: () =>
      ({
        ...base(),
        persistence: { db: db(), config: {} },
        storage: fakeStorage(),
        upload: {},
        runtime: undefined,
      }) as never,
    features: { persistence: true, storage: true },
  },
];

const tokenOf = (p: unknown): unknown =>
  typeof p === 'object' && p !== null && 'provide' in p ? (p as { provide: unknown }).provide : p;

describe('CaptureApiModule.forRootAsync: same module as forRoot for the same ports', () => {
  describe.each(variants)('$name', ({ ports, features }) => {
    const sync = () => CaptureApiModule.forRoot(ports());
    const asyncModule = () => CaptureApiModule.forRootAsync({ features, useFactory: () => ports() });

    it('has the same controllers in the same order', () => {
      expect(asyncModule().controllers).toEqual(sync().controllers ?? []);
    });

    it('has the same provider tokens in the same order (the internal built-result provider comes first)', () => {
      const asyncTokens = (asyncModule().providers ?? []).map(tokenOf);
      const syncTokens = (sync().providers ?? []).map(tokenOf);
      expect(asyncTokens.slice(1)).toEqual(syncTokens);
      expect(asyncTokens).toHaveLength(syncTokens.length + 1);
    });

    it('exports the same tokens in the same order, and not the internal provider', () => {
      const asyncExports = (asyncModule().exports ?? []).map(tokenOf);
      expect(asyncExports).toEqual((sync().exports ?? []).map(tokenOf));
      expect(asyncExports.some((t) => typeof t === 'symbol' && String(t).includes('CAPTURE_BUILT'))).toBe(false);
    });
  });

  it('forRoot keeps its shape: module, controllers, providers, exports, in that order', () => {
    expect(Object.keys(CaptureApiModule.forRoot(variants[2].ports()))).toEqual(['module', 'controllers', 'providers', 'exports']);
  });

  it('the image route exists only with persistence AND storage (both modes)', () => {
    for (const v of variants) {
      const expected = v.features.persistence && v.features.storage;
      const syncModule = CaptureApiModule.forRoot(v.ports());
      const asyncModule = CaptureApiModule.forRootAsync({ features: v.features, useFactory: () => v.ports() });
      expect((syncModule.controllers ?? []).includes(UploadController)).toBe(expected);
      expect((asyncModule.controllers ?? []).includes(UploadController)).toBe(expected);
      expect((asyncModule.providers ?? []).map(tokenOf).includes(CAPTURE_OBJECT_STORAGE)).toBe(expected);
    }
  });
});

describe('CaptureApiModule.forRootAsync: the factory', () => {
  it('rejects at startup when the declared features differ from the returned ports (names the two features only)', async () => {
    const wrong = variants[2].ports(); // persistence and storage
    await expect(
      Test.createTestingModule({
        imports: [CaptureApiModule.forRootAsync({ features: { persistence: true, storage: false }, useFactory: () => wrong })],
      }).compile(),
    ).rejects.toThrow(/declared features \(persistence=true, storage=false\).*\(persistence=true, storage=true\)/);
  });

  it('rejects when persistence is declared but not returned, and the message carries no value of the ports', async () => {
    const error = await Test.createTestingModule({
      imports: [
        CaptureApiModule.forRootAsync({ features: { persistence: true, storage: true }, useFactory: () => variants[0].ports() }),
      ],
    })
      .compile()
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/declared features/);
    expect(error?.message).not.toMatch(/verify|evaluate|connect/);
  });

  it('rejects when a storage port is returned without persistence but storage was declared', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          CaptureApiModule.forRootAsync({ features: { persistence: false, storage: true }, useFactory: () => variants[3].ports() }),
        ],
      }).compile(),
    ).rejects.toThrow(/declared features/);
  });

  it('rejects when the factory throws, and the error propagates', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          CaptureApiModule.forRootAsync({
            features: { persistence: false, storage: false },
            useFactory: () => {
              throw new Error('factory failed');
            },
          }),
        ],
      }).compile(),
    ).rejects.toThrow('factory failed');
  });

  it('rejects when an async factory rejects', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          CaptureApiModule.forRootAsync({
            features: { persistence: false, storage: false },
            useFactory: () => Promise.reject(new Error('async factory failed')),
          }),
        ],
      }).compile(),
    ).rejects.toThrow('async factory failed');
  });

  it('awaits an async factory and calls it once', async () => {
    const ports = variants[2].ports();
    const useFactory = jest.fn(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return ports;
    });
    const moduleRef = await Test.createTestingModule({
      imports: [CaptureApiModule.forRootAsync({ features: { persistence: true, storage: true }, useFactory })],
    }).compile();
    expect(moduleRef.get(CAPTURE_TOKEN_VERIFIER, { strict: false })).toBe(ports.verifier);
    expect(moduleRef.get(CAPTURE_OBJECT_STORAGE, { strict: false })).toBeDefined();
    expect(useFactory).toHaveBeenCalledTimes(1);
  });
});
