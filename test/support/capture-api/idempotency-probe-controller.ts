import { Body, Controller, Inject, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CAPTURE_PERMISSIONS } from '../../../src/capture-api/capture-api.config';
import { CAPTURE_STORE_CONFIG } from '../../../src/capture-api/persistence/db.port';
import { IdempotencyService } from '../../../src/capture-api/persistence/idempotency/idempotency.service';
import { IdempotentUnitOfWork } from '../../../src/capture-api/persistence/idempotency/idempotent-unit-of-work';
import { SubmissionStore } from '../../../src/capture-api/persistence/submission-store';
import type { CaptureStoreConfig } from '../../../src/capture-api/persistence/store.config';
import { beginIdempotency } from '../../../src/capture-api/pipeline/idempotency-step';
import { CaptureRoute } from '../../../src/capture-api/pipeline/capture-route.decorator';
import { CaptureContext, type CaptureRequestContext } from '../../../src/capture-api/pipeline/request-context';
import { CaptureHttpError } from '../../../src/common/errors/error-body';
import type { Request } from 'express';

/** Observation points for tests: how often the business work ran, and a hook to slow it down. */
export const probeState = {
  workRuns: 0,
  beforeCompletion: undefined as undefined | (() => Promise<void>),
};

const pairFromHeaders = (request: Request) => {
  const estateId = request.headers['x-test-estate'];
  const divisionId = request.headers['x-test-division'];
  return typeof estateId === 'string' && typeof divisionId === 'string' ? { estateId, divisionId } : undefined;
};

/**
 * TEST ONLY. Exercises pipeline step 7 end to end with the real repositories: reserve, replay, in progress, reuse
 * and an atomic completion (a real create plus the stored answer). Not a Capture route; never registered by the
 * module. The create here uses fixed synthetic metadata; the request body only matters for the fingerprint.
 */
@Controller('idempotency-probe') // served under the global prefix: /api/v1/idempotency-probe
export class IdempotencyProbeController {
  constructor(
    @Inject(IdempotencyService) private readonly service: IdempotencyService,
    @Inject(IdempotentUnitOfWork) private readonly unit: IdempotentUnitOfWork,
    @Inject(SubmissionStore) private readonly store: SubmissionStore,
    @Inject(CAPTURE_STORE_CONFIG) private readonly config: CaptureStoreConfig,
  ) {}

  @Put(':clientId')
  @CaptureRoute({
    permission: CAPTURE_PERMISSIONS.submit,
    headers: { idempotencyKey: 'required', generation: 'optional' },
    params: ['clientId'],
    pair: 'stored_or_requested',
    requestedPair: pairFromHeaders,
  })
  async probe(
    @CaptureContext() context: CaptureRequestContext,
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) response: Response,
  ) {
    const decision = await beginIdempotency(this.service, context, 'create', { body: body ?? {} });
    if (decision.kind === 'replay') {
      response.status(decision.answer.status);
      return decision.answer.body;
    }
    const clientId = context.params.clientId as string;
    const result = await this.unit.run<unknown>(decision.ownership, async (ctx) => {
      probeState.workRuns += 1;
      const created = await this.store.createInitial(ctx, {
        key: { userId: context.claims.sub, resourceType: this.config.resourceType, clientId },
        pair: context.pair,
        metadata: {
          capturedAt: '2026-12-20T16:41:05+05:30', capturedAtUtcOffsetMinutes: 330, latitude: 6.9, longitude: 79.8,
          locationAccuracyMeters: 5, locationSource: 'device', catalogVersion: 'synthetic-catalog',
          suspectedDiseaseId: 'synthetic-disease', severity: 'synthetic-severity', symptomIds: [], details: null, notes: null,
        },
        images: [],
      });
      if (created.outcome !== 'created') return { value: created };
      await probeState.beforeCompletion?.();
      return {
        value: created,
        answer: {
          status: 201,
          body: { clientId, state: 'evidence_pending', generation: 1, submissionVersion: 1, manifestVersion: 1 },
          resulting: { generation: 1, submissionVersion: 1, manifestVersion: 1 },
        },
      };
    });
    if (result.kind === 'replay') {
      response.status(result.answer.status);
      return result.answer.body;
    }
    if (result.kind === 'unanswered') throw new CaptureHttpError('submission_generation_stale', { clientId });
    response.status(result.answer.status);
    return result.answer.body;
  }
}
