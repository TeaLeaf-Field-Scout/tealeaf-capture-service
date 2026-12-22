import type { QueryRow } from '../db.port';
import { LOCK_STEP } from '../transaction/lock-order';
import type { DbInstant, TransactionContext } from '../transaction/transaction-context';
import type {
  PendingState,
  PendingSubmissionRepository,
  ScopePair,
  SubmissionKey,
  SubmissionMetadata,
  SubmissionState,
} from './ports';

const KEY = 'user_id = $1 AND resource_type = $2 AND client_id = $3';
const keyParams = (k: SubmissionKey): unknown[] => [k.userId, k.resourceType, k.clientId];

const mapPending = (row: QueryRow): PendingState => ({
  generation: row.generation as number,
  state: row.state as SubmissionState,
  submissionVersion: row.submission_version as number,
  manifestVersion: row.manifest_version as number,
  expiresAt: row.expires_at as Date,
});

const metadataValues = (m: SubmissionMetadata): unknown[] => [
  m.capturedAt,
  m.capturedAtUtcOffsetMinutes,
  m.latitude,
  m.longitude,
  m.locationAccuracyMeters,
  m.locationSource,
  m.catalogVersion,
  m.suspectedDiseaseId,
  m.severity,
  m.symptomIds,
  m.details === null ? null : JSON.stringify(m.details),
  m.notes,
];

const EXPIRY = (instant: string, ms: string) => `${instant}::timestamptz + make_interval(secs => ${ms}::double precision / 1000)`;

export class PgPendingSubmissionRepository implements PendingSubmissionRepository {
  async lock(ctx: TransactionContext, key: SubmissionKey): Promise<PendingState | null> {
    const rows = await ctx.lock(
      LOCK_STEP.pending,
      `SELECT generation, state, submission_version, manifest_version, expires_at
         FROM pending_submissions WHERE ${KEY} FOR UPDATE`,
      keyParams(key),
    );
    return rows.length === 1 ? mapPending(rows[0]) : null;
  }

  async isExpired(ctx: TransactionContext, key: SubmissionKey, instant: DbInstant): Promise<boolean> {
    const rows = await ctx.read(
      `SELECT (state = 'expired' OR expires_at <= $4::timestamptz) AS expired
         FROM pending_submissions WHERE ${KEY}`,
      [...keyParams(key), instant],
    );
    return rows.length === 1 && rows[0].expired === true;
  }

  async insert(
    ctx: TransactionContext,
    key: SubmissionKey,
    generation: number,
    metadata: SubmissionMetadata,
    instant: DbInstant,
    expiryMs: number,
  ): Promise<Date> {
    const rows = await ctx.writeReturning(
      LOCK_STEP.newRows,
      `INSERT INTO pending_submissions
         (user_id, resource_type, client_id, generation, state, submission_version, manifest_version,
          captured_at, captured_at_utc_offset_minutes, latitude, longitude, location_accuracy_meters,
          location_source, catalog_version, suspected_disease_id, severity, symptom_ids, details, notes,
          expires_at, last_activity_at)
       VALUES ($1, $2, $3, $4, 'evidence_pending', 1, 1,
               $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16,
               ${EXPIRY('$17', '$18')}, $17::timestamptz)
       RETURNING expires_at`,
      [...keyParams(key), generation, ...metadataValues(metadata), instant, expiryMs],
    );
    return rows[0].expires_at as Date;
  }

  async conditionalReplace(
    ctx: TransactionContext,
    key: SubmissionKey,
    expected: { generation: number; submissionVersion: number; manifestVersion: number; state: SubmissionState },
    pair: ScopePair,
    next: { metadata: SubmissionMetadata; manifestVersion: number; state: SubmissionState; extendExpiry: boolean },
    instant: DbInstant,
    expiryMs: number,
  ): Promise<Date | null> {
    const rows = await ctx.writeReturning(
      LOCK_STEP.pending,
      `UPDATE pending_submissions p SET
          captured_at = $5, captured_at_utc_offset_minutes = $6, latitude = $7, longitude = $8,
          location_accuracy_meters = $9, location_source = $10, catalog_version = $11,
          suspected_disease_id = $12, severity = $13, symptom_ids = $14, details = $15::jsonb, notes = $16,
          submission_version = p.submission_version + 1, manifest_version = $17, state = $18,
          expires_at = CASE WHEN $19::boolean THEN ${EXPIRY('$20', '$21')} ELSE p.expires_at END,
          last_activity_at = CASE WHEN $19::boolean THEN $20::timestamptz ELSE p.last_activity_at END,
          updated_at = now()
        WHERE p.user_id = $1 AND p.resource_type = $2 AND p.client_id = $3
          AND p.generation = $4 AND p.submission_version = $22 AND p.manifest_version = $23 AND p.state = $24
          AND p.expires_at > $20::timestamptz
          AND EXISTS (SELECT 1 FROM capture_generation_fence f
                       WHERE f.user_id = p.user_id AND f.resource_type = p.resource_type AND f.client_id = p.client_id
                         AND f.generation = p.generation AND f.observation_id IS NULL
                         AND f.estate_id = $25::uuid AND f.division_id = $26::uuid)
        RETURNING p.expires_at`,
      [
        ...keyParams(key),
        expected.generation,
        ...metadataValues(next.metadata),
        next.manifestVersion,
        next.state,
        next.extendExpiry,
        instant,
        expiryMs,
        expected.submissionVersion,
        expected.manifestVersion,
        expected.state,
        pair.estateId,
        pair.divisionId,
      ],
    );
    return rows.length === 1 ? (rows[0].expires_at as Date) : null;
  }

  deleteGeneration(ctx: TransactionContext, key: SubmissionKey, generation: number): Promise<number> {
    return ctx.write(
      LOCK_STEP.pending,
      `DELETE FROM pending_submissions WHERE ${KEY} AND generation = $4`,
      [...keyParams(key), generation],
    );
  }
}
