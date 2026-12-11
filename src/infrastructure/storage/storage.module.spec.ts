import type { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../../config/environment.variables';
import { createStorageClient } from './storage.module';

const configWith = (enabled: boolean) =>
  ({
    get: (key: string) => (key === 'STORAGE_ENABLED' ? enabled : 'unused'),
  }) as unknown as ConfigService<EnvironmentVariables, true>;

describe('createStorageClient', () => {
  it('returns null when storage is disabled', () => {
    expect(createStorageClient(configWith(false))).toBeNull();
  });

  it('fails fast naming STORAGE_ENABLED when enabled without an adapter', () => {
    expect(() => createStorageClient(configWith(true))).toThrow(
      /STORAGE_ENABLED/,
    );
  });

  it('does not include any configuration values in the error', () => {
    const config = {
      get: (key: string) =>
        key === 'STORAGE_ENABLED' ? true : 'secret-value-should-not-appear',
    } as unknown as ConfigService<EnvironmentVariables, true>;
    try {
      createStorageClient(config);
      throw new Error('expected a failure');
    } catch (error) {
      expect((error as Error).message).not.toContain(
        'secret-value-should-not-appear',
      );
    }
  });
});
