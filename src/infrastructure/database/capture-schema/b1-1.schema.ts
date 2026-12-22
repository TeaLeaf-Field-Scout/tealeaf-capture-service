import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Capture B1.1 schema: generation fence, pending submissions, pending images, object key claims.
 *
 * NOT exported from ../schema/index.ts on purpose: the running application must not import it
 * (B2 does that). Only drizzle-kit reads it. The deferrable foreign keys, the triggers and the
 * privileges are custom SQL migrations (drizzle/0002_*, drizzle/0003_*).
 */

// ---- Format rules, each defined once --------------------------------------------------------

/** Lowercase canonical UUID v4 (client_id, client_image_id). */
export const CLIENT_UUID_V4_PATTERN =
  '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
/** 64 lowercase hexadecimal characters. */
export const SHA256_PATTERN = '^[0-9a-f]{64}$';

export const SUBMISSION_STATES = [
  'evidence_pending',
  'quarantined',
  'expired',
  'finalized',
] as const;
export const IMAGE_STATUSES = [
  'declared',
  'validated',
  'rejected',
  'deleted',
] as const;
export const CLAIM_KINDS = ['evidence', 'deletion'] as const;

/**
 * estate_id / division_id: type and format in ONE place (dependency ID-14, working assumption:
 * uuid). One later migration changes the column type of both tables; nothing else mentions it.
 * A uuid column already rejects every malformed value, so no extra format CHECK is needed.
 */
const scopeId = (name: string) => uuid(name).notNull();

export const inList = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v}'`).join(', '));
export const matches = (column: unknown, pattern: string) =>
  sql`${column} ~ ${sql.raw(`'${pattern}'`)}`;
export const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'date' });

// ---- capture_generation_fence ---------------------------------------------------------------

export const captureGenerationFence = pgTable(
  'capture_generation_fence',
  {
    userId: text('user_id').notNull(), // Identity subject; text until Identity confirms a uuid
    resourceType: text('resource_type').notNull(),
    clientId: text('client_id').notNull(),
    generation: integer('generation').notNull(),
    lastState: text('last_state').notNull(),
    estateId: scopeId('estate_id'),
    divisionId: scopeId('division_id'),
    lastSubmissionVersion: integer('last_submission_version').notNull(),
    lastManifestVersion: integer('last_manifest_version').notNull(),
    // Set once. Its foreign key to observations is added in B1.3.
    observationId: uuid('observation_id'),
    // The pending row's expires_at at the moment it expired (the expiry time itself, not when the sweep ran):
    // the receipt's expiresAt once expired. Required when expired, null otherwise, cleared by a restart.
    expiredAt: timestamptz('expired_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'capture_generation_fence_pk',
      columns: [t.userId, t.resourceType, t.clientId],
    }),
    unique('capture_generation_fence_key_generation_uq').on(
      t.userId,
      t.resourceType,
      t.clientId,
      t.generation,
    ),
    unique('capture_generation_fence_observation_id_uq').on(t.observationId),
    check(
      'capture_generation_fence_client_id_ck',
      matches(t.clientId, CLIENT_UUID_V4_PATTERN),
    ),
    check('capture_generation_fence_generation_ck', sql`${t.generation} >= 1`),
    check(
      'capture_generation_fence_last_state_ck',
      sql`${t.lastState} in (${inList(SUBMISSION_STATES)})`,
    ),
    check(
      'capture_generation_fence_submission_version_ck',
      sql`${t.lastSubmissionVersion} >= 1`,
    ),
    check(
      'capture_generation_fence_manifest_version_ck',
      sql`${t.lastManifestVersion} >= 1`,
    ),
    check(
      'capture_generation_fence_expired_at_required_ck',
      sql`(${t.lastState} = 'expired') = (${t.expiredAt} is not null)`,
    ),
    check(
      'capture_generation_fence_finalized_observation_ck',
      sql`(${t.lastState} = 'finalized') = (${t.observationId} is not null)`,
    ),
  ],
);

// ---- pending_submissions --------------------------------------------------------------------

