import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import {
  type CreateReadUrlInput,
  type GetObjectResult,
  type ObjectMetadata,
  type ObjectStoragePort,
  type PutObjectInput,
  StorageError,
} from './storage.port';

export type StorageOperation = keyof ObjectStoragePort;

/** A held call: `reached` resolves once a call is waiting, `release` lets it run. */
export interface Hold {
  readonly reached: Promise<void>;
  release(): void;
}

interface Gate {
  arrive(): void;
  readonly released: Promise<void>;
}

interface StoredObject {
  readonly body: Buffer;
  readonly metadata: ObjectMetadata;
}

/**
 * FOR TESTS ONLY. In-memory ObjectStoragePort with hooks to interleave calls and fail
 * them. Never register it in a module.
 */
export class SyntheticObjectStorage implements ObjectStoragePort {
  readonly calls: Record<StorageOperation, number> = {
    putObject: 0,
    getObject: 0,
    getObjectMetadata: 0,
    deleteObject: 0,
    createReadUrl: 0,
  };
  private readonly objects = new Map<string, StoredObject>();
  private readonly gates = new Map<StorageOperation, Gate[]>();
  private failingDeletes = 0;
  private unavailable = false;

  /**
   * Holds the next not-yet-held call of an operation. It has no effect until released,
   * so holding putObject simulates a delayed write.
   */
  hold(operation: StorageOperation): Hold {
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const queue = this.gates.get(operation) ?? [];
    this.gates.set(operation, [...queue, { arrive, released }]);
    return { reached, release };
  }

  failNextDeletes(count = 1): void {
    this.failingDeletes = count;
  }

  setUnavailable(unavailable: boolean): void {
    this.unavailable = unavailable;
  }

  /** Test inspection; not counted and not affected by hooks. */
  has(key: string): boolean {
    return this.objects.has(key);
  }

  async putObject(input: PutObjectInput): Promise<ObjectMetadata> {
    await this.enter('putObject');
    const body = Buffer.isBuffer(input.body)
      ? Buffer.from(input.body)
      : await buffer(input.body);
    const metadata: ObjectMetadata = {
      key: input.key,
      contentType: input.contentType,
      contentLength: body.length,
      lastModified: new Date(0),
    };
    this.objects.set(input.key, { body, metadata });
    return metadata;
  }

  async getObject(key: string): Promise<GetObjectResult> {
    await this.enter('getObject');
    const { body, metadata } = this.find(key);
    return { metadata, stream: Readable.from([Buffer.from(body)]) };
  }

  async getObjectMetadata(key: string): Promise<ObjectMetadata> {
    await this.enter('getObjectMetadata');
    return this.find(key).metadata;
  }

  async deleteObject(key: string): Promise<void> {
    await this.enter('deleteObject');
    if (this.failingDeletes > 0) {
      this.failingDeletes -= 1;
      throw new StorageError('unknown', 'Synthetic delete failure');
    }
    this.objects.delete(key);
  }

  async createReadUrl(input: CreateReadUrlInput): Promise<string> {
    await this.enter('createReadUrl');
    this.find(input.key);
    return `synthetic://read/${input.key}?expires=${input.expiresInSeconds}`;
  }

  private async enter(operation: StorageOperation): Promise<void> {
    this.calls[operation] += 1;
    const gate = this.gates.get(operation)?.shift();
    if (gate) {
      gate.arrive();
      await gate.released;
    }
    if (this.unavailable) {
      throw new StorageError('unavailable', 'Synthetic store unavailable');
    }
  }

  private find(key: string): StoredObject {
    const stored = this.objects.get(key);
    if (!stored) throw new StorageError('not_found', 'Object not found');
    return stored;
  }
}
