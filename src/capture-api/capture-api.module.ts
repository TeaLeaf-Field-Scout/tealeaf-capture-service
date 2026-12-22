import {
  type DynamicModule,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common';
import type { AuthorizationEvaluator } from '../authorization/domain/evaluator.types';
import type { TokenVerifier } from '../common/auth/token-verifier';
import { correlationIdMiddleware } from '../common/correlation-id/correlation-id.middleware';
import {
  CAPTURE_AUTHORIZATION_EVALUATOR,
  CAPTURE_PIPELINE_RUNTIME,
  CAPTURE_STORED_PAIR_RESOLVER,
  CAPTURE_TOKEN_VERIFIER,
  type PipelineRuntime,
  type StoredPairResolver,
} from './capture-api.tokens';
import { CAPTURE_DB, CAPTURE_STORE_CONFIG, type CaptureDb } from './persistence/db.port';
import {
  IDEMPOTENCY_REPOSITORY,
  PgIdempotencyRepository,
} from './persistence/idempotency/idempotency.repository';
import { IdempotencyService } from './persistence/idempotency/idempotency.service';
import { IdempotentUnitOfWork } from './persistence/idempotency/idempotent-unit-of-work';
import { PgStoredPairResolver } from './persistence/pg-stored-pair-resolver';
import { DEFAULT_STORE_CONFIG, type CaptureStoreConfig } from './persistence/store.config';
import { SubmissionStore } from './persistence/submission-store';
import { assertNoTransactionOpen } from './persistence/transaction/transaction-boundary';
import { TransactionRunner } from './persistence/transaction/transaction-runner';
import { CaptureApiExceptionFilter } from './pipeline/capture-api-exception.filter';
import { CapturePipelineGuard } from './pipeline/capture-pipeline.guard';
import { realRuntime } from './pipeline/real-time';

export interface CaptureApiPorts {
  /** RS256 verifier of the foundation, configured by the caller. */
  verifier: TokenVerifier;
  /** The authorization evaluator port (Identity adapter in B6; a synthetic one in tests). */
  evaluator: AuthorizationEvaluator;
  /** Supplies the stored pair; B2.2 provides the repository. */
  storedPairs: StoredPairResolver;
  /** Clocks, scheduler and budget; real ones by default. */
  runtime?: PipelineRuntime;
  /**
   * The database handle of the repositories (runtime role only). Optional, with NO default: without it the
   * module offers no repository. When given, TransactionRunner, SubmissionStore and the stored-pair resolver
   * (PgStoredPairResolver, usable as `storedPairs`) are provided.
   */
  persistence?: { db: CaptureDb; config?: Partial<CaptureStoreConfig> };
}

/** The evaluator never answers while a database transaction is open (runtime assertion, B2.2). */
const guardEvaluator = (inner: AuthorizationEvaluator): AuthorizationEvaluator => ({
  evaluate: (request, signal) => {
    assertNoTransactionOpen('authorization (Identity) call');
    return inner.evaluate(request, signal);
  },
});

/**
 * Capture B2 module. NOT imported by AppModule or anything it imports (activation is B7; a test guards that).
 * It has NO default ports: the three ports must be supplied by whoever composes it, so a production composition
 * can never fall back to a synthetic adapter. The correlation id middleware and the error filter are scoped to the
 * B2 routes (api/v1/...), never global.
 */
@Module({})
export class CaptureApiModule implements NestModule {
  static forRoot(ports: CaptureApiPorts): DynamicModule {
    const storeConfig = { ...DEFAULT_STORE_CONFIG, ...ports.persistence?.config };
    const runner = ports.persistence ? new TransactionRunner(ports.persistence.db, storeConfig) : undefined;
    const idempotencyRepo = ports.persistence ? new PgIdempotencyRepository(ports.persistence.db, storeConfig) : undefined;
    const idempotencyService = idempotencyRepo ? new IdempotencyService(idempotencyRepo, storeConfig) : undefined;
    const persistence = ports.persistence && runner && idempotencyRepo && idempotencyService
      ? [
          { provide: CAPTURE_DB, useValue: ports.persistence.db },
          { provide: CAPTURE_STORE_CONFIG, useValue: storeConfig },
          { provide: TransactionRunner, useValue: runner },
          { provide: IDEMPOTENCY_REPOSITORY, useValue: idempotencyRepo },
          { provide: IdempotencyService, useValue: idempotencyService },
          { provide: IdempotentUnitOfWork, useValue: new IdempotentUnitOfWork(runner, idempotencyRepo, idempotencyService) },
          { provide: SubmissionStore, useValue: new SubmissionStore(undefined, storeConfig) },
          { provide: PgStoredPairResolver, useValue: new PgStoredPairResolver(ports.persistence.db, storeConfig) },
        ]
      : [];
    const providers = [
      ...persistence,
      { provide: CAPTURE_TOKEN_VERIFIER, useValue: ports.verifier },
      { provide: CAPTURE_AUTHORIZATION_EVALUATOR, useValue: guardEvaluator(ports.evaluator) },
      { provide: CAPTURE_STORED_PAIR_RESOLVER, useValue: ports.storedPairs },
      { provide: CAPTURE_PIPELINE_RUNTIME, useValue: ports.runtime ?? realRuntime() },
      CapturePipelineGuard,
      CaptureApiExceptionFilter,
    ];
    return {
      module: CaptureApiModule,
      providers,
      exports: providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(correlationIdMiddleware)
      .forRoutes({ path: 'api/v1/{*splat}', method: RequestMethod.ALL });
  }
}
