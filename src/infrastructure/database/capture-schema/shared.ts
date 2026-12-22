import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  doublePrecision,
  jsonb,
  numeric,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/** Definitions shared by the Capture B1 schema files (no table lives here, so there is no import cycle). */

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
export const scopeId = (name: string) => uuid(name).notNull();

export const inList = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v}'`).join(', '));
export const matches = (column: unknown, pattern: string) =>
  sql`${column} ~ ${sql.raw(`'${pattern}'`)}`;
export const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'date' });

// ---- typed metadata, shared by pending_submissions and observations (one definition) ------------

/** PROVISIONAL technical guard for jsonb columns (no size is defined in any specification). */
export const PROVISIONAL_JSONB_MAX_BYTES = 65536;

/** The typed metadata columns from the P0 DTO document. Ranges the DTO does not define are not constrained. */
export const typedMetadataColumns = () => ({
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
});

type MetadataTable = Record<
  | 'latitude'
  | 'longitude'
  | 'locationAccuracyMeters'
  | 'locationSource'
  | 'capturedAtUtcOffsetMinutes'
  | 'symptomIds'
  | 'details'
  | 'notes',
  AnyPgColumn
>;

/** The CHECKs of the typed metadata columns; constraint names are `<table>_<suffix>`. */
export const typedMetadataChecks = (table: string, t: MetadataTable) => [
  check(
    `${table}_coordinates_finite_ck`,
    sql`${t.latitude} not in ('NaN', 'Infinity', '-Infinity') and ${t.longitude} not in ('NaN', 'Infinity', '-Infinity')`,
  ),
  check(`${table}_latitude_range_ck`, sql`${t.latitude} between -90 and 90`),
  check(`${table}_longitude_range_ck`, sql`${t.longitude} between -180 and 180`),
  check(
    `${table}_accuracy_ck`,
    sql`${t.locationAccuracyMeters} >= 0 and ${t.locationAccuracyMeters} not in ('NaN', 'Infinity')`,
  ),
  check(`${table}_location_source_ck`, sql`${t.locationSource} = 'device'`),
  check(
    `${table}_utc_offset_ck`,
    sql`${t.capturedAtUtcOffsetMinutes} between -840 and 840`,
  ),
  check(
    `${table}_symptom_ids_ck`,
    sql`array_position(${t.symptomIds}, null) is null`,
  ),
  check(
    `${table}_details_ck`,
    sql`${t.details} is null or jsonb_typeof(${t.details}) = 'object'`,
  ),
  check(
    `${table}_details_size_ck`,
    sql`${t.details} is null or pg_column_size(${t.details}) <= ${sql.raw(String(PROVISIONAL_JSONB_MAX_BYTES))}`,
  ),
  check(
    `${table}_notes_ck`,
    sql`${t.notes} is null or char_length(${t.notes}) <= 500`,
  ),
];

