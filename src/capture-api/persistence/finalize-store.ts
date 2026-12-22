import { randomUUID } from 'node:crypto';
import { formatBusinessId, obsrId } from '../../common/ids';
import { DEFAULT_STORE_CONFIG, type CaptureStoreConfig } from './store.config';
import { createPgRepositories, InconsistentStateError, type SubmissionRepositories } from './submission-store';
import { LOCK_STEP } from './transaction/lock-order';
import type { TransactionContext } from './transaction/transaction-context';
import type { ClaimState, SubmissionKey } from './repositories/ports';

/** What route 4 sends: the three counters of the finalize request (all required). */
export interface FinalizeRequest {
  generation: number;
  manifestVersion: number;
  submissionVersion: number;
}

/** The ids and the time of the answer (`FinalizeResponse`, DTOs draft 6). Business ids only: no internal uuid. */
export interface FinalizedIds {
  observationId: string;
  revisionId: string;
  revisionNumber: 1;
  state: 'finalized';
  /** UTC ISO 8601 with a Z suffix. */
  submittedAt: string;
  images: Array<{ clientImageId: string; imageId: string }>;
}

/** Why the transaction finalized nothing: the precedence list (rules 5 to 12), decided on the LOCKED rows. */
export type FinalizeRefusal =
  | { outcome: 'not_found' }
  | { outcome: 'expired' }
  | { outcome: 'generation_stale'; currentGeneration: number }
  | { outcome: 'manifest_changed' }
  | { outcome: 'version_conflict'; currentSubmissionVersion: number }
  | { outcome: 'quarantined' }
  | { outcome: 'photo_count_out_of_range' }
  | { outcome: 'incomplete' };

export type FinalizeResult =
  /** This transaction created the observation (201). */
  | { outcome: 'finalized'; ids: FinalizedIds; generation: number; submissionVersion: number; manifestVersion: number }
  /** The submission was finalized earlier: the stored ids (200), whatever the request's counters say (rule 6). */
  | { outcome: 'already_finalized'; ids: FinalizedIds; generation: number; submissionVersion: number; manifestVersion: number }
  | FinalizeRefusal;

const KEY = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
const keyParams = (k: SubmissionKey): unknown[] => [k.userId, k.resourceType, k.clientId];

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

/**
 * Route 4 over the B1 schema: the finalize transaction, in the single lock order (0 idempotency entry, 1 fence,
 * 2 pending row, 3 images in client_image_id order, 4 claims in object_key order, 5 new rows). It runs inside
 * IdempotentUnitOfWork, so the stored answer is written in the same transaction. A TransactionContext holds no
 * Identity or storage port, so neither can be called here.
 *
 * What it writes, in ONE transaction (nothing is partial): the claims turn `finalized` with one conditional update
 * whose row count must equal the photo count; the observation (internal uuid, sequence business id), revision 1 and
 * one observation image per photo (copied from the locked rows by INSERT ... SELECT, so no coordinates, notes or
 * object keys pass through application memory); the fence becomes `finalized` with `observation_id`; the pending row
 * becomes `finalized` and stays (ruling needed, docs/CAPTURE_B2_8_FINALIZE.md). No outbox record: the outbox is B4.
 */
export class FinalizeStore {
  constructor(
    private readonly repos: SubmissionRepositories = createPgRepositories(),
    private readonly config: Pick<CaptureStoreConfig, 'photoLimits'> = DEFAULT_STORE_CONFIG,
  ) {}

