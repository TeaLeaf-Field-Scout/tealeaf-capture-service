import type { ArgumentsHost } from '@nestjs/common';
import type { Pool } from 'pg';
import { CaptureApiExceptionFilter } from '../capture-api/pipeline/capture-api-exception.filter';
import { classifyStoragePutFailure } from '../capture-api/storage/map-storage-failure';
import { mapFrameworkError } from '../common/errors/map-framework-error';
import { EvaluatorTransportError } from '../authorization/domain/evaluator.types';
import { KeyResolutionError, type KeyResolver } from '../common/auth/key-provider';
import { StorageError } from '../infrastructure/storage/storage.port';
import { buildProductionPorts } from './build-production-ports';
import { CaptureCompositionModule } from './capture-composition.module';
import type { CaptureWiringConfig } from './capture-wiring.config';
import { assertBranded, brandOf, isPlaceholder, markReal, markUnconfigured } from './port-brand';
import { UnconfiguredEvaluator, UnconfiguredKeyResolver, UnconfiguredStorage } from './unconfigured-ports';

const config = (nodeEnv: string): CaptureWiringConfig => ({
  nodeEnv,
  tokenIssuer: 'issuer-placeholder',
  tokenAudiences: ['audience-placeholder'],
  jwksUrl: undefined,
  evaluatorUrl: undefined,
  jwksCacheSeconds: 300,
  clockToleranceSeconds: undefined,
  uploadMaxBytes: 1024,
});
const pool = { connect: jest.fn(), query: jest.fn() } as unknown as Pool;
const placeholderResolver = (): KeyResolver => markUnconfigured(new UnconfiguredKeyResolver());
const logger = () => ({ warn: jest.fn<void, [string]>() });

describe('port brands', () => {
  it('an unbranded port is rejected, and the message names the ports only', () => {
    const resolver = { resolveKey: () => Promise.resolve('unknown_key' as const) };
    expect(() => assertBranded({ keyResolver: resolver, evaluator: markReal({}) })).toThrow(/keyResolver/);
    expect(() => assertBranded({ keyResolver: resolver })).not.toThrow(/evaluator/);
  });

  it('a brand cannot be forged by adding a property', () => {
    expect(() => assertBranded({ port: { brand: 'real', real: true } })).toThrow(/port/);
  });

  it('markReal and markUnconfigured brand an object, and only unconfigured is a placeholder', () => {
    const real = markReal({});
    const placeholder = markUnconfigured({});
    expect(brandOf(real)).toBe('real');
    expect(brandOf(placeholder)).toBe('unconfigured');
    expect(isPlaceholder(real)).toBe(false);
    expect(isPlaceholder(placeholder)).toBe(true);
    expect(() => assertBranded({ real, placeholder })).not.toThrow();
  });
});

