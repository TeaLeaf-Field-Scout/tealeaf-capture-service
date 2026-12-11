import { Inject, Injectable } from '@nestjs/common';
import {
  DATABASE_HEALTH_CHECKER,
  HEALTH_TIMEOUT_MS,
  STORAGE_HEALTH_CHECKER,
  type DependencyHealthChecker,
  type DependencyStatus,
  type ReadinessReport,
} from '../domain/health.ports';

@Injectable()
export class HealthService {
  constructor(
    @Inject(DATABASE_HEALTH_CHECKER)
    private readonly database: DependencyHealthChecker,
    @Inject(STORAGE_HEALTH_CHECKER)
    private readonly storage: DependencyHealthChecker,
    @Inject(HEALTH_TIMEOUT_MS) private readonly timeoutMs: number,
  ) {}

  /** Liveness: the process is up. No dependency checks. */
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Readiness: PostgreSQL must be ok; storage may be ok or disabled. */
  async ready(): Promise<ReadinessReport> {
    const [database, storage] = await Promise.all([
      this.checkWithTimeout(this.database),
      this.checkWithTimeout(this.storage),
    ]);
    const isReady = database === 'ok' && (storage === 'ok' || storage === 'disabled');
    return {
      status: isReady ? 'ok' : 'unavailable',
      dependencies: { database, storage },
    };
  }

  private async checkWithTimeout(
    checker: DependencyHealthChecker,
  ): Promise<DependencyStatus> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<DependencyStatus>((resolve) => {
      timer = setTimeout(() => resolve('down'), this.timeoutMs);
    });
    try {
      return await Promise.race([
        checker.check().catch((): DependencyStatus => 'down'),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
