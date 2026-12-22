import { CaptureHttpError } from '../../common/errors/error-body';
import type { CaptureStoreConfig } from '../persistence/store.config';
import type { CaptureRequestContext } from '../pipeline/request-context';
import { beginIdempotency } from '../pipeline/idempotency-step';
import { assertAuthorizationFresh, withFreshAuthorization } from '../pipeline/authorization-freshness';
import type { PipelineRuntime } from '../capture-api.tokens';
import type { IdempotencyService, Ownership, StoredAnswerView } from '../persistence/idempotency/idempotency.service';
import type { IdempotentUnitOfWork } from '../persistence/idempotency/idempotent-unit-of-work';
import type { SubmissionStateReader } from '../persistence/pg-submission-state-reader';
import type { QuarantineHashRepository } from '../persistence/repositories/pg-quarantine.repository';
import type { ManifestImage, ScopePair, SubmissionKey } from '../persistence/repositories/ports';
import type {
  CreateInitialResult,
  ManifestRefusal,
  ReplaceResult,
  SubmissionStore,
} from '../persistence/submission-store';
import { type ParsedPut, parsePutBody } from './pending-submission.request';
import { buildReceipt, replayRefusal } from './pending-submission.receipt';

export interface RouteReply {
  status: number;
  body: Record<string, unknown>;
}

type Outcome = CreateInitialResult | ReplaceResult;

/** PostgreSQL check_violation: a typed column CHECK the body check did not foresee is a field that breaks its rule. */
const CHECK_VIOLATION = '23514';
const sqlState = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;

const sameDeclaration = (a: ManifestImage, b: ManifestImage) =>
  a.clientImageId === b.clientImageId && a.contentType === b.contentType && a.sizeBytes === b.sizeBytes && a.sha256 === b.sha256;

const samePair = (a: ScopePair, b: ScopePair) =>
  a.estateId.toLowerCase() === b.estateId.toLowerCase() && a.divisionId.toLowerCase() === b.divisionId.toLowerCase();

/**
 * Route 1, PUT /pending-submissions/{clientId}: initial create (201) and replace (200). The pipeline guard has
 * already done steps 1 to 5 (authorization, with the stored pair when a record exists), so a replay never bypasses
 * current authorization. This service does step 6 (body shape), step 7 (reserve or replay), then ONE short
 * transaction with the single lock order and the stored answer in the same transaction, and the authorization age
 * check immediately before the commit.
 */
