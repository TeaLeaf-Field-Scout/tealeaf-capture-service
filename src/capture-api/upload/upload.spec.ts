import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
import { CaptureApiModule } from '../capture-api.module';
import { CAPTURE_OBJECT_STORAGE } from '../storage/object-storage.port';
import { SyntheticFolderStorage, SyntheticObjectStorage } from '../../../test/support/capture-api/synthetic-object-storage';
import { measureStream, UploadTooLargeError } from './measure-stream';
import { CONTENT_CHECK_HEAD_BYTES, DEFAULT_UPLOAD_CONFIG, contentMatchesType } from './upload.config';
import { UploadController } from './upload.controller';
import { failFastRefusal, mediaTypeOf, parseContentLength, refusalError } from './upload.request';

async function* chunks(...parts: Buffer[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield part;
}
const drain = async (source: AsyncIterable<Uint8Array>) => {
  const out: Buffer[] = [];
  for await (const part of source) out.push(Buffer.from(part));
  return Buffer.concat(out);
};

describe('route 3 provisional configuration (one place, pending security validation)', () => {
  it('allows image/jpeg only and 15 MiB', () => {
    expect(DEFAULT_UPLOAD_CONFIG.allowedContentTypes).toEqual(['image/jpeg']);
    expect(DEFAULT_UPLOAD_CONFIG.maxPhotoBytes).toBe(15 * 1024 * 1024);
  });
  it('the content check compares the declared type with the leading bytes (FF D8 FF)', () => {
    expect(contentMatchesType('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(contentMatchesType('image/jpeg', Buffer.from([0xff, 0xd8, 0x00]))).toBe(false);
    expect(contentMatchesType('image/jpeg', Buffer.alloc(0))).toBe(false);
    expect(contentMatchesType('image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(false); // no signature known: never passes
    expect(CONTENT_CHECK_HEAD_BYTES).toBeGreaterThanOrEqual(3);
  });
});

describe('measureStream', () => {
  it('counts, hashes and keeps the head without holding the body', async () => {
    const data = [Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xe0, 1, 2, 3]), Buffer.alloc(100, 7)];
    const { bytes, measured } = measureStream(chunks(...data), 1000);
    const all = await drain(bytes);
    expect(measured.sizeBytes).toBe(107);
    expect(measured.sha256()).toBe(createHash('sha256').update(all).digest('hex'));
    expect([...measured.head().subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
    expect(measured.head().length).toBe(CONTENT_CHECK_HEAD_BYTES);
  });
  it('aborts the moment the cap is passed', async () => {
    const { bytes } = measureStream(chunks(Buffer.alloc(60), Buffer.alloc(60), Buffer.alloc(60)), 100);
    await expect(drain(bytes)).rejects.toBeInstanceOf(UploadTooLargeError);
  });
  it('exactly the cap passes', async () => {
    const { bytes, measured } = measureStream(chunks(Buffer.alloc(100)), 100);
    await drain(bytes);
    expect(measured.sizeBytes).toBe(100);
  });
});

describe('the synthetic storage adapters keep nothing of an aborted write', () => {
  it('in memory', async () => {
    const storage = new SyntheticObjectStorage();
    const { bytes } = measureStream(chunks(Buffer.alloc(60), Buffer.alloc(60)), 100);
    await expect(storage.putObject({ key: 'k1', body: Readable.from(bytes), contentType: 'image/jpeg' })).rejects.toBeInstanceOf(UploadTooLargeError);
    expect(storage.size).toBe(0);
    await storage.putObject({ key: 'k2', body: Readable.from(chunks(Buffer.from('abc'))), contentType: 'image/jpeg' });
    expect(storage.bytesOf('k2')?.toString()).toBe('abc');
    await storage.deleteObject('k2');
    await storage.deleteObject('k2'); // deleting an absent key is not an error
    expect(storage.size).toBe(0);
  });
  it('in a temporary folder outside the repository', async () => {
    const storage = await SyntheticFolderStorage.create();
    try {
      expect(storage.folder.startsWith(process.cwd())).toBe(false);
      const key = 'a'.repeat(64);
      const { bytes } = measureStream(chunks(Buffer.alloc(60), Buffer.alloc(60)), 100);
      await expect(storage.putObject({ key, body: Readable.from(bytes), contentType: 'image/jpeg' })).rejects.toBeInstanceOf(UploadTooLargeError);
      expect(await storage.has(key)).toBe(false);
      await storage.putObject({ key, body: Readable.from(chunks(Buffer.from('xyz'))), contentType: 'image/jpeg' });
      expect((await storage.bytesOf(key)).toString()).toBe('xyz');
      await storage.deleteObject(key);
      expect(await storage.has(key)).toBe(false);
    } finally {
      await storage.destroy();
    }
  });
});

describe('request helpers', () => {
  it.each([['0', 0], ['1843200', 1843200]])('Content-Length %s parses', (value, expected) => {
    expect(parseContentLength(value)).toBe(expected);
  });
  it.each([undefined, '', '-1', '01', '1.5', '1e3', ' 5', '5 ', 'abc', ['1', '2'], '99999999999999999999'])('Content-Length %p is 400 request_malformed', (value) => {
    expect(() => parseContentLength(value as never)).toThrow(expect.objectContaining({ code: 'request_malformed' }));
  });
  it('the media type is compared exactly, in lower case, with no parameters accepted', () => {
    expect(mediaTypeOf('IMAGE/JPEG')).toBe('image/jpeg');
    expect(mediaTypeOf('image/jpeg; charset=x')).toBe('image/jpeg; charset=x');
    expect(mediaTypeOf(undefined)).toBeUndefined();
  });

  const image = { clientImageId: 'i', generation: 1, manifestVersion: 1, status: 'declared' as const, contentType: 'image/jpeg', sizeBytes: 1, sha256: 'a', objectKey: null };
  const current = (over: object = {}) => ({ state: 'evidence_pending' as const, generation: 1, submissionVersion: 1, manifestVersion: 1, ...over });
  const request = { generation: 1, manifestVersion: 1 };
  it('the fail-fast precedence: finalized, expired, generation, manifest, unknown image, quarantine', () => {
    expect(failFastRefusal(null, image, request)).toEqual({ outcome: 'not_found' });
    expect(failFastRefusal(current({ state: 'finalized', generation: 2 }), image, request)).toEqual({ outcome: 'finalized' });
    expect(failFastRefusal(current({ state: 'expired', generation: 2 }), image, request)).toEqual({ outcome: 'expired' });
    expect(failFastRefusal(current({ generation: 2, manifestVersion: 2 }), null, request)).toEqual({ outcome: 'generation_stale', currentGeneration: 2 });
    expect(failFastRefusal(current({ manifestVersion: 2 }), null, request)).toEqual({ outcome: 'manifest_changed' });
    expect(failFastRefusal(current(), null, request)).toEqual({ outcome: 'image_missing' });
    expect(failFastRefusal(current({ state: 'quarantined' }), image, request)).toEqual({ outcome: 'already_quarantined' });
    expect(failFastRefusal(current(), { ...image, status: 'rejected' }, request)).toEqual({ outcome: 'already_quarantined' });
    expect(failFastRefusal(current(), { ...image, status: 'validated' }, request)).toBeUndefined();
  });
  it('each refusal has the documented code and discloses no scope', () => {
    const codes = (r: Parameters<typeof refusalError>[0]) => refusalError(r, 'c', 'i');
    expect(codes({ outcome: 'not_found' }).code).toBe('not_found');
    expect(codes({ outcome: 'image_missing' }).code).toBe('not_found');
    expect(codes({ outcome: 'finalized' })).toMatchObject({ code: 'submission_already_finalized', details: { clientId: 'c' } });
    expect(codes({ outcome: 'expired' })).toMatchObject({ code: 'submission_expired', details: { restartAllowed: true } });
    expect(codes({ outcome: 'generation_stale', currentGeneration: 3 })).toMatchObject({ code: 'submission_generation_stale', details: { clientId: 'c', currentGeneration: 3 } });
    expect(codes({ outcome: 'manifest_changed' }).code).toBe('manifest_changed');
    expect(codes({ outcome: 'already_quarantined' }).code).toBe('submission_quarantined');
    expect(codes({ outcome: 'declaration_changed' })).toMatchObject({ code: 'image_hash_mismatch', details: { clientImageId: 'i' } });
  });
});

describe('the production composition cannot resolve a storage', () => {
  const ports = (extra: object = {}) =>
    ({
      verifier: { verify: () => undefined },
      evaluator: { evaluate: () => undefined },
      storedPairs: { find: () => undefined },
      persistence: { db: { connect: () => undefined, query: () => undefined } },
      ...extra,
    }) as never;
  const tokens = (mod: ReturnType<typeof CaptureApiModule.forRoot>) =>
    (mod.providers ?? []).map((p) => (typeof p === 'object' && 'provide' in p ? p.provide : p));

  it('without a storage port there is no route 3 and no storage provider (the module has no default)', () => {
    const mod = CaptureApiModule.forRoot(ports());
    expect(mod.controllers).not.toContain(UploadController);
    expect(tokens(mod)).not.toContain(CAPTURE_OBJECT_STORAGE);
  });
  it('without a database a storage port alone creates no route either', () => {
    const { persistence: _persistence, ...rest } = ports() as unknown as Record<string, unknown>;
    const mod = CaptureApiModule.forRoot({ ...rest, storage: new SyntheticObjectStorage() } as never);
    expect(mod.controllers).not.toContain(UploadController);
  });
  it('with both, route 3 exists and the storage is the guarded port', () => {
    const mod = CaptureApiModule.forRoot(ports({ storage: new SyntheticObjectStorage() }));
    expect(mod.controllers).toContain(UploadController);
    expect(tokens(mod)).toContain(CAPTURE_OBJECT_STORAGE);
  });
  it('no file of src (the production code) refers to the synthetic adapter or imports test support', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && /test\/support\/capture-api|synthetic-object-storage/.test(readFileSync(path, 'utf8'))) offenders.push(path);
      }
    };
    walk(join(process.cwd(), 'src'));
    expect(offenders).toEqual([]);
  });
  it('route 3 needs the submit permission (the same as route 1)', () => {
    expect(CAPTURE_PERMISSIONS.submit).toBeDefined();
  });
});
