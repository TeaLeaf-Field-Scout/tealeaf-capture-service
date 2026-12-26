import { Controller, Get, Param, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CAPTURE_PERMISSIONS } from '../../../src/capture-api/capture-api.config';
import { CaptureRoute } from '../../../src/capture-api/pipeline/capture-route.decorator';
import {
  CaptureContext,
  type CaptureRequestContext,
} from '../../../src/capture-api/pipeline/request-context';

/** Counts handler entries: a refused request must leave it at zero. */
export const handlerCalls = { count: 0, last: undefined as CaptureRequestContext | undefined };

/** The requested pair a create would carry; the stub reads it from a header (body parsing is step 6). */
const requestedPairFromHeaders = (request: Request) => {
  const estateId = request.headers['x-test-estate'];
  const divisionId = request.headers['x-test-division'];
  return typeof estateId === 'string' && typeof divisionId === 'string'
    ? { estateId, divisionId }
    : undefined;
};

/**
 * TEST ONLY stub of the pipeline: not part of the module, never registered by production code. Every route
 * answers with what the pipeline parsed, so tests can see exactly what a handler would receive.
 */
@Controller('pending-submissions') // served under the global prefix: /api/v1/pending-submissions
export class StubPipelineController {
  @Put(':clientId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required', generation: 'optional' },
    params: ['clientId'],
    pair: 'stored_or_requested',
    requestedPair: requestedPairFromHeaders,
  })
  put(@CaptureContext() context: CaptureRequestContext) {
    return this.answer(context);
  }

  @Post(':clientId/finalize')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required', generation: 'required', manifestVersion: 'required' },
    params: ['clientId'],
    pair: 'stored_only',
  })
  finalize(@CaptureContext() context: CaptureRequestContext) {
    return this.answer(context);
  }

  @Put(':clientId/images/:clientImageId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required', generation: 'required', manifestVersion: 'required' },
    params: ['clientId', 'clientImageId'],
    pair: 'stored_only',
  })
  upload(@CaptureContext() context: CaptureRequestContext) {
    return this.answer(context);
  }

  @Get(':clientId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.readOwn,
    params: ['clientId'],
    pair: 'stored_only',
  })
  read(@CaptureContext() context: CaptureRequestContext, @Param('clientId') _id: string) {
    return this.answer(context);
  }

  @Get()
  @CaptureRoute({ permission: CAPTURE_PERMISSIONS.readOwn, pair: 'stored_only' })
  listWithoutParam(@Req() _request: Request) {
    return this.answer(undefined);
  }

  /** A handler fault: must become 500 internal_error without leaking anything. */
  @Post(':clientId/boom')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    params: ['clientId'],
    pair: 'stored_only',
  })
  boom(): never {
    handlerCalls.count += 1;
    throw new Error('SELECT secret FROM internal_table -- stack detail that must not leak');
  }

  private answer(context: CaptureRequestContext | undefined) {
    handlerCalls.count += 1;
    handlerCalls.last = context;
    return {
      handled: true,
      headers: context?.headers,
      params: context?.params,
      pairSource: context?.pairSource,
      evaluatorCalls: context?.authorization.evaluatorCalls,
    };
  }
}
