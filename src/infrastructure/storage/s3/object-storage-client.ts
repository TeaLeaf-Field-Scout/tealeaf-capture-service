import type { Readable } from 'node:stream';

/**
 * The LOCAL, minimal client interface of the S3-style adapter (B3 slice 4). It is the only thing the adapter knows
 * about a storage transport. No SDK is imported or installed: a later, thin wrapper around a real SDK implements it
 * (slice 5 and later, not authorized yet). All policy lives in the adapter and is tested with a fake client:
 * key rules, byte counting against the declared length, source-error preservation, error mapping, no retry.
 *
 * Contract for an implementation:
 * - `put` sends ONE single request (no multipart) and streams the body. It MUST NOT retry: the body is a consumed,
 *   non-replayable stream. (With a real SDK this means a single attempt for PutObject. UNVERIFIED until slice 6.)
 * - Failures are thrown as `ObjectStorageClientError` with a `kind`. The wrapper must NOT copy provider messages,
 *   request ids, endpoints or credentials into the error.
 * - TLS verification is never switched off by a client.
 * - `signal` is aborted when the adapter gives up (deadline); an implementation should stop work, but the adapter does
 *   not rely on it.
 */
export interface PutObjectRequest {
  readonly key: string;
  readonly body: Readable;
  /** Exact byte length of the body (also sent as Content-Length). */
  readonly contentLength: number;
  readonly contentType: string;
  /** The overall deadline of this PUT, in ms (PROVISIONAL, STORAGE_PUT_DEADLINE_MS). */
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}

export interface HeadObjectRequest {
  readonly key: string;
  /** PROVISIONAL, STORAGE_REQUEST_TIMEOUT_MS or the readiness timeout. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface DeleteObjectRequest {
  readonly key: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface HeadObjectResult {
  readonly contentLength: number;
  readonly contentType?: string;
  readonly etag?: string;
  readonly lastModified?: Date;
}

export interface ObjectStorageClient {
  put(request: PutObjectRequest): Promise<{ readonly etag?: string }>;
  /** Read-only metadata of one object. Rejects with kind "not_found" when it is missing. */
  head(request: HeadObjectRequest): Promise<HeadObjectResult>;
  /** Rejects with kind "not_found" for a missing key (the adapter treats it as success). */
  delete(request: DeleteObjectRequest): Promise<void>;
}

/** What a transport failure means, in a fixed vocabulary. The adapter maps it to a `StorageError`. */
export type ObjectStorageClientErrorKind =
  | 'timeout'
  | 'network'
  | 'throttled'
  | 'server'
  | 'credentials'
  | 'permission'
  | 'bucket_missing'
  | 'not_found'
  | 'bad_request'
  | 'unknown';

export class ObjectStorageClientError extends Error {
  constructor(readonly kind: ObjectStorageClientErrorKind) {
    // The message is built from the kind only: it can never carry a provider message or a value.
    super(`object storage client error: ${kind}`);
    this.name = 'ObjectStorageClientError';
  }
}
