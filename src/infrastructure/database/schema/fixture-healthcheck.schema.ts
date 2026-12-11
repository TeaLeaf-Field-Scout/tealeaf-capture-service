import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * FIXTURE ONLY. This table exists to prove the local infrastructure end to end
 * (migrations, role privileges, runtime access). It is NOT part of the Capture
 * business schema. Remove or replace it when the real schema is approved by the team.
 */
export const fixtureHealthcheck = pgTable('fixture_healthcheck', {
  id: uuid('id').primaryKey().defaultRandom(),
  note: text('note').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