describe('placeholders fail closed', () => {
  it('the key resolver rejects with a key resolution error (503 auth.unavailable)', async () => {
    await expect(new UnconfiguredKeyResolver().resolveKey('any')).rejects.toBeInstanceOf(KeyResolutionError);
  });
  it('the evaluator rejects with a transport error', async () => {
    await expect(new UnconfiguredEvaluator().evaluate()).rejects.toBeInstanceOf(EvaluatorTransportError);
  });
  it('the storage rejects every call as unavailable', async () => {
    const storage = new UnconfiguredStorage();
    await expect(storage.putObject()).rejects.toMatchObject({ code: 'unavailable' });
    await expect(storage.putObject()).rejects.toBeInstanceOf(StorageError);
    await expect(storage.deleteObject()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('what the placeholder storage becomes at the HTTP edge', () => {
  it('route 3 maps the placeholder storage failure to 503 storage.unavailable (B3 slice 2; it was a 500 before)', () => {
    const mapped = classifyStoragePutFailure(new StorageError('unavailable', 'Object storage is not configured'), { clientImageId: 'i' });
    expect(mapFrameworkError(mapped.thrown)).toEqual({ code: 'storage.unavailable', status: 503 });
  });

  it('a raw storage error that reaches the Capture error filter unmapped is still a 500 internal_error (not 503)', () => {
    const sent: { status?: number; body?: unknown } = {};
    const response = {
      status(s: number) {
        sent.status = s;
        return response;
      },
      json(b: unknown) {
        sent.body = b;
        return response;
      },
      setHeader: () => response,
      header: () => response,
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ correlationId: 'corr-12345678', headers: {} }) }),
      getType: () => 'http',
    } as unknown as ArgumentsHost;
    new CaptureApiExceptionFilter().catch(new StorageError('unavailable', 'Object storage is not configured'), host);
    expect(sent.status).toBe(500);
    expect(sent.body).toEqual({ code: 'internal_error', correlationId: 'corr-12345678' });
  });
});

describe('buildProductionPorts', () => {
  it('in development builds the ports with a database and a storage port, and warns once per placeholder naming the variable only', () => {
    const log = logger();
    const ports = buildProductionPorts(config('development'), { keyResolver: placeholderResolver(), pool }, log);
    expect(ports.persistence).toBeDefined();
    expect(ports.storage).toBeDefined();
    expect(ports.upload).toEqual({ maxPhotoBytes: 1024 });
    expect(isPlaceholder(ports.evaluator)).toBe(true);
    expect(isPlaceholder(ports.storage as object)).toBe(true);
    expect(brandOf(ports.verifier)).toBe('real');
    const warnings = log.warn.mock.calls.map((c) => c[0]);
    expect(warnings).toHaveLength(3);
    expect(warnings.join('\n')).toMatch(/IDENTITY_JWKS_URL/);
    expect(warnings.join('\n')).toMatch(/IDENTITY_EVALUATOR_URL/);
    expect(warnings.join('\n')).toMatch(/STORAGE_ENABLED/);
    expect(warnings.join('\n')).not.toMatch(/issuer-placeholder|audience-placeholder/);
  });

  it('in test the same warnings are logged and nothing aborts', () => {
    const log = logger();
    expect(() => buildProductionPorts(config('test'), { keyResolver: placeholderResolver(), pool }, log)).not.toThrow();
    expect(log.warn).toHaveBeenCalledTimes(3);
  });

  it('in production any placeholder aborts startup, naming the variables only', () => {
    const log = logger();
    let message = '';
    try {
      buildProductionPorts(config('production'), { keyResolver: placeholderResolver(), pool }, log);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/production/);
    expect(message).toMatch(/IDENTITY_JWKS_URL/);
    expect(message).not.toMatch(/issuer-placeholder|audience-placeholder/);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('in production a real key resolver still aborts while the evaluator and storage are placeholders', () => {
    const keyResolver = markReal({ resolveKey: () => Promise.resolve('unknown_key' as const) });
    expect(() => buildProductionPorts(config('production'), { keyResolver, pool })).toThrow(/IDENTITY_EVALUATOR_URL, STORAGE_ENABLED/);
  });

  it('an unbranded key resolver is rejected everywhere, even in development', () => {
    const keyResolver = { resolveKey: () => Promise.resolve('unknown_key' as const) };
    for (const env of ['development', 'test', 'production']) {
      expect(() => buildProductionPorts(config(env), { keyResolver, pool }, logger())).toThrow(/no brand.*keyResolver/);
    }
  });

  it('a replaced real key resolver reduces the warnings to the evaluator and the storage', () => {
    const log = logger();
    buildProductionPorts(
      config('development'),
      { keyResolver: markReal({ resolveKey: () => Promise.resolve('unknown_key' as const) }), pool },
      log,
    );
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe('CaptureCompositionModule.register', () => {
  it('with the flag off returns an empty module: no providers, controllers, imports or exports', () => {
    const off = CaptureCompositionModule.register(false);
    expect(off).toEqual({ module: CaptureCompositionModule });
    expect(Object.keys(off)).toEqual(['module']);
  });

  it('with the flag on imports exactly one module (the Capture API) and declares nothing itself', () => {
    const on = CaptureCompositionModule.register(true);
    expect(on.module).toBe(CaptureCompositionModule);
    expect(on.imports).toHaveLength(1);
    expect(on.controllers).toBeUndefined();
    expect(on.providers).toBeUndefined();
  });
});
