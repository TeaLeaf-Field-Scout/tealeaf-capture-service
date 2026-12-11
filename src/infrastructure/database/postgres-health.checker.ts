import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import type {
  DependencyHealthChecker,
  DependencyStatus,
} from '../../health/domain/health.ports';
import { PG_POOL } from './database.constants';

@Injectable()
export class PostgresHealthChecker implements DependencyHealthChecker {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async check(): Promise<DependencyStatus> {
    try {
      await this.pool.query('SELECT 1');
      return 'ok';
    } catch {
      return 'down';
    }
  }
}
