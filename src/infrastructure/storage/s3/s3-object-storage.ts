import { Readable } from 'node:stream';
import {
  type CreateReadUrlInput,
  type GetObjectResult,
  type ObjectMetadata,
  type ObjectStoragePort,
  type PutObjectInput,
  StorageError,
} from '../storage.port';
import { ObjectStorageClientError, type ObjectStorageClient } from './object-storage-client';
import { mapClientError, STORAGE_MESSAGES, type StorageOperationKind } from './s3-error-mapper';
import { isSystemKey, isValidObjectKey } from './storage-key';

export interface S3ObjectStorageOptions {
  readonly client: ObjectStorageClient;
  /** PROVISIONAL (STORAGE_REQUEST_TIMEOUT_MS): the timeout of HEAD and DELETE. */
  readonly requestTimeoutMs: number;
  /** PROVISIONAL (STORAGE_PUT_DEADLINE_MS): the overall deadline of one PUT, including the time the source needs. */
  readonly putDeadlineMs: number;
  readonly now?: () => Date;
}

/**
 * Provider-independent S3-style adapter behind the product-neutral `ObjectStoragePort` (B3 slice 4). ISOLATED: it is
 * not registered in any module, imports no SDK, and talks to storage only through the local `ObjectStorageClient`.
 *
 * Rules:
 * - Keys follow the port rules (storage-key.ts). A key under "system/" (the readiness sentinel) can be read (HEAD)
 *   but never written or deleted through this adapter.
 * - ONE streamed PUT, never buffered whole, and NO retry: the stream is consumed. A new attempt needs a NEW key and
 *   is the caller's job. A failed or timed-out PUT does not prove that no object exists (`outcomeUnknown`); the
 *   adapter never deletes or overwrites anything on its own.
 * - The bytes are counted against the declared length. A mismatch is `invalid_request`.
 * - An error raised by the SOURCE stream (oversize, dropped connection) is rethrown as the ORIGINAL object, even when
 *   the transport fails too, so the route keeps answering 413 and 400 exactly as before. An error caused by the
 *   transport or by this adapter is never reported as a source error.
 * - Failures carry fixed messages and a fixed reason only. Provider messages, endpoints and credentials are dropped.
 * - `getObject` and `createReadUrl` are NOT available (no read functionality, no signed URLs in this slice).
 */
export class S3ObjectStorage implements ObjectStoragePort {
  private readonly now: () => Date;

