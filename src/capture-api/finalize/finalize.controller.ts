import { Body, Controller, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CaptureHttpError } from '../../common/errors/error-body';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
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
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class FinalizeController {
  constructor(@Inject(FinalizeService) private readonly service: FinalizeService) {}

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
