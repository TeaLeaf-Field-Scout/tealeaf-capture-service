import { sql } from 'drizzle-orm';
import {
  type PgTableExtraConfigValue,
  check,
  integer,
  pgTable,
  primaryKey,
  text,
} from 'drizzle-orm/pg-core';
import {
  CLIENT_UUID_V4_PATTERN,
  SHA256_PATTERN,
  matches,
  timestamptz,
} from './shared';

/**
 * Capture B1.4: Capture photo quarantine (not Review's quarantine). Not imported by the running application.
 *
 * No foreign key to the fence: the key has no resource_type, so B2 decides how a record relates to a submission.
 * The 30-day (files) and 90-day (record) periods are chosen by the application and are NOT enforced here: the
 * database only requires files_delete_after > quarantined_at and record_delete_after >= files_delete_after.
 * Append-only; DELETE only once record_delete_after has passed (custom SQL, migration 0014).
 */
export const quarantineRecords = pgTable(
  'quarantine_records',
  {
    userId: text('user_id').notNull(),
    clientId: text('client_id').notNull(),
    sha256: text('sha256').notNull(),
    generation: integer('generation').notNull(),
    quarantinedAt: timestamptz('quarantined_at').notNull(),
    filesDeleteAfter: timestamptz('files_delete_after').notNull(),
    recordDeleteAfter: timestamptz('record_delete_after').notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    primaryKey({ name: 'quarantine_records_pk', columns: [t.userId, t.clientId, t.sha256] }),
    check('quarantine_records_client_id_ck', matches(t.clientId, CLIENT_UUID_V4_PATTERN)),
    check('quarantine_records_sha256_ck', matches(t.sha256, SHA256_PATTERN)),
    check('quarantine_records_generation_ck', sql`${t.generation} >= 1`),
    check('quarantine_records_files_after_ck', sql`${t.filesDeleteAfter} > ${t.quarantinedAt}`),
    check('quarantine_records_record_after_ck', sql`${t.recordDeleteAfter} >= ${t.filesDeleteAfter}`),
  ],
);