  constructor(private readonly options: S3ObjectStorageOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async putObject(input: PutObjectInput): Promise<ObjectMetadata> {
    this.assertWritableKey(input.key);
    const declared = this.declaredLength(input);
    const source = Buffer.isBuffer(input.body) ? Readable.from([input.body]) : input.body;

    // One state object (assigned from the generator and the timer, read after the await).
    const state: {
      ownError: StorageError | undefined;
      sourceFailure: { readonly error: unknown } | undefined;
      bytes: number;
      completed: boolean;
    } = { ownError: undefined, sourceFailure: undefined, bytes: 0, completed: false };
    const lengthMismatch = (): StorageError =>
      new StorageError('invalid_request', STORAGE_MESSAGES.invalid_request, { reason: 'length_mismatch' });

    // The counting body. It reads the source through an iterator that does NOT destroy the source when the transport
    // stops early, so a failed PUT never closes the caller's request socket (the route still has to answer).
    async function* counted(): AsyncGenerator<Buffer> {
      try {
        for await (const raw of source.iterator({ destroyOnReturn: false })) {
          const chunk = typeof raw === 'string' ? Buffer.from(raw) : (raw as Uint8Array);
          state.bytes += chunk.byteLength;
          if (state.bytes > declared) {
            state.ownError = lengthMismatch();
            throw state.ownError;
          }
          yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        }
      } catch (error) {
        // Only an error that came out of the source itself is a source failure.
        if (error !== state.ownError) state.sourceFailure ??= { error };
        throw error;
      }
      if (state.bytes !== declared) {
        state.ownError = lengthMismatch();
        throw state.ownError;
      }
      state.completed = true;
    }
    const body = Readable.from(counted(), { objectMode: false });
    // The failure reaches the caller through the rejected PUT (or the source error); a stream 'error' event with no
    // listener would crash the process, so the body always has one.
    body.on('error', () => undefined);

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        state.ownError = new StorageError('unavailable', STORAGE_MESSAGES.unavailable, { reason: 'timeout', outcomeUnknown: true });
        controller.abort();
        body.destroy();
        reject(state.ownError);
      }, this.options.putDeadlineMs);
    });
    try {
      const result = await Promise.race([
        this.options.client.put({
          key: input.key,
          body,
          contentLength: declared,
          contentType: input.contentType,
          deadlineMs: this.options.putDeadlineMs,
          signal: controller.signal,
        }),
        deadline,
      ]);
      if (state.sourceFailure) throw state.sourceFailure.error;
      if (!state.completed) {
        // The transport said "done" without reading the whole body: never report that as a stored object.
        throw new StorageError('unknown', STORAGE_MESSAGES.unknown, { outcomeUnknown: true });
      }
      return {
        key: input.key,
        contentType: input.contentType,
        contentLength: declared,
        lastModified: this.now(),
        ...(result.etag === undefined ? {} : { etag: result.etag }),
      };
    } catch (error) {
      // Precedence: the source's own error, then this adapter's own (length, deadline), then the transport's.
      if (state.sourceFailure) throw state.sourceFailure.error;
      if (state.ownError) throw state.ownError;
      throw mapClientError(error, 'put');
    } finally {
      clearTimeout(timer);
      body.destroy();
    }
  }

  async getObjectMetadata(key: string): Promise<ObjectMetadata> {
    this.assertKey(key);
    const head = await this.run('head', (signal) =>
      this.options.client.head({ key, timeoutMs: this.options.requestTimeoutMs, signal }),
    );
    return {
      key,
      contentType: head.contentType ?? 'application/octet-stream',
      contentLength: head.contentLength,
      lastModified: head.lastModified ?? this.now(),
      ...(head.etag === undefined ? {} : { etag: head.etag }),
    };
  }

  /** Idempotent: a missing object is success. One attempt, no retry. */
  async deleteObject(key: string): Promise<void> {
    this.assertWritableKey(key);
    try {
      await this.run('delete', (signal) =>
        this.options.client.delete({ key, timeoutMs: this.options.requestTimeoutMs, signal }),
      );
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') return;
      throw error;
    }
  }

  getObject(): Promise<GetObjectResult> {
    return Promise.reject(new StorageError('unknown', STORAGE_MESSAGES.not_implemented));
  }

  createReadUrl(_input: CreateReadUrlInput): Promise<string> {
    return Promise.reject(new StorageError('unknown', STORAGE_MESSAGES.not_implemented));
  }

  /** Runs a replayable, body-less request under the request timeout and maps its failure. */
  private async run<T>(operation: StorageOperationKind, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ObjectStorageClientError('timeout'));
      }, this.options.requestTimeoutMs);
    });
    try {
      return await Promise.race([call(controller.signal), timeout]);
    } catch (error) {
      throw mapClientError(error, operation);
    } finally {
      clearTimeout(timer);
    }
  }

  private assertKey(key: string): void {
    if (!isValidObjectKey(key)) throw new StorageError('invalid_key', STORAGE_MESSAGES.invalid_key);
  }

  /** Writing or deleting needs a valid key outside the protected system area (the sentinel). */
  private assertWritableKey(key: string): void {
    this.assertKey(key);
    if (isSystemKey(key)) throw new StorageError('invalid_key', STORAGE_MESSAGES.invalid_key);
  }

  private declaredLength(input: PutObjectInput): number {
    const mismatch = (): StorageError =>
      new StorageError('invalid_request', STORAGE_MESSAGES.invalid_request, { reason: 'length_mismatch' });
    if (Buffer.isBuffer(input.body)) {
      if (input.contentLength !== undefined && input.contentLength !== input.body.length) throw mismatch();
      return input.body.length;
    }
    const declared = input.contentLength;
    if (declared === undefined || !Number.isSafeInteger(declared) || declared < 0) throw mismatch();
    return declared;
  }
}
