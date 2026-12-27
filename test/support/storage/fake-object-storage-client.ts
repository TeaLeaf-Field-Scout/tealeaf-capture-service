import {
  ObjectStorageClientError,
  type DeleteObjectRequest,
  type HeadObjectRequest,
  type HeadObjectResult,
  type ObjectStorageClient,
  type PutObjectRequest,
} from '../../../src/infrastructure/storage/s3/object-storage-client';

type Operation = 'put' | 'head' | 'delete';

/**
 * A fake of the local ObjectStorageClient for tests. In memory, no network. It reads a PUT body like a real transport
 * does (to the end, chunk by chunk) unless a test installs its own behaviour. It proves adapter policy only; it says
 * nothing about a real SDK or provider.
 */
export class FakeObjectStorageClient implements ObjectStorageClient {
  readonly calls: Array<{ operation: Operation; key: string }> = [];
  readonly objects = new Map<string, { bytes: number; contentType: string }>();
  readonly putRequests: PutObjectRequest[] = [];
  lastChunkCount = 0;
  /** Replaces the PUT behaviour. `consume` reads the body to the end and returns the byte count. */
  putBehavior?: (request: PutObjectRequest, consume: () => Promise<number>) => Promise<{ etag?: string }>;
  headBehavior?: (request: HeadObjectRequest) => Promise<HeadObjectResult>;
  deleteBehavior?: (request: DeleteObjectRequest) => Promise<void>;

  countOf(operation: Operation): number {
    return this.calls.filter((call) => call.operation === operation).length;
  }

  seed(key: string, contentLength = 1, contentType = 'text/plain'): void {
    this.objects.set(key, { bytes: contentLength, contentType });
  }

  async put(request: PutObjectRequest): Promise<{ etag?: string }> {
    this.calls.push({ operation: 'put', key: request.key });
    this.putRequests.push(request);
    const consume = async (): Promise<number> => {
      let total = 0;
      let chunks = 0;
      for await (const chunk of request.body) {
        total += (chunk as Buffer).byteLength;
        chunks += 1;
      }
      this.lastChunkCount = chunks;
      return total;
    };
    if (this.putBehavior) return this.putBehavior(request, consume);
    const bytes = await consume();
    this.objects.set(request.key, { bytes, contentType: request.contentType });
    return { etag: '"fake-etag"' };
  }

  async head(request: HeadObjectRequest): Promise<HeadObjectResult> {
    this.calls.push({ operation: 'head', key: request.key });
    if (this.headBehavior) return this.headBehavior(request);
    const stored = this.objects.get(request.key);
    if (!stored) throw new ObjectStorageClientError('not_found');
    return { contentLength: stored.bytes, contentType: stored.contentType, etag: '"fake-etag"', lastModified: new Date(0) };
  }

  async delete(request: DeleteObjectRequest): Promise<void> {
    this.calls.push({ operation: 'delete', key: request.key });
    if (this.deleteBehavior) return this.deleteBehavior(request);
    if (!this.objects.delete(request.key)) throw new ObjectStorageClientError('not_found');
  }
}
