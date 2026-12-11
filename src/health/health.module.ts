import { Module } from '@nestjs/common';
import { PostgresHealthChecker } from '../infrastructure/database/postgres-health.checker';
import { StorageHealthChecker } from '../infrastructure/storage/storage-health.checker';
import { StorageModule } from '../infrastructure/storage/storage.module';
import { HealthService } from './application/health.service';
import {
  DATABASE_HEALTH_CHECKER,
  HEALTH_TIMEOUT_MS,
  STORAGE_HEALTH_CHECKER,
} from './domain/health.ports';
import { HealthController } from './presentation/health.controller';

@Module({
  imports: [StorageModule],
  controllers: [HealthController],
  providers: [
    HealthService,
    { provide: DATABASE_HEALTH_CHECKER, useClass: PostgresHealthChecker },
    { provide: STORAGE_HEALTH_CHECKER, useClass: StorageHealthChecker },
    { provide: HEALTH_TIMEOUT_MS, useValue: 2000 },
  ],
})
export class HealthModule {}
