import { Controller, Get, Inject } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CaptureHttpError } from '../../common/errors/error-body';
import { CAPTURE_PERMISSIONS } from '../capture-api.config';
import {
  ApiCaptureAuth,
  ApiCaptureErrors,
  ApiClientIdParam,
  CAPTURE_API_TAG,
} from '../openapi/capture-openapi.decorators';
import { Receipt } from '../openapi/capture-openapi.schemas';
import { CAPTURE_STORE_CONFIG } from '../persistence/db.port';
import type { CaptureStoreConfig } from '../persistence/store.config';
import { CaptureRoute } from '../pipeline/capture-route.decorator';
import { CaptureContext, type CaptureRequestContext } from '../pipeline/request-context';
import { RECEIPT_READER, type ReceiptReader, type SubmissionReceipt } from './receipt.reader';

/**
 * Route 5 of the P0 API: GET /api/v1/pending-submissions/{clientId}, the receipt in every state. Read only: no
 * idempotency entry, no transaction, no lock, no write. The pipeline guard runs first (stored pair only: an unknown
 * or foreign clientId is 404 and never reaches the evaluator, ID-03). A read needs current authorization but has no
 * commit age check (state design). The permission is the one DTOs draft 6 names for this route (ruling needed: the
 * working spec calls the read permission open).
 */
@ApiTags(CAPTURE_API_TAG)
@Controller('pending-submissions') // the api/v1 prefix is the global prefix (src/common/http/api-prefix.ts)
export class ReceiptController {
  constructor(
    @Inject(RECEIPT_READER) private readonly reader: ReceiptReader,
    @Inject(CAPTURE_STORE_CONFIG) private readonly config: Pick<CaptureStoreConfig, 'resourceType'>,
  ) {}

  @ApiOperation({
    operationId: 'getPendingSubmissionReceipt',
    summary: 'Read the receipt of a pending submission (route 5)',
    description:
      'The receipt in every state (evidence_pending, quarantined, expired, finalized). Read only: no idempotency key, no write. After the pending row is gone the answer comes from the permanent record; `expiresAt` is then null for a finalized submission.\n\n' +
      'Permission (PROVISIONAL, ID-13): `capture.observation.submit`. OPEN RULING: the working specification calls the read permission open; DTOs draft 6 names `submit` for this route. Scope: the stored estate/division pair only (an unknown clientId is 404 and never reaches Identity).',
  })
  @ApiCaptureAuth()
  @ApiClientIdParam()
  @ApiResponse({ status: 200, description: 'The receipt. `expiresAt` is nullable here (and only here).', type: Receipt })
  @ApiCaptureErrors(['not_found'])
  @Get(':clientId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    params: ['clientId'],
    pair: 'stored_only',
  })
  async get(@CaptureContext() context: CaptureRequestContext): Promise<SubmissionReceipt> {
    const clientId = context.params.clientId;
    if (!clientId) throw new Error('route 5 needs the clientId parameter');
    const receipt = await this.reader.read({ userId: context.claims.sub, resourceType: this.config.resourceType, clientId });
    if (!receipt) throw new CaptureHttpError('not_found'); // the fence is permanent: only a race with nothing can get here
    return receipt;
  }
}