export class PendingSubmissionsService {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly unit: IdempotentUnitOfWork,
    private readonly store: SubmissionStore,
    private readonly states: SubmissionStateReader,
    private readonly quarantine: QuarantineHashRepository,
    private readonly config: Pick<CaptureStoreConfig, 'resourceType' | 'photoLimits'>,
    private readonly runtime: Pick<PipelineRuntime, 'clock' | 'monotonicClock' | 'config'>,
  ) {}

  async put(context: CaptureRequestContext, rawBody: unknown): Promise<RouteReply> {
    const parsed = parsePutBody(rawBody); // rule 3 (the content type was checked by the controller)
    const clientId = context.params.clientId;
    if (!clientId) throw new Error('route 1 needs the clientId parameter');
    if (context.pairSource === 'requested' && !samePair(context.pair, parsed.pair)) {
      throw new Error('the authorized requested pair differs from the body'); // the guard read the same body
    }

    // Rule 4: reserve or replay (before the initial-create-only rule and every record rule).
    const decision = await beginIdempotency(this.idempotency, context, parsed.kind, { body: rawBody });
    if (decision.kind === 'replay') return this.replay(context, parsed.kind, decision.answer);

    // Rules 5 to 12 in one short transaction; the age of the authorization answer is checked before the commit.
    const result = await withFreshAuthorization(context.authorization, (authorization) =>
      this.attempt(context, parsed, decision.ownership, authorization),
    );
    if (result.kind === 'replay') return this.replay(context, parsed.kind, result.answer);
    if (result.kind === 'unanswered') throw this.refusal(context, clientId, result.value);
    return { status: result.answer.status, body: result.answer.body };
  }

  private async attempt(
    context: CaptureRequestContext,
    parsed: ParsedPut,
    ownership: Ownership,
    authorization: CaptureRequestContext['authorization'],
  ) {
    const key: SubmissionKey = {
      userId: context.claims.sub,
      resourceType: this.config.resourceType,
      clientId: ownership.clientId,
    };
    try {
      return await this.unit.run<Outcome>(
        ownership,
        (ctx) => (parsed.kind === 'create' ? this.create(ctx, key, parsed) : this.replaceWork(ctx, key, parsed)),
        { beforeCommit: () => assertAuthorizationFresh(authorization, this.runtime) },
      );
    } catch (error) {
      if (sqlState(error) === CHECK_VIOLATION) throw new CaptureHttpError('validation_failed');
      throw error;
    }
  }

  private async create(ctx: Parameters<SubmissionStore['createInitial']>[0], key: SubmissionKey, parsed: ParsedPut) {
    const created = await this.store.createInitial(ctx, {
      key,
      pair: parsed.pair,
      metadata: parsed.metadata,
      images: parsed.images,
      validate: () => this.assertPhotoCount(parsed.images),
    });
    if (created.outcome !== 'created') return { value: created as Outcome };
    const body = buildReceipt({
      clientId: key.clientId,
      state: 'evidence_pending',
      generation: created.generation,
      submissionVersion: created.submissionVersion,
      manifestVersion: created.manifestVersion,
      pair: parsed.pair,
      images: parsed.images.map((i) => ({ clientImageId: i.clientImageId, status: 'declared' as const })),
      expiresAt: created.expiresAt,
    });
    return {
      value: created as Outcome,
      answer: {
        status: 201,
        body: body as unknown as Record<string, unknown>,
        resulting: { generation: 1, submissionVersion: 1, manifestVersion: 1 },
      },
    };
  }

  private async replaceWork(ctx: Parameters<SubmissionStore['replace']>[0], key: SubmissionKey, parsed: ParsedPut) {
    const replaced = await this.store.replace(ctx, {
      key,
      expectedGeneration: parsed.generation as number,
      expectedSubmissionVersion: parsed.expectedSubmissionVersion as number,
      pair: parsed.pair,
      metadata: parsed.metadata,
      images: parsed.images,
      refuse: (info) => this.refuseManifest(key, parsed.images, info),
    });
    if (replaced.outcome !== 'replaced') return { value: replaced as Outcome };
    const body = buildReceipt({
      clientId: key.clientId,
      state: replaced.state,
      generation: replaced.generation,
      submissionVersion: replaced.submissionVersion,
      manifestVersion: replaced.manifestVersion,
      pair: parsed.pair,
      images: replaced.images,
      expiresAt: replaced.expiresAt,
    });
    return {
      value: replaced as Outcome,
      answer: {
        status: 200,
        body: body as unknown as Record<string, unknown>,
        resulting: {
          generation: replaced.generation,
          submissionVersion: replaced.submissionVersion,
          manifestVersion: replaced.manifestVersion,
        },
      },
    };
  }

  /** Photo limits: one configuration value, 1 and 1 in P0 (Rev 7.3). Rule 12, after the record and state rules. */
  private assertPhotoCount(images: readonly ManifestImage[]): void {
    const { min, max } = this.config.photoLimits;
    if (images.length < min || images.length > max) throw new CaptureHttpError('photo_count_out_of_range');
  }

  /**
   * Rule 12 for a replace, after rules 6 to 10 and the pair rule held (the store calls this only then): the photo
   * count, then the quarantine rules of the state design. While the submission is `quarantined`, a changed manifest
   * must drop the held photo (a kept, unchanged rejected photo is 422 `submission_quarantined`); and a changed
   * manifest never declares a SHA-256 that is still in the quarantine record (90 days, B1.4).
   */
  private async refuseManifest(
    key: SubmissionKey,
    requested: readonly ManifestImage[],
    info: Parameters<NonNullable<Parameters<SubmissionStore['replace']>[1]['refuse']>>[0],
  ): Promise<ManifestRefusal | null> {
    const { min, max } = this.config.photoLimits;
    if (requested.length < min || requested.length > max) return 'photo_count_out_of_range';
    if (!info.manifestChanged) return null; // metadata only: the state stays as it is
    if (
      info.state === 'quarantined' &&
      info.existing.some((old) => old.status === 'rejected' && requested.some((image) => sameDeclaration(old, image)))
    ) {
      return 'submission_quarantined';
    }
    const held = await this.quarantine.findHeld(
      info.ctx,
      { userId: key.userId, clientId: key.clientId, sha256s: requested.map((i) => i.sha256) },
      info.instant,
    );
    return held.size > 0 ? 'submission_quarantined' : null;
  }

  /** A replay candidate is returned only while it is still current (tests 19 and 34); otherwise the 409 or 410. */
  private async replay(
    context: CaptureRequestContext,
    operation: 'create' | 'replace',
    answer: StoredAnswerView,
  ): Promise<RouteReply> {
    const clientId = context.params.clientId as string;
    const current = await this.states.current({
      userId: context.claims.sub,
      resourceType: this.config.resourceType,
      clientId,
    });
    const refusal = replayRefusal(clientId, operation, answer.resulting, current);
    if (refusal) throw refusal;
    return { status: answer.status, body: answer.body };
  }

  /** The answer of a write that changed nothing, by the precedence list (rules 5 to 12). */
  private refusal(context: CaptureRequestContext, clientId: string, outcome: Outcome): CaptureHttpError {
    switch (outcome.outcome) {
      case 'exists': {
        // ruling 1: the loser of a create race was authorized for its own pair before any record existed; it learns
        // only that the clientId is taken.
        if (context.pairSource === 'requested') return new CaptureHttpError('submission_generation_stale', { clientId });
        const { fence, pending } = outcome.existing;
        if (fence.observationId || fence.lastState === 'finalized') {
          return new CaptureHttpError('submission_already_finalized', { clientId });
        }
        if (pending?.timedOut || fence.lastState === 'expired' || pending?.state === 'expired') {
          // A PUT without generation is never a restart (rule 7): the receipt tells the phone to restart.
          return new CaptureHttpError('submission_generation_stale', {
            clientId,
            currentGeneration: fence.generation,
            state: 'expired',
            restartAllowed: true,
          });
        }
        return new CaptureHttpError('submission_generation_stale', { clientId, currentGeneration: fence.generation });
      }
      case 'not_found':
        return new CaptureHttpError('not_found');
      case 'finalized':
        return new CaptureHttpError('submission_already_finalized', { clientId });
      case 'expired':
        return new CaptureHttpError('submission_expired', { restartAllowed: true });
      case 'generation_stale':
        return new CaptureHttpError('submission_generation_stale', { clientId, currentGeneration: outcome.currentGeneration });
      case 'version_conflict':
        return new CaptureHttpError('submission_version_conflict', { currentSubmissionVersion: outcome.currentSubmissionVersion });
      case 'context_immutable':
        return new CaptureHttpError('capture_context_immutable');
      case 'refused':
        return new CaptureHttpError(outcome.code);
      default:
        throw new Error(`route 1 has no answer for the outcome ${outcome.outcome}`);
    }
  }
}