  async finalize(ctx: TransactionContext, key: SubmissionKey, request: FinalizeRequest): Promise<FinalizeResult> {
    const { fences, pendings, images, claims } = this.repos;
    ctx.reserveIdempotencyStep();
    const fence = await fences.lock(ctx, key);
    if (!fence) return { outcome: 'not_found' };
    // Rule 6: a finalized submission answers with the stored ids, before any version rule.
    if (fence.observationId || fence.lastState === 'finalized') {
      return {
        outcome: 'already_finalized',
        ids: await this.readIds(ctx, key),
        generation: fence.generation,
        submissionVersion: fence.lastSubmissionVersion,
        manifestVersion: fence.lastManifestVersion,
      };
    }
    const pending = await pendings.lock(ctx, key);
    if (!pending) {
      if (fence.lastState === 'expired') return { outcome: 'expired' };
      throw new InconsistentStateError('live fence without a pending row');
    }
    const rows = await images.lockAll(ctx, key);
    const objectKeys = rows.map((i) => i.objectKey).filter((k): k is string => k !== null);
    const claimRows: ClaimState[] = objectKeys.length > 0 ? await claims.lockByKeys(ctx, objectKeys) : [];
    const instant = await ctx.instant(); // one database instant, after every lock of the operation

    // Rule 7: expired (a record at or past expires_at is expired even before the sweep).
    if (pending.state === 'expired' || (await pendings.isExpired(ctx, key, instant))) return { outcome: 'expired' };
    // Rules 8 to 10: generation, manifest version, submission version.
    if (fence.generation !== request.generation) return { outcome: 'generation_stale', currentGeneration: fence.generation };
    if (pending.manifestVersion !== request.manifestVersion) return { outcome: 'manifest_changed' };
    if (pending.submissionVersion !== request.submissionVersion) {
      return { outcome: 'version_conflict', currentSubmissionVersion: pending.submissionVersion };
    }
    // Rule 11: quarantine.
    if (pending.state === 'quarantined' || rows.some((i) => i.status === 'rejected')) return { outcome: 'quarantined' };
    // Rule 12: business rules. The photo count limits, then every declared photo validated with a usable claim.
    const { min, max } = this.config.photoLimits;
    if (rows.length < min || rows.length > max) return { outcome: 'photo_count_out_of_range' };
    const byKey = new Map(claimRows.map((c) => [c.objectKey, c]));
    const complete = rows.every((i) => {
      if (i.status !== 'validated' || i.objectKey === null) return false;
      const claim = byKey.get(i.objectKey);
      return claim !== undefined && claim.kind === 'evidence' && !claim.finalized;
    });
    if (!complete) return { outcome: 'incomplete' };

    // The writes. Every statement is conditional and its row count is checked: a loss while every lock is held is a
    // programming error (InconsistentStateError rolls the whole transaction back, nothing is partial).
    const finalizedClaims = await ctx.write(
      LOCK_STEP.claims,
      `UPDATE object_key_claims SET finalized = true, updated_at = now()
        WHERE object_key = ANY($4::text[]) AND user_id = $1 AND resource_type = $2 AND client_id = $3
          AND kind = 'evidence' AND finalized = false`,
      [...keyParams(key), objectKeys],
    );
    if (finalizedClaims !== rows.length) {
      throw new InconsistentStateError(`finalize changed ${finalizedClaims} claims for ${rows.length} photos`);
    }

    const observation = await ctx.writeReturning(
      LOCK_STEP.newRows,
      `INSERT INTO observations
         (id, user_id, resource_type, client_id, estate_id, division_id, state, current_revision_id, revision_number,
          captured_at, captured_at_utc_offset_minutes, latitude, longitude, location_accuracy_meters, location_source,
          catalog_version, suspected_disease_id, severity, symptom_ids, details, notes, submitted_at)
       SELECT gen_random_uuid(), p.user_id, p.resource_type, p.client_id, f.estate_id, f.division_id, 'evidence_complete',
              $4::uuid, 1, p.captured_at, p.captured_at_utc_offset_minutes, p.latitude, p.longitude,
              p.location_accuracy_meters, p.location_source, p.catalog_version, p.suspected_disease_id, p.severity,
              p.symptom_ids, p.details, p.notes, $5::timestamptz
         FROM pending_submissions p
         JOIN capture_generation_fence f
           ON f.user_id = p.user_id AND f.resource_type = p.resource_type AND f.client_id = p.client_id
        WHERE p.user_id = $1 AND p.resource_type = $2 AND p.client_id = $3 AND p.generation = $6
       RETURNING id, business_id, submitted_at`,
      [...keyParams(key), randomUUID(), instant, request.generation],
    );
    if (observation.length !== 1) throw new InconsistentStateError('the observation was not created');
    const observationUuid = observation[0].id as string;
    const obsBusinessId = formatBusinessId('OBS', Number(observation[0].business_id));

    // Revision 1: the snapshot of the metadata and the photo list, built by the database from the locked rows.
    const revision = await ctx.write(
      LOCK_STEP.newRows,
      `INSERT INTO observation_revisions (id, observation_id, revision_number, applied_at, snapshot)
       SELECT o.current_revision_id, o.id, 1, $2::timestamptz,
              jsonb_build_object(
                'snapshotVersion', 1,
                'estateId', o.estate_id, 'divisionId', o.division_id,
                'capturedAt', o.captured_at, 'capturedAtUtcOffsetMinutes', o.captured_at_utc_offset_minutes,
                'location', jsonb_build_object('lat', o.latitude, 'lng', o.longitude,
                                               'accuracyMeters', o.location_accuracy_meters, 'source', o.location_source),
                'catalogVersion', o.catalog_version, 'suspectedDiseaseId', o.suspected_disease_id,
                'symptomIds', to_jsonb(o.symptom_ids), 'severity', o.severity, 'details', o.details, 'notes', o.notes,
                'imageCount', $3::int)
         FROM observations o WHERE o.id = $1`,
      [observationUuid, instant, rows.length],
    );
    if (revision !== 1) throw new InconsistentStateError('revision 1 was not created');

    const imageRows = await ctx.writeReturning(
      LOCK_STEP.newRows,
      `INSERT INTO observation_images
         (observation_id, user_id, resource_type, client_id, client_image_id, generation, object_key, content_type,
          size_bytes, sha256)
       SELECT $4::uuid, i.user_id, i.resource_type, i.client_id, i.client_image_id, i.generation, i.object_key,
              i.content_type, i.size_bytes, i.sha256
         FROM pending_images i
        WHERE i.user_id = $1 AND i.resource_type = $2 AND i.client_id = $3 AND i.status = 'validated'
        ORDER BY i.client_image_id
       RETURNING client_image_id, business_id`,
      [...keyParams(key), observationUuid],
    );
    if (imageRows.length !== rows.length) throw new InconsistentStateError('the observation images were not created');

    // The fence is the permanent anchor: finalized, with the observation (one statement, set once).
    const fenced = await ctx.write(
      LOCK_STEP.fence,
      `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4::uuid, updated_at = now()
        WHERE ${KEY} AND generation = $5 AND observation_id IS NULL AND last_state = 'evidence_pending'`,
      [...keyParams(key), observationUuid, request.generation],
    );
    if (fenced !== 1) throw new InconsistentStateError('the fence could not be finalized');
    // The pending row follows (ruling needed): finalized, kept as the evidence reference until the cleanup (B5).
    const moved = await ctx.write(
      LOCK_STEP.pending,
      `UPDATE pending_submissions SET state = 'finalized', updated_at = now()
        WHERE ${KEY} AND generation = $4 AND state = 'evidence_pending'
          AND submission_version = $5 AND manifest_version = $6`,
      [...keyParams(key), request.generation, request.submissionVersion, request.manifestVersion],
    );
    if (moved !== 1) throw new InconsistentStateError('the pending row could not be finalized');

    return {
      outcome: 'finalized',
      generation: fence.generation,
      submissionVersion: pending.submissionVersion,
      manifestVersion: pending.manifestVersion,
      ids: {
        observationId: obsBusinessId,
        revisionId: obsrId(obsBusinessId, 1),
        revisionNumber: 1,
        state: 'finalized',
        submittedAt: iso(observation[0].submitted_at),
        images: imageRows
          .map((r) => ({
            clientImageId: r.client_image_id as string,
            imageId: formatBusinessId('IMG', Number(r.business_id)),
          }))
          .sort((a, b) => (a.clientImageId < b.clientImageId ? -1 : a.clientImageId > b.clientImageId ? 1 : 0)),
      },
    };
  }

