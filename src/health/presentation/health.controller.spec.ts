import { ServiceUnavailableException } from '@nestjs/common';
import type { HealthService } from '../application/health.service';
import type { ReadinessReport } from '../domain/health.ports';
import { HealthController } from './health.controller';

const controllerWith = (report: ReadinessReport) =>
  new HealthController({
    live: () => ({ status: 'ok' }),
    ready: () => Promise.resolve(report),
  } as unknown as HealthService);

describe('HealthController', () => {
  it('ready() returns the report when ready', async () => {
    const report: ReadinessReport = {
      status: 'ok',
      dependencies: { database: 'ok', storage: 'disabled' },
    };
    await expect(controllerWith(report).ready()).resolves.toEqual(report);
  });

  it('ready() answers 503 with per-dependency status only when not ready', async () => {
    const report: ReadinessReport = {
      status: 'unavailable',
      dependencies: { database: 'down', storage: 'disabled' },
    };
    const error = await controllerWith(report)
      .ready()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    const exception = error as ServiceUnavailableException;
    expect(exception.getStatus()).toBe(503);
    expect(exception.getResponse()).toEqual(report);
  });
});
