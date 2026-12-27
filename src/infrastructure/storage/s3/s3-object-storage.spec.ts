import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { FakeObjectStorageClient } from '../../../../test/support/storage/fake-object-storage-client';
import { classifyStoragePutFailure } from '../../../capture-api/storage/map-storage-failure';
import { measureStream, UploadTooLargeError } from '../../../capture-api/upload/measure-stream';
import { mapFrameworkError } from '../../../common/errors/map-framework-error';
import { StorageError } from '../storage.port';
import { ObjectStorageClientError, type ObjectStorageClientErrorKind } from './object-storage-client';
import { S3ObjectStorage } from './s3-object-storage';

const key = () => randomBytes(32).toString('hex');
const jpeg = (size: number) => Buffer.alloc(size, 7);
async function* chunksOf(...parts: Buffer[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield part;
}
const make = (over: { requestTimeoutMs?: number; putDeadlineMs?: number } = {}) => {
  const client = new FakeObjectStorageClient();
  const storage = new S3ObjectStorage({ client, requestTimeoutMs: 1000, putDeadlineMs: 5000, now: () => new Date(1_000), ...over });
  return { client, storage };
};
const fail = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (error: unknown) => error);
const put = (storage: S3ObjectStorage, body: Readable, length: number | undefined, k = key()) =>
  storage.putObject({ key: k, body, contentType: 'image/jpeg', ...(length === undefined ? {} : { contentLength: length }) });

