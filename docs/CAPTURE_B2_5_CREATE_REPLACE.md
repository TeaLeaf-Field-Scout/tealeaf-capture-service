# Capture B2.5: route 1, PUT /api/v1/pending-submissions/{clientId} (create and replace)

Still **not** imported by `AppModule` or anything the application imports (the isolation spec walks the import closure).
No migration, no Identity call, no storage, no outbox, no worker, no activation. `STORAGE_ENABLED` and the four permissions
are untouched. The route exists only when `CaptureApiModule.forRoot` is given a database (`persistence`).

## Where things are

| Part | Where |
| --- | --- |
| Controller (route 1) | `src/capture-api/pending-submissions/pending-submissions.controller.ts` |
| Body shape and validation | `pending-submission.request.ts` |
| Receipt and the replay currency rule | `pending-submission.receipt.ts` |
| Orchestration (step 6, step 7, the transaction, errors) | `pending-submissions.service.ts` |
| Authorization age check and retry | `src/capture-api/pipeline/authorization-freshness.ts` |
| Same A8 session for a second evaluation, monotonic stamp | `src/capture-api/pipeline/authorize-request.ts` (extended) |
| Body-parser errors (413, bad JSON) shaped for the Capture routes | `src/capture-api/pipeline/capture-body-error.filter.ts` |
| Replay state read, quarantine hash read | `persistence/pg-submission-state-reader.ts`, `persistence/repositories/pg-quarantine.repository.ts` |
| Hooks in the B2.2 store (extension only) | `persistence/submission-store.ts`: `validate` on create, `refuse` on replace, photo statuses in the replaced result |
| `beforeCommit` in the B2.3 unit of work (extension only) | `persistence/idempotency/idempotent-unit-of-work.ts` |

## Create or replace

Told apart by the body, as DTOs draft 6 says: neither `generation` nor `expectedSubmissionVersion` is an initial create
(operation `create`, 201); both is a replace (operation `replace`, 200); only one is 400 `request_malformed`. A write without
`generation` on an existing record never overwrites it (409). The pair never changes (422 `capture_context_immutable` on
replace; 409 `submission_generation_stale` on a second create, with only `clientId` for the loser of a create race, ruling 1).

Order: guard (steps 1 to 5; the stored pair when a fence exists, otherwise the requested pair, ID-03 for an unknown
clientId) -> body shape (rule 3) -> idempotency reserve or replay (rule 4) -> one transaction: lock 0, fence, pending, images,
claims, new rows (rules 5 to 12) -> the stored answer in the same transaction -> the age check -> COMMIT.

## Validation (types and presence only, nothing invented)

400 `request_malformed`: body not an object, an unknown field (also inside `location` and an image), a bad id format
(`clientImageId` not a UUID v4, scope id not a UUID), only one of the two replace fields.
422 `validation_failed`: a missing required field, a wrong type, or a broken rule: `notes` over 500 characters (DTO),
`location.source` other than `device` (DTO), duplicate `clientImageId` (ruling 3), `sha256` not 64 lowercase hex, `sizeBytes`
not a positive integer, `contentType` empty, `capturedAt` not ISO 8601 with an offset or not a real date, and the ranges the
merged B1 schema already enforces (latitude, longitude, accuracy, UTC offset, `details` an object of at most 64 KiB, no NUL
character). 422 `photo_count_out_of_range` against the configured limits (1 and 1 in P0, `photoLimits` in
`store.config.ts`), decided at rule 12 so an existing record answers 409/410 first. 415 for a body that is not
`application/json`. 413 comes from the merged 256 kb body limit.

## Authorization freshness (and the residual window)

The guard evaluates first. Inside the transaction, with every lock held and just before COMMIT, the age of that answer is
measured on the **monotonic** clock (limit 3 s, provisional configuration; a decision is also never used after its
`validUntil`). If it is too old the transaction rolls back (locks released), the route evaluates again **outside** any
transaction on the **same A8 session** (so the 5 s budget and the 3 calls are shared with the first evaluation), and tries once
more. A second overrun answers 503 `auth.unavailable` (`Retry-After: 5`). A refusal of the new evaluation is returned as that
403 or 401. No Identity call is possible while a transaction is open (the B2.2 guard on the evaluator stays).

**Residual window, not removed:** a revocation that arrives after the last evaluation and before the COMMIT lands is not seen.
It is bounded by the age limit plus the round trips of the completion statement and the COMMIT. This is never instantaneous
revocation. A stale answer is not re-checked for a refusal that changes nothing (a 409 or 410 commits no change).

## Replay

