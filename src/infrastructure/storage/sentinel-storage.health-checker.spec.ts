import { randomBytes } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { FakeObjectStorageClient } from '../../../test/support/storage/fake-object-storage-client';
import { HealthService } from '../../health/application/health.service';
import type { DependencyHealthChecker } from '../../health/domain/health.ports';
import { HealthController } from '../../health/presentation/health.controller';
import { ObjectStorageClientError } from './s3/object-storage-client';
import { S3ObjectStorage } from './s3/s3-object-storage';
import {
  SENTINEL_CACHE_TTL_MS,
  SENTINEL_PROBE_TIMEOUT_MS,
  SentinelStorageHealthChecker,
  type SentinelProbe,
} from './sentinel-storage.health-checker';
import { StorageError, type ObjectMetadata } from './storage.port';

const KEY = 'system/readiness-sentinel';
const META: ObjectMetadata = { key: KEY, contentType: 'text/plain', contentLength: 1, lastModified: new Date(0) };

/** A probe whose answer the test controls, with a call counter. */
function controlledProbe() {
  const state = { calls: 0, keys: [] as string[], next: (): Promise<ObjectMetadata> => Promise.resolve(META) };
  const probe: SentinelProbe = {
    getObjectMetadata: (key: string) => {
      state.calls += 1;
      state.keys.push(key);
      return state.next();
    },
  };
  return { probe, state };
}

function build(over: { timeoutMs?: number; cacheTtlMs?: number } = {}) {
  const { probe, state } = controlledProbe();
  const clock = { now: 1_000_000 };
  const warnings: string[] = [];
  const checker = new SentinelStorageHealthChecker({
    probe,
    sentinelKey: KEY,
    now: () => clock.now,
    logger: { warn: (message) => warnings.push(message) },
    ...over,
  });
  return { checker, state, clock, warnings };
}

