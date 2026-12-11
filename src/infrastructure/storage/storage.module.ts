import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../../config/environment.variables';
import type { BucketReader } from './storage-health.checker';
import { STORAGE_CLIENT } from './storage.constants';

/**
 * Object storage is pending a team decision, so no storage client package is installed
 * and the concrete adapter does not exist yet. It is added together with that decision.
 *
 * - STORAGE_ENABLED=false (default): the client is null and the health check reports "disabled".
 * - STORAGE_ENABLED=true: startup fails fast, because there is no adapter to enable.
 */
export function createStorageClient(
  config: ConfigService<EnvironmentVariables, true>,
): BucketReader | null {
  if (!config.get('STORAGE_ENABLED', { infer: true })) {
    return null;
  }
  throw new Error(
    'STORAGE_ENABLED is true but no storage adapter is installed yet. ' +
      'Set STORAGE_ENABLED=false until the storage decision adds an adapter.',
  );
}

@Module({
  providers: [
    {
      provide: STORAGE_CLIENT,
      inject: [ConfigService],
      useFactory: createStorageClient,
    },
  ],
  exports: [STORAGE_CLIENT],
})
export class StorageModule {}
