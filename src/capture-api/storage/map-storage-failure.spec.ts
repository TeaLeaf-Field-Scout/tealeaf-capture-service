import { Readable } from 'node:stream';
import { type ArgumentsHost, Logger } from '@nestjs/common';
import { SyntheticObjectStorage } from '../../infrastructure/storage/synthetic-storage';
import { CaptureHttpError } from '../../common/errors/error-body';
import { mapFrameworkError } from '../../common/errors/map-framework-error';
import { StorageError, STORAGE_FAILURE_REASONS } from '../../infrastructure/storage/storage.port';
import { CaptureApiExceptionFilter } from '../pipeline/capture-api-exception.filter';
import { TransactionBoundaryViolation } from '../persistence';
import { UploadTooLargeError } from '../upload/measure-stream';
import { classifyStoragePutFailure } from './map-storage-failure';

const IMAGE = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
const classify = (error: unknown) => classifyStoragePutFailure(error, { clientImageId: IMAGE });

describe('classifyStoragePutFailure (the status table of the storage failure mapping)', () => {
  it.each(['timeout', 'network', 'throttled', 'server', 'bucket_missing'] as const)(
    'unavailable (%s) -> 503 storage.unavailable, outcome unknown is carried',
    (reason) => {
      const result = classify(new StorageError('unavailable', 'Storage unavailable', { reason, outcomeUnknown: true }));
      expect(result.thrown).toBeInstanceOf(CaptureHttpError);
      expect((result.thrown as CaptureHttpError).code).toBe('storage.unavailable');
      expect(mapFrameworkError(result.thrown)).toEqual({ code: 'storage.unavailable', status: 503 });
      expect(result.outcomeUnknown).toBe(true);
      expect(result.reason).toBe(reason);
    },
  );

  it('unavailable without a reason gets the fixed default reason and no outcome claim', () => {
    const result = classify(new StorageError('unavailable', 'x'));
    expect(result).toMatchObject({ outcomeUnknown: false, reason: 'network' });
  });

  it.each(['credentials', 'permission'] as const)(
    'access_denied (%s): the service credentials refused -> 503 storage.unavailable, never 401 or 403',
    (reason) => {
      const result = classify(new StorageError('access_denied', 'Storage access denied', { reason }));
      expect(mapFrameworkError(result.thrown)).toEqual({ code: 'storage.unavailable', status: 503 });
      expect(result.reason).toBe(reason);
    },
  );

  it('access_denied without a reason gets "credentials"', () => {
    expect(classify(new StorageError('access_denied', 'x')).reason).toBe('credentials');
  });

  it('only fixed enum values can become the log reason', () => {
    const forged = new StorageError('unavailable', 'x', { reason: 'password=hunter2' as never });
    const { reason } = classify(forged);
    expect(STORAGE_FAILURE_REASONS).toContain(reason);
    expect(reason).not.toContain('hunter2');
  });

  it('invalid_request (declared length mismatch) -> 422 image_hash_mismatch with the image id only', () => {
    const result = classify(new StorageError('invalid_request', 'x', { reason: 'length_mismatch' }));
    expect(result.thrown).toMatchObject({ code: 'image_hash_mismatch', details: { clientImageId: IMAGE } });
    expect(mapFrameworkError(result.thrown).status).toBe(422);
    expect(result.reason).toBeUndefined();
  });

  it.each(['invalid_key', 'unknown', 'not_found'] as const)('%s stays the ORIGINAL error (a 500)', (code) => {
    const error = new StorageError(code, 'x');
    const result = classify(error);
    expect(result.thrown).toBe(error);
    expect(mapFrameworkError(result.thrown)).toEqual({ code: 'internal_error', status: 500 });
  });

  it('a programming error and a transaction-boundary violation stay unchanged (500)', () => {
    for (const error of [new TypeError('x'), new TransactionBoundaryViolation('storage.putObject'), 'boom']) {
      const result = classify(error);
      expect(result.thrown).toBe(error);
      expect(result.outcomeUnknown).toBe(false);
      expect(mapFrameworkError(result.thrown).status).toBe(500);
    }
  });

  it('source-stream errors are returned untouched (413 and dropped-connection answers stay as they are)', () => {
    const tooLarge = new UploadTooLargeError(10);
    const dropped = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    const premature = Object.assign(new Error('closed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    for (const error of [tooLarge, dropped, premature]) expect(classify(error).thrown).toBe(error);
  });

  it('the message and the cause of a provider failure never reach the thrown value', () => {
    const cause = new Error('Authorization: AWS4 secret-key-material endpoint=https://private.example.test');
    const result = classify(new StorageError('unavailable', 'Storage unavailable', { cause, reason: 'network' }));
    expect(JSON.stringify(result)).not.toMatch(/secret-key-material|private\.example/);
    expect((result.thrown as Error).message).toBe('storage.unavailable');
    expect((result.thrown as { cause?: unknown }).cause).toBeUndefined();
  });
});

describe('the synthetic storage unavailable, through the mapper and the Capture filter', () => {
  const answer = (exception: unknown) => {
    const sent: { status?: number; body?: unknown; headers: Record<string, unknown> } = { headers: {} };
    const response = {
      status(s: number) { sent.status = s; return response; },
      json(b: unknown) { sent.body = b; return response; },
      setHeader(name: string, value: unknown) { sent.headers[name] = value; return response; },
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ correlationId: 'corr-12345678' }) }),
    } as unknown as ArgumentsHost;
    new CaptureApiExceptionFilter().catch(exception, host);
    return sent;
  };
  let log: jest.SpyInstance;
  beforeEach(() => { log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}); });
  afterEach(() => log.mockRestore());

  it('an unavailable store becomes 503 storage.unavailable with the envelope, the correlation id and Retry-After', async () => {
    const storage = new SyntheticObjectStorage();
    storage.setUnavailable(true);
    const failure = await storage
      .putObject({ key: 'a'.repeat(64), body: Readable.from([Buffer.from('x')]), contentType: 'image/jpeg' })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(StorageError);
    const sent = answer(classify(failure).thrown);
    expect(sent.status).toBe(503);
    expect(sent.body).toEqual({ code: 'storage.unavailable', correlationId: 'corr-12345678' });
    expect(sent.headers['Retry-After']).toBe(5);
  });

  it('it is not auth.unavailable', () => {
    const sent = answer(classify(new StorageError('unavailable', 'x')).thrown);
    expect((sent.body as { code: string }).code).not.toBe('auth.unavailable');
  });

  it('a credential failure answers 503, not 401 or 403', () => {
    const sent = answer(classify(new StorageError('access_denied', 'x')).thrown);
    expect(sent.status).toBe(503);
  });

  it('an unmapped storage error that reaches the filter directly is still 500 internal_error', () => {
    const sent = answer(new StorageError('unknown', 'x'));
    expect(sent.status).toBe(500);
    expect(sent.body).toEqual({ code: 'internal_error', correlationId: 'corr-12345678' });
  });

  it('a delete failure of the synthetic store is not turned into a client error here (the route swallows it)', async () => {
    const storage = new SyntheticObjectStorage();
    storage.failNextDeletes();
    const failure = await storage.deleteObject('k').then(() => undefined, (error: unknown) => error);
    expect(classify(failure).thrown).toBe(failure); // code "unknown": stays the original
  });
});