describe('SentinelStorageHealthChecker', () => {
  it('uses the provisional defaults: 2 s timeout and a 10 s cache (between 10 and 15 s)', () => {
    expect(SENTINEL_PROBE_TIMEOUT_MS).toBe(2000);
    expect(SENTINEL_CACHE_TTL_MS).toBeGreaterThanOrEqual(10_000);
    expect(SENTINEL_CACHE_TTL_MS).toBeLessThanOrEqual(15_000);
  });

  it('reports "disabled" explicitly when there is no probe, and never calls anything', async () => {
    const checker = new SentinelStorageHealthChecker({ probe: null });
    await expect(checker.check()).resolves.toBe('disabled');
  });

  it('ok when the HEAD of the sentinel succeeds; it asks for exactly the sentinel key', async () => {
    const { checker, state } = build();
    await expect(checker.check()).resolves.toBe('ok');
    expect(state.keys).toEqual([KEY]);
  });

  describe('failures are "down" and only "down"', () => {
    it.each([
      ['the sentinel is missing', new StorageError('not_found', 'x'), 'sentinel_missing'],
      ['the credential is refused', new StorageError('access_denied', 'x'), 'access_denied'],
      ['the storage is unavailable', new StorageError('unavailable', 'x', { reason: 'network' }), 'unavailable'],
      ['the adapter timed out', new StorageError('unavailable', 'x', { reason: 'timeout' }), 'timeout'],
      ['an unknown storage error', new StorageError('unknown', 'x'), 'error'],
      ['a programming error', new TypeError('boom'), 'error'],
    ])('%s', async (_name, error, reason) => {
      const { checker, state, warnings } = build();
      state.next = () => Promise.reject(error);
      await expect(checker.check()).resolves.toBe('down');
      expect(warnings).toEqual([`Storage readiness: down reason=${reason}`]);
    });

    it('a probe that throws synchronously is down', async () => {
      const checker = new SentinelStorageHealthChecker({
        probe: { getObjectMetadata: () => { throw new TypeError('sync'); } },
        sentinelKey: KEY,
        logger: { warn: () => undefined },
      });
      await expect(checker.check()).resolves.toBe('down');
    });
  });

  it('a probe that never answers is down after the timeout', async () => {
    const { checker, state, warnings } = build({ timeoutMs: 30 });
    state.next = () => new Promise(() => undefined);
    await expect(checker.check()).resolves.toBe('down');
    expect(warnings).toEqual(['Storage readiness: down reason=timeout']);
  });

  describe('caching', () => {
    it('reuses the result within the TTL and probes again after it', async () => {
      const { checker, state, clock } = build();
      await checker.check();
      clock.now += SENTINEL_CACHE_TTL_MS - 1;
      await checker.check();
      expect(state.calls).toBe(1);
      clock.now += 1;
      await checker.check();
      expect(state.calls).toBe(2);
    });

    it('a failure is cached too, so a failing storage is not hammered', async () => {
      const { checker, state } = build();
      state.next = () => Promise.reject(new StorageError('unavailable', 'x'));
      await checker.check();
      await checker.check();
      await checker.check();
      expect(state.calls).toBe(1);
    });

    it('recovers after the TTL: down, then ok, with one log line per change', async () => {
      const { checker, state, clock, warnings } = build();
      state.next = () => Promise.reject(new StorageError('unavailable', 'x', { reason: 'network' }));
      await expect(checker.check()).resolves.toBe('down');
      state.next = () => Promise.resolve(META);
      await expect(checker.check()).resolves.toBe('down'); // still cached
      clock.now += SENTINEL_CACHE_TTL_MS;
      await expect(checker.check()).resolves.toBe('ok');
      await expect(checker.check()).resolves.toBe('ok');
      expect(warnings).toEqual(['Storage readiness: down reason=unavailable', 'Storage readiness: recovered']);
    });

    it('also goes ok to down after the TTL', async () => {
      const { checker, state, clock } = build();
      await expect(checker.check()).resolves.toBe('ok');
      state.next = () => Promise.reject(new StorageError('unavailable', 'x'));
      clock.now += SENTINEL_CACHE_TTL_MS;
      await expect(checker.check()).resolves.toBe('down');
    });

    it('concurrent checks share ONE probe', async () => {
      const { checker, state } = build();
      let release!: () => void;
      state.next = () => new Promise<ObjectMetadata>((resolve) => { release = () => resolve(META); });
      const all = Promise.all([checker.check(), checker.check(), checker.check(), checker.check()]);
      release();
      expect(await all).toEqual(['ok', 'ok', 'ok', 'ok']);
      expect(state.calls).toBe(1);
    });

    it('a late answer of an abandoned (timed-out) probe does not change the cached result', async () => {
      const { checker, state } = build({ timeoutMs: 20 });
      let late!: () => void;
      state.next = () => new Promise<ObjectMetadata>((resolve) => { late = () => resolve(META); });
      await expect(checker.check()).resolves.toBe('down');
      late();
      await new Promise((resolve) => setImmediate(resolve));
      await expect(checker.check()).resolves.toBe('down'); // still the cached timeout, until the TTL
      expect(state.calls).toBe(1);
    });
  });

  describe('sentinel key rules', () => {
    it.each(['', 'readiness', 'system/', 'system/../x', '/system/x', randomBytes(32).toString('hex'), 'systemx/a', 'system/a b'])(
      'refuses the key %p when a probe is set, without echoing it',
      (key) => {
        const attempt = () => new SentinelStorageHealthChecker({ probe: controlledProbe().probe, sentinelKey: key });
        expect(attempt).toThrow(/sentinel key/);
        try { attempt(); } catch (error) { if (key.length > 12) expect((error as Error).message).not.toContain(key); }
      },
    );
    it('requires a key when a probe is set', () => {
      expect(() => new SentinelStorageHealthChecker({ probe: controlledProbe().probe })).toThrow(/sentinel key/);
    });
    it('needs no key when storage is disabled', () => {
      expect(() => new SentinelStorageHealthChecker({ probe: null })).not.toThrow();
    });
  });

  describe('read-only against the real adapter and a fake client', () => {
    const adapter = (client: FakeObjectStorageClient) => new S3ObjectStorage({ client, requestTimeoutMs: 1000, putDeadlineMs: 5000 });

    it('performs HEAD only: no put, no delete, nothing created or changed', async () => {
      const client = new FakeObjectStorageClient();
      client.seed(KEY, 4);
      const before = [...client.objects.entries()];
      const checker = new SentinelStorageHealthChecker({ probe: adapter(client), sentinelKey: KEY, logger: { warn: () => undefined } });
      await expect(checker.check()).resolves.toBe('ok');
      expect(client.calls).toEqual([{ operation: 'head', key: KEY }]);
      expect([...client.objects.entries()]).toEqual(before);
    });

    it('a missing sentinel (not provisioned) is down and nothing is created', async () => {
      const client = new FakeObjectStorageClient();
      const checker = new SentinelStorageHealthChecker({ probe: adapter(client), sentinelKey: KEY, logger: { warn: () => undefined } });
      await expect(checker.check()).resolves.toBe('down');
      expect(client.countOf('put')).toBe(0);
      expect(client.objects.size).toBe(0);
    });

    it('a refused credential and a transport failure are both down', async () => {
      for (const kind of ['permission', 'credentials', 'network', 'timeout'] as const) {
        const client = new FakeObjectStorageClient();
        client.headBehavior = () => Promise.reject(new ObjectStorageClientError(kind));
        const checker = new SentinelStorageHealthChecker({ probe: adapter(client), sentinelKey: KEY, logger: { warn: () => undefined } });
        await expect(checker.check()).resolves.toBe('down');
      }
    });
  });

  it('nothing sensitive reaches the log: only fixed reasons', async () => {
    const { checker, state, warnings } = build();
    state.next = () => Promise.reject(new Error('AKIAEXAMPLE https://private-host.example.test/?X-Amz-Signature=deadbeef'));
    await checker.check();
    expect(warnings.join('\n')).not.toMatch(/AKIA|private-host|deadbeef|X-Amz/);
    expect(warnings.join('\n')).not.toContain(KEY);
  });
});