export const pendingSubmissions = pgTable(
  'pending_submissions',
  {
    userId: text('user_id').notNull(),
    resourceType: text('resource_type').notNull(),
    clientId: text('client_id').notNull(),
    generation: integer('generation').notNull(),
    state: text('state').notNull(),
    submissionVersion: integer('submission_version').notNull(),
    manifestVersion: integer('manifest_version').notNull(),
    // Typed metadata columns (from the P0 DTO document). Ranges and enumerations the DTO document does
    // not define are deliberately not constrained here (see docs/CAPTURE_B1_SCHEMA.md).
    capturedAt: timestamptz('captured_at').notNull(),
    // timestamptz drops the device offset: it is kept here (minutes east of UTC).
    capturedAtUtcOffsetMinutes: smallint('captured_at_utc_offset_minutes').notNull(),
    latitude: doublePrecision('latitude').notNull(),
    longitude: doublePrecision('longitude').notNull(),
    locationAccuracyMeters: numeric('location_accuracy_meters').notNull(),
    locationSource: text('location_source').notNull(),
    catalogVersion: text('catalog_version').notNull(),
    suspectedDiseaseId: text('suspected_disease_id').notNull(),
    severity: text('severity').notNull(),
    symptomIds: text('symptom_ids').array().notNull(),
    details: jsonb('details'), // opaque, never filtered
    notes: text('notes'),
    expiresAt: timestamptz('expires_at').notNull(),
    lastActivityAt: timestamptz('last_activity_at').notNull(),
    quarantinedAt: timestamptz('quarantined_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'pending_submissions_pk',
      columns: [t.userId, t.resourceType, t.clientId],
    }),
    // Target of the composite foreign key from pending_images.
    unique('pending_submissions_key_generation_uq').on(
      t.userId,
      t.resourceType,
      t.clientId,
      t.generation,
    ),
    // Made DEFERRABLE INITIALLY DEFERRED in migration 0002: at commit the pending row must
    // carry the fence's current generation.
    foreignKey({
      name: 'pending_submissions_fence_fk',
      columns: [t.userId, t.resourceType, t.clientId, t.generation],
      foreignColumns: [
        captureGenerationFence.userId,
        captureGenerationFence.resourceType,
        captureGenerationFence.clientId,
        captureGenerationFence.generation,
      ],
    }),
    index('pending_submissions_expires_at_idx')
      .on(t.expiresAt)
      .where(sql`${t.state} in ('evidence_pending', 'quarantined')`),
    check(
      'pending_submissions_client_id_ck',
      matches(t.clientId, CLIENT_UUID_V4_PATTERN),
    ),
    check('pending_submissions_generation_ck', sql`${t.generation} >= 1`),
    check(
      'pending_submissions_state_ck',
      sql`${t.state} in (${inList(SUBMISSION_STATES)})`,
    ),
    check(
      'pending_submissions_submission_version_ck',
      sql`${t.submissionVersion} >= 1`,
    ),
    check(
      'pending_submissions_manifest_version_ck',
      sql`${t.manifestVersion} >= 1`,
    ),
    check(
      'pending_submissions_coordinates_finite_ck',
      sql`${t.latitude} not in ('NaN', 'Infinity', '-Infinity') and ${t.longitude} not in ('NaN', 'Infinity', '-Infinity')`,
    ),
    check(
      'pending_submissions_latitude_range_ck',
      sql`${t.latitude} between -90 and 90`,
    ),
    check(
      'pending_submissions_longitude_range_ck',
      sql`${t.longitude} between -180 and 180`,
    ),
    check(
      'pending_submissions_accuracy_ck',
      sql`${t.locationAccuracyMeters} >= 0 and ${t.locationAccuracyMeters} not in ('NaN', 'Infinity')`,
    ),
    check(
      'pending_submissions_location_source_ck',
      sql`${t.locationSource} = 'device'`,
    ),
    check(
      'pending_submissions_utc_offset_ck',
      sql`${t.capturedAtUtcOffsetMinutes} between -840 and 840`,
    ),
    check(
      'pending_submissions_symptom_ids_ck',
      sql`array_position(${t.symptomIds}, null) is null`,
    ),
    check(
      'pending_submissions_details_ck',
      sql`${t.details} is null or jsonb_typeof(${t.details}) = 'object'`,
    ),
    check(
      'pending_submissions_notes_ck',
      sql`${t.notes} is null or char_length(${t.notes}) <= 500`,
    ),
  ],
);

// ---- object_key_claims ----------------------------------------------------------------------

