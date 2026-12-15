import type { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../../config/environment.variables';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { StorageModule, createStorageClient } from './storage.module';
import { STORAGE_CLIENT } from './storage.constants';
import { STORAGE_PORT } from './storage.port';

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

describe('storage fail-fast', () => {
  it('names the missing adapter in the startup error', () => {
    expect(() => createStorageClient(configWith(true))).toThrow(
      /STORAGE_ENABLED is true but no storage adapter/,
    );
  });

  it('starts normally by default (STORAGE_ENABLED=false)', () => {
    expect(() => createStorageClient(configWith(false))).not.toThrow();
  });

  it('registers no implementation of the storage port', () => {
    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      StorageModule,
    ) as { provide: symbol }[];
    const tokens = providers.map((p) => p.provide);
    expect(tokens).toContain(STORAGE_CLIENT);
    expect(tokens).not.toContain(STORAGE_PORT);
  });
});
