import {
  type DynamicModule,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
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
import { PgSubmissionStateReader } from './persistence/pg-submission-state-reader';
import { PgQuarantineHashRepository } from './persistence/repositories/pg-quarantine.repository';
import { CAPTURE_OBJECT_STORAGE, type ObjectStorage } from './storage/object-storage.port';
import { DEFAULT_UPLOAD_CONFIG, type UploadConfig } from './upload/upload.config';
import { UploadController } from './upload/upload.controller';
import { UploadService } from './upload/upload.service';
import { PgUploadImageReader, UploadStore } from './persistence/upload-store';
import { PgReceiptReader, RECEIPT_READER } from './receipt/receipt.reader';
import { ReceiptController } from './receipt/receipt.controller';
import { FinalizeStore } from './persistence/finalize-store';
import { FinalizeController } from './finalize/finalize.controller';
import { FinalizeService } from './finalize/finalize.service';
import { assertNoTransactionOpen, guardPort } from './persistence/transaction/transaction-boundary';
import { PendingSubmissionsController } from './pending-submissions/pending-submissions.controller';
import { PendingSubmissionsService } from './pending-submissions/pending-submissions.service';
import { DEFAULT_STORE_CONFIG, type CaptureStoreConfig } from './persistence/store.config';
import { SubmissionStore } from './persistence/submission-store';
import { TransactionRunner } from './persistence/transaction/transaction-runner';
import { CaptureApiExceptionFilter } from './pipeline/capture-api-exception.filter';
import { CaptureBodyErrorFilter } from './pipeline/capture-body-error.filter';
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
  /**
   * The object-storage port (product-neutral). Optional, with NO default: without it route 3 does not exist and
   * nothing can resolve a storage. The module wraps it so a call while a transaction is open throws.
   */
  storage?: ObjectStorage;
  /** Route 3 settings (provisional values, see upload.config.ts). */
  upload?: Partial<UploadConfig>;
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
    const runtime = ports.runtime ?? realRuntime();
    const store = new SubmissionStore(undefined, storeConfig);
    const unit = runner && idempotencyRepo && idempotencyService ? new IdempotentUnitOfWork(runner, idempotencyRepo, idempotencyService) : undefined;
    const route1 = ports.persistence && idempotencyService && unit
      ? new PendingSubmissionsService(
          idempotencyService,
          unit,
          store,
          new PgSubmissionStateReader(ports.persistence.db, storeConfig),
          new PgQuarantineHashRepository(),
          storeConfig,
          runtime,
        )
      : undefined;
    const uploadConfig: UploadConfig = { ...DEFAULT_UPLOAD_CONFIG, ...ports.upload };
    const storage = ports.storage ? guardPort(ports.storage, 'object storage') : undefined;
    const uploadStore = new UploadStore(undefined, storeConfig);
    const route3 = ports.persistence && runner && idempotencyService && unit && storage
      ? new UploadService(
          idempotencyService,
          unit,
          runner,
          uploadStore,
          new PgSubmissionStateReader(ports.persistence.db, storeConfig),
          new PgUploadImageReader(ports.persistence.db),
          storage,
          uploadConfig,
          storeConfig,
          runtime,
        )
      : undefined;
    const route4 = ports.persistence && idempotencyService && unit
      ? new FinalizeService(idempotencyService, unit, new FinalizeStore(undefined, storeConfig), storeConfig, runtime)
      : undefined;
    const route5 = ports.persistence ? true : undefined;
    const persistence = ports.persistence && runner && idempotencyRepo && idempotencyService
      ? [
          { provide: CAPTURE_DB, useValue: ports.persistence.db },
          { provide: CAPTURE_STORE_CONFIG, useValue: storeConfig },
          { provide: TransactionRunner, useValue: runner },
          { provide: IDEMPOTENCY_REPOSITORY, useValue: idempotencyRepo },
          { provide: IdempotencyService, useValue: idempotencyService },
          { provide: IdempotentUnitOfWork, useValue: unit },
          { provide: SubmissionStore, useValue: store },
          { provide: PendingSubmissionsService, useValue: route1 },
          { provide: FinalizeService, useValue: route4 },
          { provide: RECEIPT_READER, useValue: new PgReceiptReader(ports.persistence.db, storeConfig) },
          ...(route3 ? [{ provide: UploadService, useValue: route3 }, { provide: CAPTURE_OBJECT_STORAGE, useValue: storage }] : []),
          { provide: PgStoredPairResolver, useValue: new PgStoredPairResolver(ports.persistence.db, storeConfig) },
        ]
      : [];
    const providers = [
      ...persistence,
      { provide: CAPTURE_TOKEN_VERIFIER, useValue: ports.verifier },
      { provide: CAPTURE_AUTHORIZATION_EVALUATOR, useValue: guardEvaluator(ports.evaluator) },
      { provide: CAPTURE_STORED_PAIR_RESOLVER, useValue: ports.storedPairs },
      { provide: CAPTURE_PIPELINE_RUNTIME, useValue: runtime },
      CapturePipelineGuard,
      CaptureApiExceptionFilter,
    ];
    // Body-parser errors (413, malformed JSON) happen before the route, outside its filter: shaped for the Capture
    // routes only (see CaptureBodyErrorFilter). Registered with a database, because only then are there routes.
    const bodyErrors = route1 || route3 || route4 || route5 ? [{ provide: APP_FILTER, useClass: CaptureBodyErrorFilter }] : [];
    return {
      module: CaptureApiModule,
      // Route 1 exists only with a database (B2.5). Without one the module offers the pipeline pieces only.
      controllers: [...(route1 ? [PendingSubmissionsController] : []), ...(route3 ? [UploadController] : []), ...(route4 ? [FinalizeController] : []), ...(route5 ? [ReceiptController] : [])],
      providers: [...providers, ...bodyErrors],
      exports: providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(correlationIdMiddleware)
      // The global prefix (api/v1) is prepended to middleware paths too: naming it here would give /api/v1/api/v1/...
      .forRoutes({ path: '{*splat}', method: RequestMethod.ALL });
  }
}
