import { Controller, Inject, Put, Req, Res } from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
import {
  ApiCaptureAuth,
  ApiCaptureErrors,
  ApiClientIdParam,
  ApiClientImageIdParam,
  ApiIdempotencyKey,
  ApiVersionHeaders,
  CAPTURE_API_TAG,
} from '../openapi/capture-openapi.decorators';
import { UploadResponse } from '../openapi/capture-openapi.schemas';
import { CaptureRoute } from '../pipeline/capture-route.decorator';
import { CaptureContext, type CaptureRequestContext } from '../pipeline/request-context';
import { UploadService } from './upload.service';

/**
 * Route 3 of the P0 API: PUT /api/v1/pending-submissions/{clientId}/images/{clientImageId}, the raw photo (200).
 * Registered by CaptureApiModule.forRoot only when a database AND an object-storage port are supplied. The pipeline
 * guard runs first (stored pair only: an unknown clientId is 404 and never reaches the evaluator). The body is read
 * from the request stream by the service, never parsed and never held whole.
 */
@ApiTags(CAPTURE_API_TAG)
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class UploadController {
  constructor(@Inject(UploadService) private readonly service: UploadService) {}

  @ApiOperation({
    operationId: 'putPendingSubmissionImage',
    summary: 'Upload one photo (route 3)',
    description:
      'The request body is the raw photo bytes (streamed, never parsed). PROVISIONAL limits: `image/jpeg` only, at most 15 MiB (a larger `Content-Length` is 413 before any byte is read), content check by the leading bytes only (no decode, no EXIF handling). ' +
      '`Content-Type` must be exactly `image/jpeg` (no parameters) and, with `Content-Length`, must equal the declaration in the manifest; a different type or length is 422 `image_hash_mismatch` (retryable), an unsupported type is 415. The SHA-256 and the size are measured while streaming; a mismatch is 422 `image_hash_mismatch`, a failed content check quarantines the submission (422 `submission_quarantined`).\n\n' +
      'This route exists in a composition only when an object-storage port is supplied (no storage adapter is registered yet).\n\n' +
      'Storage failures (PROPOSAL pending the Team Leader\'s contract confirmation): an outage, a timeout, or the service\'s own storage credentials being refused is 503 `storage.unavailable` with a PROVISIONAL `Retry-After` of 5 seconds; it is never an authorization failure. Retrying with the same `Idempotency-Key` can return 409 `request_in_progress` until the 120 s upload lease ends (open item 3 of B2.7).\n\n' +
      'Permission (PROVISIONAL, ID-13): `capture.observation.submit`. Scope: the stored estate/division pair only (an unknown clientId is 404 and never reaches Identity).',
  })
  @ApiCaptureAuth()
  @ApiIdempotencyKey()
  @ApiVersionHeaders()
  @ApiHeader({
    name: 'Content-Length',
    required: true,
    description: 'Exact byte length of the photo; must equal `sizeBytes` of the declaration. PROVISIONAL maximum 15 MiB (15728640); above it 413 `payload_too_large`.',
    schema: { type: 'integer', minimum: 1, maximum: 15 * 1024 * 1024 },
  })
  @ApiClientIdParam()
  @ApiClientImageIdParam()
  @ApiConsumes('image/jpeg')
  @ApiBody({
    required: true,
    description: 'The raw JPEG bytes (Content-Type: image/jpeg). PROVISIONAL: image/jpeg only, at most 15 MiB.',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiResponse({ status: 200, description: 'The photo is stored and validated (a replay of a stored answer is also 200 while it is still current).', type: UploadResponse })
  @ApiCaptureErrors([
    'not_found',
    'submission_generation_stale',
    'manifest_changed',
    'submission_already_finalized',
    'request_in_progress',
    'submission_expired',
    'payload_too_large',
    'unsupported_media_type',
    'image_hash_mismatch',
    'submission_quarantined',
    'idempotency_key_reused',
    'storage.unavailable',
  ])
  @Put(':clientId/images/:clientImageId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required', generation: 'required', manifestVersion: 'required' },
    params: ['clientId', 'clientImageId'],
    pair: 'stored_only',
  })
  async put(
    @CaptureContext() context: CaptureRequestContext,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const reply = await this.service.put(context, { headers: request.headers, body: request });
    response.status(reply.status);
    return reply.body;
  }
}