describe('with the existing health service (not registered: built by hand)', () => {
  const database: DependencyHealthChecker = { check: () => Promise.resolve('ok') };
  const wire = (storage: DependencyHealthChecker) => {
    const service = new HealthService(database, storage, 2000);
    return { service, controller: new HealthController(service) };
  };

  it('storage down -> readiness "unavailable", which the existing controller answers as HTTP 503; recovery -> ok', async () => {
    const { checker, state, clock } = build();
    const { service, controller } = wire(checker);
    state.next = () => Promise.reject(new StorageError('unavailable', 'x'));
    expect(await service.ready()).toEqual({ status: 'unavailable', dependencies: { database: 'ok', storage: 'down' } });
    const error = await controller.ready().then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getStatus()).toBe(503);
    state.next = () => Promise.resolve(META);
    clock.now += SENTINEL_CACHE_TTL_MS;
    expect(await service.ready()).toEqual({ status: 'ok', dependencies: { database: 'ok', storage: 'ok' } });
  });

  it('liveness is independent of storage: it never calls the probe', () => {
    const { checker, state } = build();
    state.next = () => Promise.reject(new StorageError('unavailable', 'x'));
    const { service, controller } = wire(checker);
    expect(service.live()).toEqual({ status: 'ok' });
    expect(controller.live()).toEqual({ status: 'ok' });
    expect(state.calls).toBe(0);
  });

  it('disabled storage is reported explicitly as "disabled" (the existing service accepts it)', async () => {
    const { service } = wire(new SentinelStorageHealthChecker({ probe: null }));
    expect(await service.ready()).toEqual({ status: 'ok', dependencies: { database: 'ok', storage: 'disabled' } });
  });
});
