import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Rs256TokenVerifier } from '../../../src/common/auth/rs256-token-verifier';
import { applyApiPrefix } from '../../../src/common/http/api-prefix';
import { applyHttpHardening } from '../../../src/common/http/http-hardening';
import { DEFAULT_PIPELINE_CONFIG, type CaptureApiPipelineConfig } from '../../../src/capture-api/capture-api.config';
import {
  CaptureApiModule,
  type CaptureApiPorts,
  DEFAULT_STORE_CONFIG,
  PgStoredPairResolver,
  type PipelineRuntime,
  realRuntime,
} from '../../../src/capture-api';
import {
  SYNTHETIC_AUDIENCE,
  SYNTHETIC_ISSUER,
  SyntheticIdentityEvaluator,
  SyntheticStoredPairs,
  mintToken,
  syntheticKeys,
  type SyntheticKeys,
} from './synthetic-identity';
import { StubPipelineController } from './stub-controller';
import { IdempotencyProbeController } from './idempotency-probe-controller';
import type { KeyResolver } from '../../../src/common/auth/key-provider';
import type { AuthorizationEvaluator } from '../../../src/authorization/domain/evaluator.types';

export interface CaptureTestApp {
  app: NestExpressApplication & INestApplication;
  keys: SyntheticKeys;
  evaluator: SyntheticIdentityEvaluator;
  storedPairs: SyntheticStoredPairs;
  /** A valid bearer header for a user (no device claim unless given). */
  bearer(claims?: Record<string, unknown>): string;
  close(): Promise<void>;
}

export interface CaptureTestOptions {
  /** Replaces the clocks, the scheduler, the delay or the budget. */
  runtime?: Partial<PipelineRuntime>;
  /** Shorthand to shrink the provisional budget for fast tests. */
  config?: Partial<CaptureApiPipelineConfig>;
  keyResolver?: KeyResolver;
  /** Replaces the synthetic Identity evaluator (the stub is still returned for convenience). */
  evaluatorOverride?: AuthorizationEvaluator;
  controllers?: Array<new (...args: never[]) => unknown>;
  /**
   * A real database (runtime role). When given, the persistence providers are wired, the stored-pair port is the
   * real PgStoredPairResolver and the test-only IdempotencyProbeController is added.
   */
  persistence?: CaptureApiPorts['persistence'];
  /** The object-storage port (route 3 exists only when both a database and a storage are given). */
  storage?: CaptureApiPorts['storage'];
  upload?: CaptureApiPorts['upload'];
}

/**
 * Builds a Nest app with the B2 module and a stub controller, wired to the synthetic Identity. Reused by every
 * later B2 slice (pass `controllers` to add its own test controllers). The app is NOT AppModule.
 */
export async function createCaptureTestApp(options: CaptureTestOptions = {}): Promise<CaptureTestApp> {
  const keys = syntheticKeys();
  const evaluator = new SyntheticIdentityEvaluator();
  const storedPairs = new SyntheticStoredPairs();
  const config: CaptureApiPipelineConfig = { ...DEFAULT_PIPELINE_CONFIG, ...options.config };
  const runtime: PipelineRuntime = { ...realRuntime(config), ...options.runtime, config };
  const verifier = new Rs256TokenVerifier({
    issuer: SYNTHETIC_ISSUER,
    audience: SYNTHETIC_AUDIENCE,
    keyResolver: options.keyResolver ?? keys.keyResolver,
    now: () => Date.now(),
  });

  const moduleRef = await Test.createTestingModule({
    imports: [
      CaptureApiModule.forRoot({
        verifier,
        evaluator: options.evaluatorOverride ?? evaluator,
        storedPairs: options.persistence
          ? new PgStoredPairResolver(options.persistence.db, { ...DEFAULT_STORE_CONFIG, ...options.persistence.config })
          : storedPairs,
        runtime,
        persistence: options.persistence,
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.upload ? { upload: options.upload } : {}),
      }),
    ],
    // With a database the module serves the real route 1 (PUT pending-submissions/:clientId), so the stub of that
    // path is left out; the probe route stays for the B2.3 tests.
    controllers: [...(options.persistence ? [IdempotencyProbeController] : [StubPipelineController]), ...(options.controllers ?? [])] as never[],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  applyHttpHardening(app);
  applyApiPrefix(app); // same public paths as main.ts: /api/v1/pending-submissions/...
  await app.init();
  return {
    app,
    keys,
    evaluator,
    storedPairs,
    bearer: (claims) => `Bearer ${mintToken(keys, claims)}`,
    close: () => app.close(),
  };
}
