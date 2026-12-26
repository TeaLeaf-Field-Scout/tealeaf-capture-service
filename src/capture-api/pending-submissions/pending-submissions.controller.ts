import { Body, Controller, Inject, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CaptureHttpError } from '../../common/errors/error-body';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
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
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class PendingSubmissionsController {
  constructor(@Inject(PendingSubmissionsService) private readonly service: PendingSubmissionsService) {}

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
