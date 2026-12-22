import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import {
  CLIENT_UUID_V4_PATTERN,
  SHA256_PATTERN,
  inList,
  matches,
} from './b1-1.schema';

/**
 * Capture B1.2: idempotency_entries (lock 0 of the lock order). Not imported by the running application.
 * No foreign key to the fence: user_id and client_id are plain values, so an entry blocks nothing.
 * The 14-day retention is chosen by the application; the database only requires retain_until > created_at.
 */

/** Operations that carry an idempotency key (create, replace, restart, finalize, upload). */
export const IDEMPOTENCY_OPERATIONS = [
  'create',
  'replace',
  'restart',
  'finalize',
  'upload',
] as const;
export const IDEMPOTENCY_STATES = ['reserved', 'completed'] as const;

/** PROVISIONAL technical guard for stored_body (no size is defined in any specification). */
export const STORED_BODY_MAX_BYTES = 65536;

export const idempotencyEntries = pgTable(
  'idempotency_entries',
  {
    userId: text('user_id').notNull(),
    operation: text('operation').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    state: text('state').notNull(),
    ownerEpoch: integer('owner_epoch').notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }).notNull(),
    clientId: text('client_id').notNull(),
    storedStatus: integer('stored_status'),
    storedBody: jsonb('stored_body'), // the stored answer: an opaque object
    resultingGeneration: integer('resulting_generation'),
    resultingSubmissionVersion: integer('resulting_submission_version'),
    resultingManifestVersion: integer('resulting_manifest_version'),
    retainUntil: timestamp('retain_until', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'idempotency_entries_pk',
      columns: [t.userId, t.operation, t.idempotencyKey],
    }),
    index('idempotency_entries_retain_until_idx').on(t.retainUntil),
    index('idempotency_entries_lease_until_idx')
      .on(t.leaseUntil)
      .where(sql`${t.state} = 'reserved'`),
    check(
      'idempotency_entries_operation_ck',
      sql`${t.operation} in (${inList(IDEMPOTENCY_OPERATIONS)})`,
    ),
    check(
      'idempotency_entries_key_ck',
      matches(t.idempotencyKey, CLIENT_UUID_V4_PATTERN),
    ),
    check(
      'idempotency_entries_fingerprint_ck',
      matches(t.fingerprint, SHA256_PATTERN),
    ),
    check(
      'idempotency_entries_state_ck',
      sql`${t.state} in (${inList(IDEMPOTENCY_STATES)})`,
    ),
    check('idempotency_entries_owner_epoch_ck', sql`${t.ownerEpoch} >= 1`),
    check(
      'idempotency_entries_client_id_ck',
      matches(t.clientId, CLIENT_UUID_V4_PATTERN),
    ),
    check(
      'idempotency_entries_stored_body_ck',
      sql`${t.storedBody} is null or (jsonb_typeof(${t.storedBody}) = 'object' and pg_column_size(${t.storedBody}) <= ${sql.raw(String(STORED_BODY_MAX_BYTES))})`,
    ),
    check(
      'idempotency_entries_resulting_ck',
      sql`(${t.resultingGeneration} is null or ${t.resultingGeneration} >= 1)
        and (${t.resultingSubmissionVersion} is null or ${t.resultingSubmissionVersion} >= 1)
        and (${t.resultingManifestVersion} is null or ${t.resultingManifestVersion} >= 1)`,
    ),
    check(
      'idempotency_entries_retain_until_ck',
      sql`${t.retainUntil} > ${t.createdAt}`,
    ),
    check(
      'idempotency_entries_reserved_empty_ck',
      sql`${t.state} <> 'reserved' or (${t.storedStatus} is null and ${t.storedBody} is null and ${t.resultingGeneration} is null and ${t.resultingSubmissionVersion} is null and ${t.resultingManifestVersion} is null)`,
    ),
    check(
      'idempotency_entries_completed_stored_ck',
      sql`${t.state} <> 'completed' or (${t.storedStatus} is not null and ${t.storedBody} is not null)`,
    ),
  ],
);
