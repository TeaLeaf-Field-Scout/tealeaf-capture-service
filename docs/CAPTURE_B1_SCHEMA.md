# Capture database schema, slice B1.1

Status: B1.1 of four slices (fence, pending submissions, pending images, object key claims). Nothing in the running
application imports this schema yet (B2 does). `STORAGE_ENABLED` stays false and the Capture permissions stay disabled.

## Where things are

| What | Where |
| --- | --- |
| Table definitions (Drizzle) | `src/infrastructure/database/capture-schema/b1-1.schema.ts` (not exported from `schema/index.ts` on purpose) |
| Generated tables | `drizzle/0001_b1_1_tables.sql` |
| Deferrable foreign keys, trigger functions, triggers (custom SQL) | `drizzle/0002_b1_1_triggers.sql` |
| Privileges (custom SQL) | `drizzle/0003_b1_1_privileges.sql` |
| Roles, databases | `docker/provision/provision.sql` (existing script, extended) |
| Tests | `test/integration/capture-b1-1-*.integration-spec.ts`, `capture-migrations.integration-spec.ts` |

Migrations are forward-only and additive. Change the schema with `npm run db:generate` (add `--custom` for SQL Drizzle
cannot express). Never edit an applied migration and never use schema push.

## Tables

- **capture_generation_fence** (user_id, resource_type, client_id): the permanent anchor. `expired_at` (nullable) is set by
  the expiry sweep in the same UPDATE that sets `last_state = 'expired'`, only once, is null in every other state (table
  CHECK), and is cleared by a restart (generation + 1), the only change allowed after it is set. Never deleted, never truncated.
  `generation` only moves n to n+1, back to `evidence_pending`, with no observation. `estate_id`/`division_id` never change,
  the two versions never decrease, `observation_id` is set once together with `last_state = 'finalized'`; after that the row
  never changes.
- **pending_submissions**: one working row per key. A deferrable foreign key (initially deferred) to the fence including
  `generation`: at COMMIT the row must carry the fence's current generation. The generation of a pending row never changes;
  a restart deletes the row and inserts a new one.
- **pending_images**: deferrable foreign key to the pending row including `generation` (ON DELETE CASCADE); foreign key to
  the claim including all owner columns (not checked while `object_key` is null); `object_key` is unique. A constraint
  trigger refuses an image `manifest_version` above its pending row's.
- **object_key_claims**: ownership of an object key lives only here.

Typed location and time columns on `pending_submissions`: `latitude` (-90 to 90), `longitude` (-180 to 180),
`location_accuracy_meters` (numeric, not null, at least 0, finite), `location_source` (text, not null, `device` in P0),
`captured_at` (timestamptz) and `captured_at_utc_offset_minutes` (smallint, not null, -840 to 840: the device offset that
timestamptz drops). A replace rewrites all of them, so the application role may UPDATE them.

`estate_id` and `division_id` are `uuid` (working assumption ID-14). The type is set in one place (`scopeId` in the schema
file); one later migration changes it. `user_id` is `text` until Identity confirms its type.

## Trigger rules (every other transition is refused)

Refusals raise a message starting with `capture_rule:` followed by the rule name.

| Table | Rule |
| --- | --- |
| fence | no DELETE in any state, no TRUNCATE; initial row is generation 1, `evidence_pending`, no observation; generation lowered or skipped refused; scope and key immutable; versions never decrease; set-once `observation_id`; state: `evidence_pending` to `quarantined`/`expired`/`finalized`, `quarantined` to `evidence_pending`/`expired`; `expired_at` (below) |
| pending_submissions | inserted as `evidence_pending`; same state transitions (the expiry sweep may expire a quarantined row); `quarantined` to `evidence_pending` only when `manifest_version` rises (a replace with a different photo); key and generation immutable |
| pending_images | inserted as `declared`; `declared` to `validated` needs an unfinalized evidence claim owned by this image and generation; `declared`/`validated` to `rejected`/`deleted` only while the pending row is not finalized, and the claim must be a deletion claim at COMMIT; declaration (content type, size, hash) immutable |
| object_key_claims | owner columns immutable; `evidence` to `deletion` only while not finalized; deletion never changes; `finalized` false to true only for evidence; finalized claims never change and cannot be deleted; never inserted as finalized |

## Roles and privileges

| Role | B1.1 privileges |
| --- | --- |
| `capture_admin` | provisioning only |
| `capture_migrator` | owns the schema, tables, triggers and functions; migrations only |
| `capture_runtime` (application role) | fence: SELECT, INSERT, UPDATE on named columns. pending_submissions and pending_images: SELECT, INSERT, DELETE, UPDATE on named columns (not generation; not the image declaration). claims: SELECT, INSERT, UPDATE on named columns, **no DELETE**. No TRUNCATE, no DDL, cannot disable triggers or change `session_replication_role`. |
| `capture_readonly` | SELECT on the four tables. NOLOGIN group role (a login is a later decision). |
| cleanup worker | B5, not created |

`provision.sql` no longer grants table privileges by default: each migration grants exactly what the application needs.
Run `npm run infra:provision` before the migrations (the privilege migration fails loudly when a role is missing).
CONNECT is revoked from PUBLIC on every database of the server, so the application role reaches only its own databases.

## Tests

`npm run test:integration` (sets `RUN_INTEGRATION_TESTS=true`; needs `TEST_DATABASE_URL` and `TEST_MIGRATOR_DATABASE_URL`).
The behaviour suites run on `capture_test_db`; fence rows and claims can never be deleted, so each test uses fresh random
ids and leaves its fence rows and claims behind (pending rows and images are cleaned up). The migration suite resets the
schema of the scratch database `capture_migration_test_db` on every test (empty-database apply, second apply, upgrade path).

## Notes for B1.3 (observations; the table is not created here)

Observations will carry the same typed columns as `pending_submissions`, with the same types and CHECKs: `captured_at`,
`captured_at_utc_offset_minutes`, `latitude`, `longitude`, `location_accuracy_meters`, `location_source`,
`catalog_version`, `suspected_disease_id`, `severity`, `symptom_ids`, `details`, `notes`. Define the constraints once and
reuse them so the two tables cannot drift. The fence's `observation_id` foreign key is added in B1.3.

## Open items (not decided here)

- Ranges and enumerations the P0 DTO document does not define are not constrained: `severity` values, `catalog_version`
  and id formats, the `symptom_ids` element format and count, the `details` size limit, the `content_type` allow-list and
  `resource_type` values.
- The fence has no expiry-time column other than `expired_at`; the time the pending row was due to expire is not kept
  after the tombstone is deleted (the receipt needs `expiresAt`; `expired_at` is when the sweep ran).
- `expired_at` is not required when `last_state` becomes `expired`: the rules only say when it may be set.
- Adding NOT NULL columns to `pending_submissions` fails if the table holds rows; B1.1 is unmerged, so none exist.
- Waits for B1.3: the foreign key from `observation_id` to observations, finalized-claim checks against observation images,
  observation and revision immutability. Waits for B1.2/B2: lock-order tests across idempotency entries, race tests for
  create/restart/sweep.
