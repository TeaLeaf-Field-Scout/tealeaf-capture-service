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
}

/**
 * Capture B2 module. NOT imported by AppModule or anything it imports (activation is B7; a test guards that).
 * It has NO default ports: the three ports must be supplied by whoever composes it, so a production composition
 * can never fall back to a synthetic adapter. The correlation id middleware and the error filter are scoped to the
 * B2 routes (api/v1/...), never global.
 */
@Module({})
export class CaptureApiModule implements NestModule {
  static forRoot(ports: CaptureApiPorts): DynamicModule {
    const providers = [
      { provide: CAPTURE_TOKEN_VERIFIER, useValue: ports.verifier },
      { provide: CAPTURE_AUTHORIZATION_EVALUATOR, useValue: ports.evaluator },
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
