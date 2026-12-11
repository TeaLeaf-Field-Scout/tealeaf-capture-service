import type { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../../config/environment.variables';
import { StorageHealthChecker, type BucketReader } from './storage-health.checker';

const config = {
  get: () => 'capture-evidence',
} as unknown as ConfigService<EnvironmentVariables, true>;

describe('StorageHealthChecker', () => {
  it('reports disabled when no client is configured (STORAGE_ENABLED=false)', async () => {
    await expect(new StorageHealthChecker(null, config).check()).resolves.toBe(
      'disabled',
    );
  });

  it('reports ok when the bucket exists', async () => {
    const bucketExists = jest.fn().mockResolvedValue(true);
    const client: BucketReader = { bucketExists };
    await expect(new StorageHealthChecker(client, config).check()).resolves.toBe(
      'ok',
    );
    expect(bucketExists).toHaveBeenCalledWith('capture-evidence');
  });

  it('reports down when the bucket does not exist', async () => {
    const client: BucketReader = { bucketExists: jest.fn().mockResolvedValue(false) };
    await expect(new StorageHealthChecker(client, config).check()).resolves.toBe(
      'down',
    );
  });

  it('reports down when the storage call fails', async () => {
    const client: BucketReader = {
      bucketExists: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    };
    await expect(new StorageHealthChecker(client, config).check()).resolves.toBe(
      'down',
    );
  });
});
