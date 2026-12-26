import { Body, Controller, Inject, Post, Req, Res } from '@nestjs/common';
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
import { FinalizeBody, FinalizeResponse } from '../openapi/capture-openapi.schemas';
import { isJsonContentType } from '../pending-submissions/pending-submission.request';
import { CaptureRoute } from '../pipeline/capture-route.decorator';
import { CaptureContext, type CaptureRequestContext } from '../pipeline/request-context';
import { FinalizeService } from './finalize.service';

/**
 * Route 4 of the P0 API: POST /api/v1/pending-submissions/{clientId}/finalize (201 first, 200 replay). Registered by
 * CaptureApiModule.forRoot only when a database is supplied; the module itself is not imported by the application
 * (activation is B7). The pipeline guard runs first and evaluates the STORED pair only: an unknown clientId, or one
 * that belongs to another user, is the same 404 and never reaches the evaluator (ID-03).
 */
@ApiTags(CAPTURE_API_TAG)
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class FinalizeController {
  constructor(@Inject(FinalizeService) private readonly service: FinalizeService) {}

  @ApiOperation({
    operationId: 'finalizePendingSubmission',
    summary: 'Finalize a pending submission (route 4)',
    description:
      'Creates the observation and its first revision when every declared photo is validated. 201 on the first success, 200 on a replay with the same ids (after current authorization is checked again).\n\n' +
      'Permission (PROVISIONAL, ID-13): `capture.observation.submit`. Scope: the stored estate/division pair only (an unknown clientId is 404 and never reaches Identity).\n\n' +
      'Content-Type must be `application/json` (parameters such as charset are allowed), otherwise 415. JSON bodies are limited to 256 kb (413). Unknown body fields are 400; a missing or non-integer field is 422 `validation_failed`.',
  })
  @ApiCaptureAuth()
  @ApiIdempotencyKey()
  @ApiClientIdParam()
  @ApiConsumes('application/json')
  @ApiBody({ type: FinalizeBody })
  @ApiResponse({ status: 201, description: 'Finalized now.', type: FinalizeResponse })
  @ApiResponse({ status: 200, description: 'Replay: the same ids as the first success.', type: FinalizeResponse })
  @ApiCaptureErrors([
    'not_found',
    'submission_generation_stale',
    'manifest_changed',
    'submission_version_conflict',
    'request_in_progress',
    'submission_expired',
    'payload_too_large',
    'unsupported_media_type',
    'validation_failed',
    'photo_count_out_of_range',
    'submission_incomplete',
    'submission_quarantined',
    'idempotency_key_reused',
  ])
  @Post(':clientId/finalize')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required' },
    params: ['clientId'],
    pair: 'stored_only',
  })
  async post(
    @CaptureContext() context: CaptureRequestContext,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (!isJsonContentType(request.headers['content-type'])) throw new CaptureHttpError('unsupported_media_type');
    const reply = await this.service.post(context, body);
    response.status(reply.status);
    return reply.body;
  }
}
