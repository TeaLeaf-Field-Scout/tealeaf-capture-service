import {
  applyDecorators,
  SetMetadata,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { CapturePermission } from '../capture-api.config';
import type { StoredPair } from '../capture-api.tokens';
import { CaptureApiExceptionFilter } from './capture-api-exception.filter';
import { CapturePipelineGuard } from './capture-pipeline.guard';
import type { HeaderRules, RouteParamName } from './parse-request';

export const CAPTURE_ROUTE_OPTIONS = 'capture:route-options';

export interface CaptureRouteOptions {
  permission: CapturePermission;
  headers?: HeaderRules;
  /** Route parameters that must be lowercase UUID v4. A parameter named clientId drives the stored-pair lookup. */
  params?: readonly RouteParamName[];
  /**
   * stored_or_requested: the stored pair when a record exists, otherwise the requested pair (create, restart).
   * stored_only: upload, finalize, reads. No record means 404 not_found and no evaluator call (ID-03).
   */
  pair: 'stored_or_requested' | 'stored_only';
  /** Minimal, synchronous extraction of the requested pair (never validates the rest of the body). */
  requestedPair?: (request: Request) => StoredPair | undefined;
}

/** Marks a route as part of the Capture pipeline: guard (steps 2 to 5) and the B2 error filter. */
export const CaptureRoute = (options: CaptureRouteOptions) =>
  applyDecorators(
    SetMetadata(CAPTURE_ROUTE_OPTIONS, options),
    UseGuards(CapturePipelineGuard),
    UseFilters(CaptureApiExceptionFilter),
  );