describe('S3ObjectStorage.putObject', () => {
  it('streams one PUT with the declared length, in several chunks, and returns the metadata', async () => {
    const { client, storage } = make();
    const k = key();
    const parts = [jpeg(10), jpeg(20), jpeg(30)];
    const metadata = await put(storage, Readable.from(chunksOf(...parts)), 60, k);
    expect(metadata).toEqual({ key: k, contentType: 'image/jpeg', contentLength: 60, lastModified: new Date(1_000), etag: '"fake-etag"' });
    expect(client.countOf('put')).toBe(1);
    expect(client.putRequests[0]).toMatchObject({ key: k, contentLength: 60, contentType: 'image/jpeg', deadlineMs: 5000 });
    expect(Buffer.isBuffer(client.putRequests[0]?.body)).toBe(false); // a stream, never a buffer
    expect(client.lastChunkCount).toBe(3); // chunk by chunk, not collected
    expect(client.objects.get(k)?.bytes).toBe(60);
  });

  it('streams a 15 MiB body in many small chunks without the adapter collecting it', async () => {
    const { client, storage } = make();
    const total = 15 * 1024 * 1024;
    const chunk = Buffer.alloc(64 * 1024, 1);
    async function* big(): AsyncGenerator<Uint8Array> {
      for (let sent = 0; sent < total; sent += chunk.length) yield chunk;
    }
    await put(storage, Readable.from(big()), total);
    expect(client.lastChunkCount).toBe(total / chunk.length);
    expect(client.objects.size).toBe(1);
  });

  it('accepts a Buffer body of the right length and refuses a wrong declared length', async () => {
    const { client, storage } = make();
    await storage.putObject({ key: key(), body: jpeg(5), contentType: 'image/jpeg' });
    await storage.putObject({ key: key(), body: jpeg(5), contentType: 'image/jpeg', contentLength: 5 });
    expect(client.countOf('put')).toBe(2);
    const error = await fail(storage.putObject({ key: key(), body: jpeg(5), contentType: 'image/jpeg', contentLength: 6 }));
    expect(error).toMatchObject({ code: 'invalid_request', reason: 'length_mismatch' });
    expect(client.countOf('put')).toBe(2);
  });

  describe('declared-length mismatch', () => {
    it.each([
      ['a body shorter than declared', [jpeg(10)], 20],
      ['a body longer than declared', [jpeg(10), jpeg(10)], 15],
    ])('%s is invalid_request and nothing is stored', async (_name, parts, declared) => {
      const { client, storage } = make();
      const error = await fail(put(storage, Readable.from(chunksOf(...parts)), declared));
      expect(error).toBeInstanceOf(StorageError);
      expect(error).toMatchObject({ code: 'invalid_request', reason: 'length_mismatch' });
      expect(client.objects.size).toBe(0);
      expect(mapFrameworkError(classifyStoragePutFailure(error, { clientImageId: 'i' }).thrown).status).toBe(422);
    });

    it.each([undefined, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2])('a stream without a usable length (%p) is refused before any call', async (length) => {
      const { client, storage } = make();
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(1))), length as number | undefined));
      expect(error).toMatchObject({ code: 'invalid_request' });
      expect(client.calls).toEqual([]);
    });
  });

  describe('source-stream errors are preserved exactly', () => {
    interface SourceCase {
      body: Readable;
      isOriginal: (error: unknown) => boolean;
      declared: number;
    }
    const sources = (): SourceCase[] => {
      const tooLarge = measureStream(chunksOf(jpeg(60), jpeg(60)), 100);
      const dropped = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
      const premature = Object.assign(new Error('closed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
      async function* failing(error: Error): AsyncGenerator<Uint8Array> {
        yield jpeg(10);
        throw error;
      }
      return [
        { body: Readable.from(tooLarge.bytes), isOriginal: (e) => e instanceof UploadTooLargeError, declared: 120 }, // 413 path
        { body: Readable.from(failing(dropped)), isOriginal: (e) => e === dropped, declared: 50 }, // ECONNRESET, 400 path
        { body: Readable.from(failing(premature)), isOriginal: (e) => e === premature, declared: 50 }, // premature close, 400 path
      ];
    };

    it.each([0, 1, 2])('case %i: the original error object comes out when the transport rejects with the source error', async (index) => {
      const { client, storage } = make();
      const { body, isOriginal, declared } = sources()[index] as SourceCase;
      const error = await fail(put(storage, body, declared));
      expect(isOriginal(error)).toBe(true);
      expect(error).not.toBeInstanceOf(StorageError);
      expect(client.objects.size).toBe(0);
    });

    it.each([0, 1, 2])('case %i: the original error wins even when the transport reports its own failure', async (index) => {
      const { client, storage } = make();
      client.putBehavior = async (_request, consume) => {
        await consume().catch(() => undefined);
        throw new ObjectStorageClientError('network');
      };
      const { body, isOriginal, declared } = sources()[index] as SourceCase;
      const error = await fail(put(storage, body, declared));
      expect(isOriginal(error)).toBe(true);
    });

    it('the route classification leaves a source error as it is (413 / 400 answers stay)', async () => {
      const { storage } = make();
      const { bytes } = measureStream(chunksOf(jpeg(60), jpeg(60)), 100);
      const error = await fail(put(storage, Readable.from(bytes), 120));
      expect(classifyStoragePutFailure(error, { clientImageId: 'i' }).thrown).toBe(error);
    });

    it('a transport that closes the body early is NOT reported as a source error', async () => {
      const { client, storage } = make();
      client.putBehavior = (request) => {
        request.body.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
        return Promise.reject(new ObjectStorageClientError('network'));
      };
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(10), jpeg(10))), 20));
      expect(error).toBeInstanceOf(StorageError);
      expect(error).toMatchObject({ code: 'unavailable', reason: 'network' });
    });

    it('an interrupted upload (source destroyed mid-way) stores nothing and reports the source error', async () => {
      const { client, storage } = make();
      const source = new Readable({ read() {} });
      const pending = fail(put(storage, source, 100));
      source.push(jpeg(10));
      await new Promise((resolve) => setImmediate(resolve));
      const reason = Object.assign(new Error('client went away'), { code: 'ECONNRESET' });
      source.destroy(reason);
      expect(await pending).toBe(reason);
      expect(client.objects.size).toBe(0);
    });
  });

  describe('transport failures become StorageError (503 path) without a retry', () => {
    const cases: Array<[ObjectStorageClientErrorKind, string, string, boolean]> = [
      ['timeout', 'unavailable', 'timeout', true],
      ['network', 'unavailable', 'network', true],
      ['throttled', 'unavailable', 'throttled', true],
      ['server', 'unavailable', 'server', true],
      ['bucket_missing', 'unavailable', 'bucket_missing', true],
      ['credentials', 'access_denied', 'credentials', false],
      ['permission', 'access_denied', 'permission', false],
    ];
    it.each(cases)('%s -> %s (%s), the transport is called exactly once', async (kind, code, reason, outcomeUnknown) => {
      const { client, storage } = make();
      client.putBehavior = async (_request, consume) => {
        await consume();
        throw new ObjectStorageClientError(kind);
      };
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(10))), 10));
      expect(error).toMatchObject({ code, reason, outcomeUnknown });
      expect(client.countOf('put')).toBe(1); // no retry of a consumed stream
      expect(client.countOf('delete')).toBe(0); // never deletes on its own
      const mapped = classifyStoragePutFailure(error, { clientImageId: 'i' });
      expect(mapFrameworkError(mapped.thrown)).toEqual({ code: 'storage.unavailable', status: 503 });
    });

    it.each(['bad_request', 'unknown', 'not_found'] as const)('a provider %s answer is unknown (a 500), never an outage', async (kind) => {
      const { client, storage } = make();
      client.putBehavior = () => Promise.reject(new ObjectStorageClientError(kind));
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1));
      expect(error).toMatchObject({ code: 'unknown' });
      expect(mapFrameworkError(classifyStoragePutFailure(error, { clientImageId: 'i' }).thrown).status).toBe(500);
    });

    it('a programming error of the transport is rethrown unchanged (500)', async () => {
      const { client, storage } = make();
      const bug = new TypeError('cannot read properties of undefined');
      client.putBehavior = () => Promise.reject(bug);
      expect(await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1))).toBe(bug);
    });
  });

  describe('ambiguous completion', () => {
    it('a PUT that fails AFTER the body was fully sent is outcomeUnknown, is not retried and is not deleted', async () => {
      const { client, storage } = make();
      client.putBehavior = async (request, consume) => {
        await consume();
        client.objects.set(request.key, { bytes: 10, contentType: 'image/jpeg' }); // the provider may have stored it
        throw new ObjectStorageClientError('timeout');
      };
      const k = key();
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(10))), 10, k));
      expect(error).toMatchObject({ code: 'unavailable', outcomeUnknown: true });
      expect(client.countOf('put')).toBe(1);
      expect(client.countOf('delete')).toBe(0);
      expect(client.objects.has(k)).toBe(true); // a failed PUT does not prove that no object exists
    });

    it('a retry is the caller\'s job and uses a NEW key: the adapter never reuses or overwrites a key by itself', async () => {
      const { client, storage } = make();
      client.putBehavior = () => Promise.reject(new ObjectStorageClientError('network'));
      await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1));
      await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1));
      const keys = client.putRequests.map((request) => request.key);
      expect(client.countOf('put')).toBe(2); // two caller attempts, one transport call each
      expect(new Set(keys).size).toBe(2);
    });

    it('a transport that reports success without reading the body is never reported as stored', async () => {
      const { client, storage } = make();
      client.putBehavior = async () => ({});
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(10))), 10));
      expect(error).toMatchObject({ code: 'unknown', outcomeUnknown: true });
    });
  });

  describe('the PUT deadline (PROVISIONAL)', () => {
    it('gives up when the transport never answers: unavailable, timeout, outcome unknown, the transport signal aborted', async () => {
      const { client, storage } = make({ putDeadlineMs: 30 });
      client.putBehavior = () => new Promise(() => undefined);
      const error = await fail(put(storage, Readable.from(chunksOf(jpeg(10))), 10));
      expect(error).toMatchObject({ code: 'unavailable', reason: 'timeout', outcomeUnknown: true });
      expect(client.putRequests[0]?.signal.aborted).toBe(true);
    });

    it('a slow source counts against the same deadline and is not reported as a source error', async () => {
      const { client, storage } = make({ putDeadlineMs: 40 });
      const source = new Readable({ read() {} }); // never ends
      const error = await fail(put(storage, source, 10));
      expect(error).toMatchObject({ code: 'unavailable', reason: 'timeout' });
      expect(client.objects.size).toBe(0);
      expect(source.destroyed).toBe(false); // the caller's source (its request socket) is not destroyed by the adapter
      source.destroy();
    });
  });

  describe('keys', () => {
    it.each(['', '/a', 'a//b', '../a', 'a b', 'a'.repeat(256)])('rejects the invalid key %p before any call', async (bad) => {
      const { client, storage } = make();
      expect(await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1, bad))).toMatchObject({ code: 'invalid_key' });
      expect(await fail(storage.deleteObject(bad))).toMatchObject({ code: 'invalid_key' });
      expect(await fail(storage.getObjectMetadata(bad))).toMatchObject({ code: 'invalid_key' });
      expect(client.calls).toEqual([]);
    });

    it('never writes or deletes under system/ (the protected sentinel area), but may read its metadata', async () => {
      const { client, storage } = make();
      client.seed('system/readiness-sentinel', 3);
      expect(await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1, 'system/readiness-sentinel'))).toMatchObject({ code: 'invalid_key' });
      expect(await fail(storage.deleteObject('system/readiness-sentinel'))).toMatchObject({ code: 'invalid_key' });
      expect(client.countOf('put') + client.countOf('delete')).toBe(0);
      expect((await storage.getObjectMetadata('system/readiness-sentinel')).contentLength).toBe(3);
    });
  });
});

