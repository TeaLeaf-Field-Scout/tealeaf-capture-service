import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../../config/environment.variables';
import type {
  DependencyHealthChecker,
  DependencyStatus,
} from '../../health/domain/health.ports';
import { STORAGE_CLIENT } from './storage.constants';

/** The only storage capability the health check needs. A concrete adapter comes with the storage decision. */
export interface BucketReader {
  bucketExists(bucket: string): Promise<boolean>;
}

@Injectable()
export class StorageHealthChecker implements DependencyHealthChecker {
  constructor(
    @Inject(STORAGE_CLIENT) private readonly client: BucketReader | null,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {}

  async check(): Promise<DependencyStatus> {
    if (this.client === null) {
      return 'disabled';
    }
    try {
      const exists = await this.client.bucketExists(
        this.config.get('STORAGE_BUCKET', { infer: true }),
      );
      return exists ? 'ok' : 'down';
    } catch {
      return 'down';
    }
  }
}
