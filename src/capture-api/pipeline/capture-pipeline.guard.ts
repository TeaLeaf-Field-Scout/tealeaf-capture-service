import { randomUUID } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import type { AuthorizationEvaluator } from '../../authorization/domain/evaluator.types';
import { extractBearerToken } from '../../common/auth/bearer-token';
import type { TokenClaims, TokenVerifier } from '../../common/auth/token-verifier';
import {
  CORRELATION_ID_HEADER,
} from '../../common/correlation-id/correlation-id.middleware';
import { CaptureHttpError } from '../../common/errors/error-body';
import { UNKNOWN_CLIENT_ID_ERROR } from '../capture-api.config';
import {
  CAPTURE_AUTHORIZATION_EVALUATOR,
  CAPTURE_PIPELINE_RUNTIME,
  CAPTURE_STORED_PAIR_RESOLVER,
  CAPTURE_TOKEN_VERIFIER,
  type PipelineRuntime,
  type StoredPair,
  type StoredPairResolver,
} from '../capture-api.tokens';
import { authorizeAtBoundary } from './authorize-request';
import {
  CAPTURE_ROUTE_OPTIONS,
  type CaptureRouteOptions,
} from './capture-route.decorator';
import { withDeadline } from './deadline';
import { parseRequestHeaders, parseRouteParams } from './parse-request';
import {
  CAPTURE_CONTEXT_KEY,
  type CaptureRequest,
  type CaptureRequestContext,
} from './request-context';

/**
 * Steps 1 to 5 of the pipeline, in this order, before any handler code runs:
 * 1 correlation id, 2 headers, 3 route parameters, 4 bearer token, 5 authorization.
 * Nothing before step 5 succeeds discloses state, evidence or existence: every refusal is a registry code.
 */
@Injectable()
export class CapturePipelineGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(CAPTURE_TOKEN_VERIFIER) private readonly verifier: TokenVerifier,
    @Inject(CAPTURE_AUTHORIZATION_EVALUATOR)
    private readonly evaluator: AuthorizationEvaluator,
    @Inject(CAPTURE_STORED_PAIR_RESOLVER)
    private readonly storedPairs: StoredPairResolver,
    @Inject(CAPTURE_PIPELINE_RUNTIME) private readonly runtime: PipelineRuntime,
  ) {}

  async canActivate(host: ExecutionContext): Promise<boolean> {
    const options = this.reflector.get<CaptureRouteOptions | undefined>(
      CAPTURE_ROUTE_OPTIONS,
      host.getHandler(),
    );
    if (!options) throw new Error('CapturePipelineGuard: route has no @CaptureRoute options');
    const http = host.switchToHttp();
    const request = http.getRequest<CaptureRequest>();

    // 1. correlation id (the middleware normally did it; never leave a response without one)
    if (!request.correlationId) {
      request.correlationId = randomUUID();
      http.getResponse<Response>().setHeader(CORRELATION_ID_HEADER, request.correlationId);
    }
    const correlationId = request.correlationId;

    // 2 and 3. strict headers and route parameters: nothing is disclosed
    const headers = parseRequestHeaders(request, options.headers ?? {});
    const params = parseRouteParams(request, options.params ?? []);

    // 4. bearer token, inside the deadline (key resolution can call out)
    const claims = await this.verifyToken(request);

    // 5. the pair: the stored one when a record exists, otherwise the requested one
    let pair: StoredPair | undefined;
    let pairSource: 'stored' | 'requested' = 'stored';
    if (params.clientId) {
      pair =
        (await this.storedPairs.resolve({ userId: claims.sub, clientId: params.clientId })) ??
        undefined;
    }
    if (!pair && options.pair === 'stored_or_requested') {
      pair = options.requestedPair?.(request);
      pairSource = 'requested';
    }
    if (!pair) {
      // ID-03: no guessed and no empty pair, ever. "Unknown" and "another user's" look the same.
      throw new CaptureHttpError(UNKNOWN_CLIENT_ID_ERROR);
    }

    const authorization = await authorizeAtBoundary(this.evaluator, this.runtime, {
      subject: claims.sub,
      permission: options.permission,
      pair,
      correlationId,
    });

    const context: CaptureRequestContext = {
      correlationId,
      headers,
      params,
      claims,
      pair,
      pairSource,
      authorization,
    };
    request[CAPTURE_CONTEXT_KEY] = context;
    return true;
  }

  private async verifyToken(request: CaptureRequest): Promise<TokenClaims> {
    const token = extractBearerToken(request.headers.authorization);
    let bounded;
    try {
      bounded = await withDeadline(
        () => this.verifier.verify(token),
        this.runtime.config.tokenVerificationDeadlineMs,
        this.runtime,
      );
    } catch (error) {
      if (error instanceof CaptureHttpError) throw error;
      throw new CaptureHttpError('auth.unavailable'); // anything unexpected fails closed
    }
    if (bounded.timedOut) throw new CaptureHttpError('auth.unavailable');
    return bounded.value;
  }
}