describe('S3ObjectStorage.deleteObject', () => {
  it('is idempotent: a missing key succeeds, and so does a repeat', async () => {
    const { client, storage } = make();
    const k = key();
    client.seed(k);
    await storage.deleteObject(k);
    await storage.deleteObject(k);
    await storage.deleteObject(key());
    expect(client.countOf('delete')).toBe(3);
    expect(client.objects.size).toBe(0);
  });

  it('a transport failure is a StorageError and is NOT retried', async () => {
    const { client, storage } = make();
    client.deleteBehavior = () => Promise.reject(new ObjectStorageClientError('server'));
    expect(await fail(storage.deleteObject(key()))).toMatchObject({ code: 'unavailable', reason: 'server' });
    expect(client.countOf('delete')).toBe(1);
  });

  it('times out under the request timeout (PROVISIONAL)', async () => {
    const { client, storage } = make({ requestTimeoutMs: 30 });
    client.deleteBehavior = () => new Promise(() => undefined);
    expect(await fail(storage.deleteObject(key()))).toMatchObject({ code: 'unavailable', reason: 'timeout' });
  });

  it('an unexpected programming error is rethrown unchanged', async () => {
    const { client, storage } = make();
    const bug = new RangeError('x');
    client.deleteBehavior = () => Promise.reject(bug);
    expect(await fail(storage.deleteObject(key()))).toBe(bug);
  });
});

