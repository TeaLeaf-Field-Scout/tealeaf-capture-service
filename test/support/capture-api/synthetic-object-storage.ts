import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ObjectStorage } from '../../../src/capture-api/storage/object-storage.port';
import type { ObjectMetadata, PutObjectInput } from '../../../src/infrastructure/storage/storage.port';

/**
 * Synthetic object storage for tests and the later development-only entrypoint. In memory, no network, no
 * product. Production wiring never imports this file (test support lives outside src; a spec proves that the
 * module has no default storage). Real storage semantics (put-if-absent, signed links) wait for B3.
 */
export class SyntheticObjectStorage implements ObjectStorage {
  private readonly objects = new Map<string, Buffer>();
  /** Every call, in order, for assertions: `write:<key>`, `delete:<key>`. */
  readonly calls: string[] = [];
  /** Optional hooks: run after the bytes were consumed (before `write` resolves) or before `delete`. */
  onAfterWrite?: (key: string) => Promise<void>;
  failNextDelete = false;
  failNextWrite = false;

  async putObject(input: PutObjectInput): Promise<ObjectMetadata> {
    this.calls.push(`write:${input.key}`);
    // A failing source rejects here and leaves nothing stored.
    const body = Buffer.isBuffer(input.body) ? Buffer.from(input.body) : await buffer(input.body);
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('synthetic storage write failure');
    }
    this.objects.set(input.key, body);
    await this.onAfterWrite?.(input.key);
    return { key: input.key, contentType: input.contentType, contentLength: body.length, lastModified: new Date(0) };
  }

  async deleteObject(key: string): Promise<void> {
    this.calls.push(`delete:${key}`);
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error('synthetic storage delete failure');
    }
    this.objects.delete(key);
  }

  has(key: string): boolean {
    return this.objects.has(key);
  }
  get keys(): string[] {
    return [...this.objects.keys()];
  }
  bytesOf(key: string): Buffer | undefined {
    return this.objects.get(key);
  }
  get size(): number {
    return this.objects.size;
  }
}

/** Dev-only variant: files in a fresh temporary folder OUTSIDE the repository (the OS temp directory). */
export class SyntheticFolderStorage implements ObjectStorage {
  private constructor(readonly folder: string) {}

  static async create(): Promise<SyntheticFolderStorage> {
    return new SyntheticFolderStorage(await mkdtemp(join(tmpdir(), 'capture-synthetic-')));
  }

  private path(key: string): string {
    if (!/^[0-9a-f]{64}$|^[0-9a-f-]{36}$/.test(key)) throw new Error('synthetic folder storage accepts random hex or uuid keys only');
    return join(this.folder, key);
  }

  async putObject(input: PutObjectInput): Promise<ObjectMetadata> {
    await mkdir(this.folder, { recursive: true });
    const file = this.path(input.key);
    const out = createWriteStream(file);
    let length = 0;
    try {
      const source: AsyncIterable<Uint8Array> = Buffer.isBuffer(input.body) ? Readable.from([input.body]) : input.body;
      for await (const chunk of source) {
        length += chunk.byteLength;
        if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
      }
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
    } catch (error) {
      out.destroy();
      await rm(file, { force: true });
      throw error;
    }
    return { key: input.key, contentType: input.contentType, contentLength: length, lastModified: new Date(0) };
  }

  async deleteObject(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  async has(key: string): Promise<boolean> {
    return stat(this.path(key)).then(() => true, () => false);
  }
  async bytesOf(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }
  async destroy(): Promise<void> {
    await rm(this.folder, { recursive: true, force: true });
  }
}
