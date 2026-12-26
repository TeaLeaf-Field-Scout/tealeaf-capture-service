import { Controller, Inject, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
import { CaptureRoute } from '../pipeline/capture-route.decorator';
import { CaptureContext, type CaptureRequestContext } from '../pipeline/request-context';
import { UploadService } from './upload.service';

/**
 * Route 3 of the P0 API: PUT /api/v1/pending-submissions/{clientId}/images/{clientImageId}, the raw photo (200).
 * Registered by CaptureApiModule.forRoot only when a database AND an object-storage port are supplied. The pipeline
 * guard runs first (stored pair only: an unknown clientId is 404 and never reaches the evaluator). The body is read
 * from the request stream by the service, never parsed and never held whole.
 */
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class UploadController {
  constructor(@Inject(UploadService) private readonly service: UploadService) {}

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