describe('S3ObjectStorage.getObjectMetadata (HEAD)', () => {
  it('returns the metadata of an existing object', async () => {
    const { client, storage } = make();
    client.seed('system/s', 9, 'text/plain');
    expect(await storage.getObjectMetadata('system/s')).toMatchObject({ key: 'system/s', contentLength: 9, contentType: 'text/plain' });
  });

  it('a missing object is not_found; a refused credential is access_denied', async () => {
    const { client, storage } = make();
    expect(await fail(storage.getObjectMetadata('system/missing'))).toMatchObject({ code: 'not_found' });
    client.headBehavior = () => Promise.reject(new ObjectStorageClientError('permission'));
    expect(await fail(storage.getObjectMetadata('system/s'))).toMatchObject({ code: 'access_denied', reason: 'permission' });
  });

  it('times out under the request timeout (PROVISIONAL), and a HEAD failure does not claim an unknown write', async () => {
    const { client, storage } = make({ requestTimeoutMs: 30 });
    client.headBehavior = () => new Promise(() => undefined);
    const error = await fail(storage.getObjectMetadata('system/s'));
    expect(error).toMatchObject({ code: 'unavailable', reason: 'timeout', outcomeUnknown: false });
  });
});

describe('not available in this slice', () => {
  it('getObject and createReadUrl are refused and never call the transport', async () => {
    const { client, storage } = make();
    expect(await fail(storage.getObject())).toMatchObject({ code: 'unknown' });
    expect(await fail(storage.createReadUrl({ key: key(), expiresInSeconds: 60 }))).toMatchObject({ code: 'unknown' });
    expect(client.calls).toEqual([]);
  });
});

describe('sensitive data stays out of errors and logs', () => {
  const secret = 'AKIAEXAMPLESECRET0000 https://private-host.example.test/bucket?X-Amz-Signature=deadbeef';
  let spies: jest.SpyInstance[];
  beforeEach(() => {
    spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) => jest.spyOn(Logger.prototype, level).mockImplementation(() => {}));
  });
  afterEach(() => spies.forEach((spy) => spy.mockRestore()));

  it('a transport error that carries secrets leaves no trace in the thrown error, its message, cause or the logs', async () => {
    const { client, storage } = make();
    class LeakyError extends ObjectStorageClientError {
      constructor() {
        super('network');
        this.message = secret;
        this.stack = secret;
      }
    }
    client.putBehavior = () => Promise.reject(new LeakyError());
    client.headBehavior = () => Promise.reject(new LeakyError());
    client.deleteBehavior = () => Promise.reject(new LeakyError());
    const errors = [
      await fail(put(storage, Readable.from(chunksOf(jpeg(1))), 1)),
      await fail(storage.getObjectMetadata('system/s')),
      await fail(storage.deleteObject(key())),
    ] as StorageError[];
    for (const error of errors) {
      expect(error).toBeInstanceOf(StorageError);
      expect(error.cause).toBeUndefined();
      const text = `${error.message} ${error.stack ?? ''} ${JSON.stringify(error)} ${String(error.reason)}`;
      expect(text).not.toMatch(/AKIA|private-host|X-Amz|deadbeef/);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('the fixed error messages contain no value, and the client error message is built from its kind only', () => {
    expect(new ObjectStorageClientError('credentials').message).toBe('object storage client error: credentials');
  });
});
