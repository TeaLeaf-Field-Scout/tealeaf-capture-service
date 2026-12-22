# Capture B2.2: repositories, unit of work and the single lock order

Repository layer of the B2 module (`src/capture-api/persistence/`). Still **not** imported by `AppModule` or anything the
application imports (a unit test walks the import closure). No route, no Identity call, no storage, no outbox, no worker.
Handlers of later slices call the ports and never touch SQL.

## Parts

| Part | Where |
| --- | --- |
| Database port (`CAPTURE_DB`, no default; `fromPgPool` wraps a runtime-role pool) | `db.port.ts` |
| Settings (resource type, 7-day expiry, 5 s lock wait; all provisional) | `store.config.ts` |
| Lock order and the runtime guard | `transaction/lock-order.ts` |
| Transaction scope and the "no Identity or storage call inside a transaction" assertion | `transaction/transaction-boundary.ts` |
| `TransactionContext` (what a callback sees) and `TransactionRunner` (unit of work) | `transaction/` |
| Ports and pg implementations: fence, pending submissions, pending images, object key claims | `repositories/` |
| Operations: create, replace, restart (case A and B), sweep of one submission, invalidate evidence claim, finalize lock sequence | `submission-store.ts` |
| Stored-pair resolver (real implementation of the B2.1 port) | `pg-stored-pair-resolver.ts` |

The finalize repository is B2.8, upload attach B2.7, idempotency B2.3. B2.2 holds only the finalize port definition
(`ObservationFinalizeRepository`) and `SubmissionStore.lockForFinalize` (lock steps 1 to 4) so the lock order can be proven.

## Unit of work

`TransactionRunner.run(work)`: `BEGIN ISOLATION LEVEL READ COMMITTED`, `SET LOCAL lock_timeout = 5000`, commit or rollback.
SQLSTATE `55P03` (lock timeout) and `40P01` (deadlock) become `TransactionConflictError`, a `CaptureHttpError` with code
`request_in_progress`, so the B2 error filter already answers 409. A connection whose rollback failed is destroyed. The
callback gets a `TransactionContext` that holds no Identity or storage port. The scope is an `AsyncLocalStorage` flag:
`CaptureApiModule.forRoot` wraps the evaluator, and `guardPort(port, label)` wraps any later port (storage in B2.7),
so a call while a transaction is open throws `TransactionBoundaryViolation`. A nested transaction is refused.

## The single lock order, as a runtime guard

0 idempotency entry, 1 fence, 2 pending, 3 images (`client_image_id` order), 4 claims (`object_key` order), 5 new rows.
Every statement of a repository declares its step through the context (`lock`, `write`, `read`). Acquiring a step lower
than one already held throws `LockOrderViolation` (a programming error, not a request outcome); rows of one step must come
back in ascending key order. A write to a step already held is not a new acquisition. Step 0 is a reserved no-op until B2.3.

## Conditional statements and the clock

The decisive UPDATE carries the expected generation, version, state, pair and "not expired" in its WHERE; the row count
decides. A loss is classified afterwards, in the order of the precedence list (expired, generation, submission version,
pair), from rows that are still locked, so nothing changes. The database clock is sampled once, after the fence lock and
before any decision, as `clock_timestamp()::text`, and passed back as `$n::timestamptz` (never a JavaScript `Date`, no
precision lost). `now()` appears only in audit columns (`updated_at`).

## SQL shapes and the B1 helpers

The shapes were copied from `test/integration/support/restart-sql.ts` into `src`. The helpers stay untouched as independent
oracles and their B1 tests are unchanged. The restart bump and the sweep mark are single statements: the sweep sets
`expired_at` from the pending row's `expires_at` inside the UPDATE, so the two can never differ.

## Decisions and open points

- **Fence versions across a restart.** State design draft 4 says a restart resets both versions to 1 and updates the fence.
  The merged B1 trigger `fence_version_decreased` forbids lowering the fence's last versions even when the generation
  rises. The repository follows the merged schema: a restart leaves the fence versions alone and the new pending row
  starts at 1 (replace uses `GREATEST`). A receipt built from the fence after tombstone deletion (B2.4) would show the
  earlier generation's last versions. Needs a decision (a later migration, or a receipt rule).
- `resource_type` has no documented literal. `store.config.ts` uses `observation`, provisional (ID-14-style open item).
- A replace on a quarantined row follows the quarantine table for state and expiry; the 422 cases (the kept or re-declared
  quarantined photo) need `quarantine_records` and belong to B2.5.
- Replay, idempotency completion and the stored answer are B2.3; operations take a context so the completion can run in the
  same transaction.

## Tests

`test/integration/capture-b2-2-*.integration-spec.ts` (operations, lock order, concurrency; real PostgreSQL, runtime role,
synthetic data) with `test/integration/support/b2-support.ts`; unit specs beside the code for the lock guard, the runner and
the transaction boundary; the isolation spec also checks that the B2 sources open no migrator, admin or environment connection.
