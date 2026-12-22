import { formatBusinessId, obsrId } from '../../common/ids';
import type { CaptureDb } from '../persistence/db.port';
import type { SubmissionKey, SubmissionState } from '../persistence/repositories/ports';
import type { CaptureStoreConfig } from '../persistence/store.config';

/**
 * `PendingSubmissionResponse` as `GET /pending-submissions/{clientId}` returns it (DTOs draft 6). A nullable field is
 * always present. No coordinates, notes, signed links or object keys can appear: the reader never selects them.
 */
export interface SubmissionReceipt {
  clientId: string;
  state: SubmissionState;
  generation: number;
  submissionVersion: number;
  manifestVersion: number;
  estateId: string;
  divisionId: string;
  images: Array<{ clientImageId: string; status: 'declared' | 'validated' | 'rejected' | 'deleted'; imageId: string | null }>;
  /** UTC ISO 8601 with Z; null only for a finalized submission whose pending row is gone (ruling needed). */
  expiresAt: string | null;
  restartAllowed: boolean;
  observationId: string | null;
  revisionId: string | null;
}

export const RECEIPT_READER = Symbol('RECEIPT_READER');

export interface ReceiptReader {
  /** null when the user has no fence row for the clientId (unknown and another user's look the same). */
  read(key: SubmissionKey): Promise<SubmissionReceipt | null>;
}

/**
 * ONE plain statement (one snapshot, no transaction, no lock, no write): the fence, its pending row, the observation
 * and the photos as sub-selects. The expiry is decided by the database clock in the same statement. The fence is
 * permanent, so the receipt of a finalized or expired submission survives the removal of the pending row, images and claims.
 */
const RECEIPT_SQL = `
SELECT f.generation AS f_generation, f.last_state, f.estate_id::text AS estate_id, f.division_id::text AS division_id,
       f.last_submission_version, f.last_manifest_version, f.expired_at,
       o.business_id AS obs_business_id,
       p.generation AS p_generation, p.state AS p_state, p.submission_version AS p_submission_version,
       p.manifest_version AS p_manifest_version, p.expires_at AS p_expires_at,
       COALESCE(p.state = 'expired' OR p.expires_at <= clock_timestamp(), false) AS lapsed,
       CASE WHEN f.observation_id IS NOT NULL THEN
         (SELECT COALESCE(json_agg(json_build_object('id', i.client_image_id, 'bid', i.business_id)
                                   ORDER BY i.client_image_id), '[]'::json)
            FROM observation_images i WHERE i.observation_id = f.observation_id)
       WHEN p.generation IS NOT NULL THEN
         (SELECT COALESCE(json_agg(json_build_object('id', i.client_image_id, 'status', i.status)
                                   ORDER BY i.client_image_id), '[]'::json)
            FROM pending_images i
           WHERE i.user_id = p.user_id AND i.resource_type = p.resource_type AND i.client_id = p.client_id)
       ELSE '[]'::json END AS images
  FROM capture_generation_fence f
  LEFT JOIN observations o ON o.id = f.observation_id AND o.user_id = f.user_id
  LEFT JOIN pending_submissions p
    ON p.user_id = f.user_id AND p.resource_type = f.resource_type AND p.client_id = f.client_id
 WHERE f.user_id = $1 AND f.resource_type = $2 AND f.client_id = $3`;

export class PgReceiptReader implements ReceiptReader {
  constructor(
    private readonly db: CaptureDb,
    private readonly config: Pick<CaptureStoreConfig, 'resourceType'>,
  ) {}

  async read(key: SubmissionKey): Promise<SubmissionReceipt | null> {
    const { rows } = await this.db.query(RECEIPT_SQL, [key.userId, this.config.resourceType, key.clientId]);
    if (rows.length !== 1) return null;
    const r = rows[0];
    const hasPending = r.p_generation !== null && r.p_generation !== undefined;
    const finalized = r.obs_business_id !== null && r.obs_business_id !== undefined;
    if (r.last_state === 'finalized' && !finalized) throw new Error('a finalized fence without its observation');

    let state: SubmissionState;
    if (finalized) state = 'finalized';
    else if (r.lapsed === true || (!hasPending && r.last_state === 'expired')) state = 'expired';
    else state = (hasPending ? r.p_state : r.last_state) as SubmissionState;

    const imageRows = r.images as Array<{ id: string; status?: SubmissionReceipt['images'][number]['status']; bid?: number | string }>;
    const images: SubmissionReceipt['images'] = imageRows.map((i) =>
      finalized
        ? { clientImageId: i.id, status: 'validated', imageId: formatBusinessId('IMG', Number(i.bid)) }
        : // an expired submission's photos are marked for deletion: never claim evidence that is going away
          { clientImageId: i.id, status: state === 'expired' ? 'deleted' : (i.status as 'declared'), imageId: null },
    );

    let expiresAt: Date | null = null;
    if (hasPending) expiresAt = r.p_expires_at as Date;
    else if (r.expired_at) expiresAt = r.expired_at as Date;

    const obsBusinessId = finalized ? formatBusinessId('OBS', Number(r.obs_business_id)) : null;
    return {
      clientId: key.clientId,
      state,
      generation: Number(hasPending ? r.p_generation : r.f_generation),
      submissionVersion: Number(hasPending ? r.p_submission_version : r.last_submission_version),
      manifestVersion: Number(hasPending ? r.p_manifest_version : r.last_manifest_version),
      estateId: r.estate_id as string,
      divisionId: r.division_id as string,
      images,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      restartAllowed: state === 'expired',
      observationId: obsBusinessId,
      revisionId: obsBusinessId ? obsrId(obsBusinessId, 1) : null,
    };
  }
}