A replay candidate (same key, same fingerprint, completed) comes back only after authorization (step 5 ran first, with the
stored pair). It is returned with its stored status and body only while the generation, submission version and manifest
version it was produced for are current (one plain statement over the fence and pending rows, expiry by the database clock):
finalized 409 `submission_already_finalized`; expired 410 `submission_expired` (a create key of an earlier generation 409
`submission_generation_stale` with `state` expired and `restartAllowed`); other generation 409; other manifest version 409
`manifest_changed`; other submission version 409 `submission_version_conflict`. The stored body is never sent in those cases.

## Acceptance ids

| Id | Meaning (Rev 7.3) | Status |
| --- | --- | --- |
| 1 | repeated create with the same key returns the first answer | covered here (HTTP and DB) |
| 12 | a changed estate or division on replace is 422 `capture_context_immutable` | covered here |
| 19 | an expired create is replayed: 410 | covered here (lazy expiry before any sweep) |
| 20 | finalize replayed after permission revocation | later, B2.8 (revocation of a replay is covered here for route 1) |
| 26 | a stale metadata replacement is 409 `submission_version_conflict` | covered here |
| 34 | a create or replace key replayed after a replacement, manifest change, restart or finalization | covered here for replacement, manifest change, restart and expiry (HTTP); the finalization branch is covered by the unit test of the rule, and by HTTP once finalize exists (B2.8) |
| 42 | two initial creates of one clientId at once, same key and different keys | covered here |
| 49 | PUT without generation on an existing record in each state never overwrites | covered here for `evidence_pending`, `quarantined`, `expired`, `finalized` |
| 53 | a retained expired create replay is 410; a fresh PUT without generation is 409 with `restartAllowed` and creates nothing | covered here |

## Decisions and gaps (nothing below was picked silently)

1. **Body failures: 400 or 422.** The DTO error matrix gives `request_malformed` 400 for "bad JSON, unknown field, bad id
   format" and `validation_failed` 422 for "a field breaks its rule". The merged in-memory model maps every body failure to
   400. This slice follows the DTO matrix and the task. Needs confirmation by the owners.
2. **Rule 12 order.** The DTO lists `validation_failed` before `photo_count_out_of_range`; the in-memory model checks the count
   first. Duplicates are refused as `validation_failed` in the body check (before any lock), the count at rule 12.
3. **No value for `capturedAt` "not in the future beyond a small skew".** No document gives the skew, so no future check is made.
4. **No `contentType` allow-list and no photo size limit** (open point 9 of the proposal): only non-empty and a positive integer.
5. **Scope ids are UUIDs** (ID-14, the schema's working assumption), in one place (`isStructurallyValidScopeId`). The DTO
   examples use `EST-000002`; those are not accepted by this route with the current schema.
6. **Limits taken from the merged B1 schema,** not from a document, only so the database never has to refuse a body (500):
   latitude and longitude ranges, accuracy at least 0, offset within 14 hours, `details` 64 KiB, no NUL. A CHECK violation that
   still gets through is mapped to 422 `validation_failed`.
7. **Optional `details` and `notes` may be `null`** (treated as absent); the documents say "optional" and do not say nullable.
8. **Error details** come only from the whitelist. The rule-7 detail for a create on an expired record carries `state`
   `expired` and `restartAllowed` (state design draft 4); the 410 carries `restartAllowed` only (the in-memory model).
9. **A business failure leaves the idempotency entry reserved until its lease ends** (B2.3, known behaviour): a retry with the
   same key in that window is 409 `request_in_progress`; Mobile uses a fresh key after a definite client error.
10. **The body-parser filter** (`APP_FILTER` inside the module) answers 413 and bad JSON for the Capture paths with the registry
    body. Without it the body parser's own answer has no `code`. It leaves every other path to Nest.
11. **Fence versions on a restart** (B2.2 open point) are untouched by this slice.
12. **Quarantine "kept photo" in a changed manifest** uses the stored image status `rejected` (set by the upload slice, B2.7,
    which does not exist yet) and the 90-day hash record. Until B2.7 writes `rejected`, only the hash record can refuse.
13. **Replace on a quarantined record with an unchanged manifest** keeps it quarantined and does not extend the expiry (state
    design, quarantine recovery table).

## Tests

Unit: `pending-submission.request.spec.ts`, `pending-submission.receipt.spec.ts`, `authorization-freshness.spec.ts`,
`authorize-request.spec.ts`. Integration (real PostgreSQL, runtime role, synthetic data, through the B2 test module):
`test/integration/capture-b2-5-route1.integration-spec.ts`. The HTTP tests need a database, so they run under
`npm run test:integration`, not the database-free `npm run test:e2e`.
