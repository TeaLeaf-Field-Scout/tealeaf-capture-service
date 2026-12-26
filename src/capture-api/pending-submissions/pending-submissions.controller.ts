import { Body, Controller, Inject, Put, Req, Res } from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CaptureHttpError } from '../../common/errors/error-body';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
import {
  ApiCaptureAuth,
  ApiCaptureErrors,
  ApiClientIdParam,
  ApiIdempotencyKey,
  CAPTURE_API_TAG,
} from '../openapi/capture-openapi.decorators';
import { CreateReplaceReceipt, PutSubmissionBody } from '../openapi/capture-openapi.schemas';
import { CaptureRoute } from '../pipeline/capture-route.decorator';
import { CaptureContext, type CaptureRequestContext } from '../pipeline/request-context';
import { isJsonContentType, requestedPairOfCreate } from './pending-submission.request';
import { PendingSubmissionsService } from './pending-submissions.service';

/**
 * Route 1 of the P0 API: PUT /api/v1/pending-submissions/{clientId}, initial create (201) and replace (200).
 * Registered by CaptureApiModule.forRoot only when a database is supplied; the module itself is not imported by the
 * application (activation is B7). The pipeline guard runs first: correlation id, strict headers, route parameter,
 * bearer token, current authorization (the stored pair when a fence exists, otherwise the requested pair).
 */
@ApiTags(CAPTURE_API_TAG)
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class PendingSubmissionsController {
  constructor(@Inject(PendingSubmissionsService) private readonly service: PendingSubmissionsService) {}

  @ApiOperation({
    operationId: 'putPendingSubmission',
    summary: 'Create or replace a pending submission (route 1)',
    description:
      'Initial create (no `generation`, no `expectedSubmissionVersion`): 201. Replace (both present): 200. A replace-shaped request for an unknown clientId is 404 and never reaches Identity.\n\n' +
      'Permission (PROVISIONAL, ID-13): `capture.observation.submit`. Scope: the stored estate/division pair; for an initial create only, the pair in the body. A replace must keep the stored pair (422 `capture_context_immutable`).\n\n' +
      'Content-Type must be `application/json` (parameters such as charset are allowed), otherwise 415. JSON bodies are limited to 256 kb (413).',
  })
  @ApiCaptureAuth()
  @ApiIdempotencyKey()
  @ApiClientIdParam()
  @ApiConsumes('application/json')
  @ApiBody({ type: PutSubmissionBody })
  @ApiResponse({ status: 201, description: 'Initial create. The receipt (a replay of a stored create answer is also 201 while it is still current).', type: CreateReplaceReceipt })
  @ApiResponse({ status: 200, description: 'Replace. The receipt (a replay of a stored replace answer is also 200 while it is still current).', type: CreateReplaceReceipt })
  @ApiCaptureErrors([
    'not_found',
    'submission_generation_stale',
    'submission_version_conflict',
    'manifest_changed',
    'submission_already_finalized',
    'request_in_progress',
    'submission_expired',
    'payload_too_large',
    'unsupported_media_type',
    'validation_failed',
    'photo_count_out_of_range',
    'capture_context_immutable',
    'idempotency_key_reused',
    'submission_quarantined',
  ])
  @Put(':clientId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required' },
    params: ['clientId'],
    pair: 'stored_or_requested',
    requestedPair: requestedPairOfCreate,
  })
  async put(
    @CaptureContext() context: CaptureRequestContext,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (!isJsonContentType(request.headers['content-type'])) throw new CaptureHttpError('unsupported_media_type');
    const reply = await this.service.put(context, body);
    response.status(reply.status);
    return reply.body;
  }
}
