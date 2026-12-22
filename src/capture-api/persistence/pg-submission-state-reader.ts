import type { CaptureDb } from './db.port';
import type { CaptureStoreConfig } from './store.config';
import type { SubmissionKey, SubmissionState } from './repositories/ports';

/** What the replay currency check needs: the state and the three counters as they are right now. */
export interface CurrentSubmission {
  state: SubmissionState;
  generation: number;
  submissionVersion: number;
  manifestVersion: number;
}

export interface SubmissionStateReader {
  /** null when no fence row exists for the key. */
  current(key: SubmissionKey): Promise<CurrentSubmission | null>;
}

/**
 * Reads the current state of one submission with ONE plain statement (a consistent snapshot, no lock, no
 * transaction): the fence and its pending row, with the expiry decided by the database clock. The stored answer of
 * a replay is checked against this (stored-answer rule); the answer itself is never changed by it.
 */
export class PgSubmissionStateReader implements SubmissionStateReader {
  constructor(
    private readonly db: CaptureDb,
    private readonly config: Pick<CaptureStoreConfig, 'resourceType'>,
  ) {}

  async current(key: SubmissionKey): Promise<CurrentSubmission | null> {
    const { rows } = await this.db.query(
      `SELECT f.generation AS f_generation, f.last_state, f.observation_id IS NOT NULL AS finalized,
              f.last_submission_version, f.last_manifest_version,
              p.generation AS p_generation, p.state AS p_state, p.submission_version AS p_submission_version,
              p.manifest_version AS p_manifest_version,
              COALESCE(p.state = 'expired' OR p.expires_at <= clock_timestamp(), false) AS lapsed
         FROM capture_generation_fence f
         LEFT JOIN pending_submissions p
           ON p.user_id = f.user_id AND p.resource_type = f.resource_type AND p.client_id = f.client_id
        WHERE f.user_id = $1 AND f.resource_type = $2 AND f.client_id = $3`,
      [key.userId, this.config.resourceType, key.clientId],
    );
    if (rows.length !== 1) return null;
    const row = rows[0];
    const hasPending = row.p_generation !== null && row.p_generation !== undefined;
    let state: SubmissionState;
    if (row.finalized === true || row.last_state === 'finalized') state = 'finalized';
    else if (row.lapsed === true || (!hasPending && row.last_state === 'expired')) state = 'expired';
    else state = hasPending ? (row.p_state as SubmissionState) : (row.last_state as SubmissionState);
    return {
      state,
      generation: Number(hasPending ? row.p_generation : row.f_generation),
      submissionVersion: Number(hasPending ? row.p_submission_version : row.last_submission_version),
      manifestVersion: Number(hasPending ? row.p_manifest_version : row.last_manifest_version),
    };
  }
}