export const objectKeyClaims = pgTable(
  'object_key_claims',
  {
    objectKey: text('object_key').notNull(), // random per attempt, carries no ids
    userId: text('user_id').notNull(),
    resourceType: text('resource_type').notNull(),
    clientId: text('client_id').notNull(),
    clientImageId: text('client_image_id').notNull(),
    generation: integer('generation').notNull(),
    kind: text('kind').notNull(),
    finalized: boolean('finalized').notNull().default(false),
    reappeared: integer('reappeared').notNull().default(0),
    confirmedAbsent: boolean('confirmed_absent').notNull().default(false),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'object_key_claims_pk', columns: [t.objectKey] }),
    // Target of the composite foreign key from pending_images (claim ownership).
    unique('object_key_claims_owner_uq').on(
      t.objectKey,
      t.userId,
      t.resourceType,
      t.clientId,
      t.clientImageId,
      t.generation,
    ),
    index('object_key_claims_deletion_idx')
      .on(t.kind, t.finalized)
      .where(sql`${t.kind} = 'deletion'`),
    check(
      'object_key_claims_client_id_ck',
      matches(t.clientId, CLIENT_UUID_V4_PATTERN),
    ),
    check(
      'object_key_claims_client_image_id_ck',
      matches(t.clientImageId, CLIENT_UUID_V4_PATTERN),
    ),
    check('object_key_claims_generation_ck', sql`${t.generation} >= 1`),
    check(
      'object_key_claims_kind_ck',
      sql`${t.kind} in (${inList(CLAIM_KINDS)})`,
    ),
    check(
      'object_key_claims_finalized_evidence_ck',
      sql`not ${t.finalized} or ${t.kind} = 'evidence'`,
    ),
    check('object_key_claims_reappeared_ck', sql`${t.reappeared} >= 0`),
  ],
);

// ---- pending_images -------------------------------------------------------------------------

export const pendingImages = pgTable(
  'pending_images',
  {
    userId: text('user_id').notNull(),
    resourceType: text('resource_type').notNull(),
    clientId: text('client_id').notNull(),
    clientImageId: text('client_image_id').notNull(),
    generation: integer('generation').notNull(),
    manifestVersion: integer('manifest_version').notNull(),
    status: text('status').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    objectKey: text('object_key'), // null until stored
    validatedAt: timestamptz('validated_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'pending_images_pk',
      columns: [t.userId, t.resourceType, t.clientId, t.clientImageId],
    }),
    unique('pending_images_object_key_uq').on(t.objectKey),
    // Made DEFERRABLE INITIALLY DEFERRED in migration 0002.
    foreignKey({
      name: 'pending_images_pending_fk',
      columns: [t.userId, t.resourceType, t.clientId, t.generation],
      foreignColumns: [
        pendingSubmissions.userId,
        pendingSubmissions.resourceType,
        pendingSubmissions.clientId,
        pendingSubmissions.generation,
      ],
    }).onDelete('cascade'),
    // Claim ownership. MATCH SIMPLE: not checked while object_key is null.
    foreignKey({
      name: 'pending_images_claim_fk',
      columns: [
        t.objectKey,
        t.userId,
        t.resourceType,
        t.clientId,
        t.clientImageId,
        t.generation,
      ],
      foreignColumns: [
        objectKeyClaims.objectKey,
        objectKeyClaims.userId,
        objectKeyClaims.resourceType,
        objectKeyClaims.clientId,
        objectKeyClaims.clientImageId,
        objectKeyClaims.generation,
      ],
    }),
    check(
      'pending_images_client_id_ck',
      matches(t.clientId, CLIENT_UUID_V4_PATTERN),
    ),
    check(
      'pending_images_client_image_id_ck',
      matches(t.clientImageId, CLIENT_UUID_V4_PATTERN),
    ),
    check('pending_images_generation_ck', sql`${t.generation} >= 1`),
    check('pending_images_manifest_version_ck', sql`${t.manifestVersion} >= 1`),
    check(
      'pending_images_status_ck',
      sql`${t.status} in (${inList(IMAGE_STATUSES)})`,
    ),
    check('pending_images_size_bytes_ck', sql`${t.sizeBytes} > 0`),
    check('pending_images_sha256_ck', matches(t.sha256, SHA256_PATTERN)),
  ],
);
