import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
  type PgTableExtraConfigValue,
} from 'drizzle-orm/pg-core';
// The fence and claim tables are used only inside table callbacks (lazily): the cycle is safe.
import { captureGenerationFence, objectKeyClaims } from './b1-1.schema';
import {
  CLIENT_UUID_V4_PATTERN,
  PROVISIONAL_JSONB_MAX_BYTES,
  SHA256_PATTERN,
  matches,
  timestamptz,
  typedMetadataChecks,
  typedMetadataColumns,
} from './shared';

/**
 * Capture B1.3: observations, observation_revisions, observation_images. Not imported by the running
 * application. Only drizzle-kit reads this file. Triggers and the deferrable foreign key are custom SQL
 * (drizzle/0011_*). No revision-creating code exists in B1: revisions are P1.
 *
 * Business ids come from sequences (bigserial): never MAX+1, gaps are fine, the display format is not
 * decided here. The internal uuid is the primary key and what other tables reference.
 */

export const OBSERVATION_STATES = ['evidence_complete'] as const;

// ---- observations ---------------------------------------------------------------------------

export const observations = pgTable(
  'observations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    businessId: bigserial('business_id', { mode: 'number' }).notNull(),
    userId: text('user_id').notNull(),
    resourceType: text('resource_type').notNull(),
    clientId: text('client_id').notNull(),
    estateId: uuid('estate_id').notNull(), // same type as the fence
    divisionId: uuid('division_id').notNull(),
    state: text('state').notNull(),
    // Deferrable foreign key (migration 0011): the observation and its first revision are inserted together.
    currentRevisionId: uuid('current_revision_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    ...typedMetadataColumns(),
    submittedAt: timestamptz('submitted_at').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('observations_business_id_uq').on(t.businessId),
    unique('observations_submission_uq').on(t.userId, t.resourceType, t.clientId),
    // Target of the composite foreign keys from the fence and from observation_images.
    unique('observations_owner_id_uq').on(t.userId, t.resourceType, t.clientId, t.id),
    // The observation carries the fence's estate and division pair.
    foreignKey({
      name: 'observations_fence_scope_fk',
      columns: [t.userId, t.resourceType, t.clientId, t.estateId, t.divisionId],
      foreignColumns: [
        captureGenerationFence.userId,
        captureGenerationFence.resourceType,
        captureGenerationFence.clientId,
        captureGenerationFence.estateId,
        captureGenerationFence.divisionId,
      ],
    }),
    // DEFERRABLE INITIALLY DEFERRED in migration 0011.
    foreignKey({
      name: 'observations_current_revision_fk',
      columns: [t.currentRevisionId],
      foreignColumns: [observationRevisions.id],
    }),
    index('observations_user_submitted_idx').on(t.userId, t.submittedAt.desc().nullsFirst(), t.id),
    index('observations_scope_idx').on(t.estateId, t.divisionId),
    check('observations_client_id_ck', matches(t.clientId, CLIENT_UUID_V4_PATTERN)),
    check('observations_state_ck', sql`${t.state} = 'evidence_complete'`),
    check('observations_revision_number_ck', sql`${t.revisionNumber} >= 1`),
    ...typedMetadataChecks('observations', t),
  ],
);

// ---- observation_revisions ------------------------------------------------------------------

export const observationRevisions = pgTable(
  'observation_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    businessId: bigserial('business_id', { mode: 'number' }).notNull(),
    observationId: uuid('observation_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    appliedAt: timestamptz('applied_at').notNull(),
    snapshot: jsonb('snapshot').notNull(), // immutable
  },
  (t): PgTableExtraConfigValue[] => [
    unique('observation_revisions_business_id_uq').on(t.businessId),
    unique('observation_revisions_number_uq').on(t.observationId, t.revisionNumber),
    foreignKey({
      name: 'observation_revisions_observation_fk',
      columns: [t.observationId],
      foreignColumns: [observations.id],
    }),
    check('observation_revisions_number_ck', sql`${t.revisionNumber} >= 1`),
    check(
      'observation_revisions_snapshot_ck',
      sql`jsonb_typeof(${t.snapshot}) = 'object' and pg_column_size(${t.snapshot}) <= ${sql.raw(String(PROVISIONAL_JSONB_MAX_BYTES))}`,
    ),
  ],
);

// ---- observation_images ---------------------------------------------------------------------

export const observationImages = pgTable(
  'observation_images',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    businessId: bigserial('business_id', { mode: 'number' }).notNull(),
    observationId: uuid('observation_id').notNull(),
    userId: text('user_id').notNull(),
    resourceType: text('resource_type').notNull(),
    clientId: text('client_id').notNull(),
    clientImageId: text('client_image_id').notNull(),
    generation: integer('generation').notNull(),
    objectKey: text('object_key').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('observation_images_business_id_uq').on(t.businessId),
    unique('observation_images_image_uq').on(t.observationId, t.clientImageId),
    unique('observation_images_object_key_uq').on(t.objectKey),
    // The image carries the owner of its observation.
    foreignKey({
      name: 'observation_images_observation_fk',
      columns: [t.userId, t.resourceType, t.clientId, t.observationId],
      foreignColumns: [
        observations.userId,
        observations.resourceType,
        observations.clientId,
        observations.id,
      ],
    }),
    // Claim ownership, as for pending images. The claim must also be a finalized evidence claim (trigger).
    foreignKey({
      name: 'observation_images_claim_fk',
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
    check('observation_images_client_id_ck', matches(t.clientId, CLIENT_UUID_V4_PATTERN)),
    check('observation_images_client_image_id_ck', matches(t.clientImageId, CLIENT_UUID_V4_PATTERN)),
    check('observation_images_generation_ck', sql`${t.generation} >= 1`),
    check('observation_images_size_bytes_ck', sql`${t.sizeBytes} > 0`),
    check('observation_images_sha256_ck', matches(t.sha256, SHA256_PATTERN)),
  ],
);

