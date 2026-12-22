import type { PipelineRuntime } from '../capture-api.tokens';
import { assertAuthorizationFresh, withFreshAuthorization } from '../pipeline/authorization-freshness';
import { beginIdempotency } from '../pipeline/idempotency-step';
import type { CaptureRequestContext } from '../pipeline/request-context';
import type { FinalizeResult, FinalizeStore, FinalizeRequest } from '../persistence/finalize-store';
import type { IdempotencyService, Ownership } from '../persistence/idempotency/idempotency.service';
import type { IdempotentUnitOfWork } from '../persistence/idempotency/idempotent-unit-of-work';
import type { SubmissionKey } from '../persistence/repositories/ports';
import type { CaptureStoreConfig } from '../persistence/store.config';
import { finalizeRefusalError, parseFinalizeBody } from './finalize.request';

export interface FinalizeReply {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Route 4, POST /pending-submissions/{clientId}/finalize: 201 on the first success, 200 with the same ids on every
 * replay. The pipeline guard did steps 1 to 5 with the STORED pair only (an unknown or foreign clientId is 404 and
 * never reaches the evaluator; a replay after the permission was removed is 403 with no ids). Then:
 *   body shape (step 6) -> reserve or replay (step 7, 30 s JSON lease) -> ONE short transaction (lock order, rules 5
 *   to 12 on the locked rows, the conditional writes, the stored answer, the authorization age check before COMMIT).
 * No Identity or storage call is made while the transaction is open. No outbox record is written (the outbox is B4).
 */
export class FinalizeService {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly unit: IdempotentUnitOfWork,
    private readonly store: FinalizeStore,
    private readonly config: Pick<CaptureStoreConfig, 'resourceType'>,
    private readonly runtime: Pick<PipelineRuntime, 'clock' | 'monotonicClock' | 'config'>,
  ) {}

  async post(context: CaptureRequestContext, rawBody: unknown): Promise<FinalizeReply> {
    const clientId = context.params.clientId;
    if (!clientId) throw new Error('route 4 needs the clientId parameter');
    const request = parseFinalizeBody(rawBody); // rule 3 (the content type was checked by the controller)

    // Rule 4: reserve or replay. A stored finalize answer never goes stale (finalized is permanent), so a replay is
    // the stored body with 200 (the pipeline already checked current authorization against the stored pair).
    const decision = await beginIdempotency(this.idempotency, context, 'finalize', { body: request });
    if (decision.kind === 'replay') return { status: 200, body: decision.answer.body };

    const result = await withFreshAuthorization(context.authorization, (authorization) =>
      this.attempt(context, request, decision.ownership, authorization),
    );
    if (result.kind === 'replay') return { status: 200, body: result.body }; // lost the reservation to a finished winner
    if (result.kind === 'refused') throw finalizeRefusalError(result.refusal, clientId);
    return { status: result.status, body: result.body };
  }

  private async attempt(
    context: CaptureRequestContext,
    request: FinalizeRequest,
    ownership: Ownership,
    authorization: CaptureRequestContext['authorization'],
  ) {
    assertAuthorizationFresh(authorization, this.runtime); // outside any lock: the cheap exit before the transaction
    const key: SubmissionKey = {
      userId: context.claims.sub,
      resourceType: this.config.resourceType,
      clientId: ownership.clientId,
    };
    const result = await this.unit.run<FinalizeResult>(
      ownership,
      async (ctx) => {
        const done = await this.store.finalize(ctx, key, request);
        if (done.outcome !== 'finalized' && done.outcome !== 'already_finalized') return { value: done };
        const status = done.outcome === 'finalized' ? 201 : 200;
        const body = done.ids as unknown as Record<string, unknown>;
        return {
          value: done,
          answer: {
            status,
            body,
            resulting: {
              generation: done.generation,
              submissionVersion: done.submissionVersion,
              manifestVersion: done.manifestVersion,
            },
          },
        };
      },
      { beforeCommit: () => assertAuthorizationFresh(authorization, this.runtime) },
    );
    if (result.kind === 'replay') return { kind: 'replay' as const, body: result.answer.body };
    if (result.kind === 'unanswered') {
      const refusal = result.value;
      if (refusal.outcome === 'finalized' || refusal.outcome === 'already_finalized') {
        throw new Error('a finalized outcome always stores its answer');
      }
      return { kind: 'refused' as const, refusal };
    }
    return { kind: 'answered' as const, status: result.answer.status, body: result.answer.body };
  }
}

