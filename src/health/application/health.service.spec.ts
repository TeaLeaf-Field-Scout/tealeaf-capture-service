import type {
  DependencyHealthChecker,
  DependencyStatus,
} from '../domain/health.ports';
import { HealthService } from './health.service';

const checker = (
  result: DependencyStatus | Error | 'never',
): DependencyHealthChecker => ({
  check: () => {
    if (result === 'never') return new Promise<DependencyStatus>(() => {});
    if (result instanceof Error) return Promise.reject(result);
    return Promise.resolve(result);
  },
});

const service = (
  database: DependencyStatus | Error | 'never',
  storage: DependencyStatus | Error | 'never',
  timeoutMs = 20,
) => new HealthService(checker(database), checker(storage), timeoutMs);

describe('HealthService', () => {
  it('live() reports ok without checking dependencies', () => {
    expect(service('down', 'down').live()).toEqual({ status: 'ok' });
  });

  it('is ready when database is ok and storage is ok', async () => {
    await expect(service('ok', 'ok').ready()).resolves.toEqual({
      status: 'ok',
      dependencies: { database: 'ok', storage: 'ok' },
    });
  });

  it('is ready when storage is disabled', async () => {
    await expect(service('ok', 'disabled').ready()).resolves.toEqual({
      status: 'ok',
      dependencies: { database: 'ok', storage: 'disabled' },
    });
  });

  it('is unavailable when the database is down', async () => {
    const report = await service('down', 'disabled').ready();
    expect(report.status).toBe('unavailable');
    expect(report.dependencies.database).toBe('down');
  });

  it('is unavailable when enabled storage is down', async () => {
    const report = await service('ok', 'down').ready();
    expect(report.status).toBe('unavailable');
    expect(report.dependencies.storage).toBe('down');
  });

  it('reports down (not an error detail) when a checker throws', async () => {
    const report = await service(new Error('driver says secret host'), 'disabled').ready();
    expect(report.dependencies.database).toBe('down');
    expect(JSON.stringify(report)).not.toContain('secret host');
  });

  it('reports down when a checker exceeds the timeout', async () => {
    const report = await service('never', 'disabled', 20).ready();
    expect(report.dependencies.database).toBe('down');
    expect(report.status).toBe('unavailable');
  });
});