  /** The stored ids of a finalized submission (a plain read: every row involved is immutable). */
  private async readIds(ctx: TransactionContext, key: SubmissionKey): Promise<FinalizedIds> {
    const obs = await ctx.read(
      `SELECT o.business_id, o.submitted_at, o.id
         FROM observations o
         JOIN capture_generation_fence f ON f.observation_id = o.id AND f.user_id = o.user_id
          AND f.resource_type = o.resource_type AND f.client_id = o.client_id
        WHERE f.user_id = $1 AND f.resource_type = $2 AND f.client_id = $3`,
      keyParams(key),
    );
    if (obs.length !== 1) throw new InconsistentStateError('a finalized fence without its observation');
    const imgs = await ctx.read(
      'SELECT client_image_id, business_id FROM observation_images WHERE observation_id = $1 ORDER BY client_image_id',
      [obs[0].id],
    );
    const obsBusinessId = formatBusinessId('OBS', Number(obs[0].business_id));
    return {
      observationId: obsBusinessId,
      revisionId: obsrId(obsBusinessId, 1),
      revisionNumber: 1,
      state: 'finalized',
      submittedAt: iso(obs[0].submitted_at),
      images: imgs.map((r) => ({
        clientImageId: r.client_image_id as string,
        imageId: formatBusinessId('IMG', Number(r.business_id)),
      })),
    };
  }
}
