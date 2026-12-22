# Capture B2.8: route 4, finalize

`POST /api/v1/pending-submissions/{clientId}/finalize` over the B1 schema and the B2.1 to B2.7 pieces. The module is still not
imported by `AppModule` (activation is B7; `capture-api-isolation.spec.ts` guards it). `STORAGE_ENABLED` is untouched, and no
object-storage call exists in this route. No outbox record is written (B4), no cleanup worker exists (B5), no live Identity call
is made (B6), the four permissions stay disabled (B7). Synthetic data only.

## What is built

| File | Role |
| --- | --- |
| `src/capture-api/persistence/finalize-store.ts` | The finalize transaction: lock order 0 to 5, rules 5 to 12 on the locked rows, the conditional writes, the ids. |
| `src/capture-api/finalize/finalize.request.ts` | Body shape (400 / 422) and the refusal to registry-code mapping. |
| `src/capture-api/finalize/finalize.service.ts` | Pipeline steps 6 to 9: shape, reserve or replay, one transaction, authorization age check before COMMIT. |
| `src/capture-api/finalize/finalize.controller.ts` | The route, permission `submit`, stored pair only (ID-03). |
| `src/capture-api/capture-api.module.ts` | Route 4 is registered whenever a database is given (it needs no storage). |

## The request and the answer

- Header `Idempotency-Key` (lowercase UUID v4). Body (all required positive integers): `generation`, `manifestVersion`,
  `submissionVersion`. Not an object or an unknown field: 400 `request_malformed`. A missing, mistyped or non-positive counter:
  422 `validation_failed` (the convention of route 1). A body that is not JSON: 415. A stale counter is **not** a shape error: it is
  the 409 of rules 8 to 10, decided on the locked rows.
- 201 first success, 200 on every replay with the same ids:
  `{ observationId, revisionId, revisionNumber: 1, state: "finalized", submittedAt, images: [{ clientImageId, imageId }] }`.
  Ids are the existing business-id format: `OBS-` and `IMG-` from the table sequences (`business_id`), `OBSR-nnnnnn-1` derived. The internal
  uuids never leave the service.

## The transaction (one, short, in the single lock order)

0. the caller's own idempotency entry (lease 30 s, JSON), 1. the fence row, 2. the pending row, 3. the images in `client_image_id`
order, 4. the claims in `object_key` order, then **one** `clock_timestamp()` read, then the writes (step 5):

1. the claims: `UPDATE object_key_claims SET finalized = true WHERE object_key = ANY(...) AND kind = 'evidence' AND finalized = false`;
   the row count must equal the photo count, otherwise `InconsistentStateError` rolls the whole transaction back (500 `internal_error`);
2. the observation, copied from the locked pending row and the fence with `INSERT ... SELECT` (so coordinates, notes and object keys never
   pass through application memory), state `evidence_complete`, revision 1, `submitted_at` = the transaction instant;
3. revision 1 with a snapshot built by the database; 4. one `observation_images` row per photo (same object key and claim);
5. the fence: `last_state = 'finalized'` and `observation_id` (one statement, set once); 6. the pending row: `state = 'finalized'`;
7. the stored answer (same transaction, by `IdempotentUnitOfWork`), then the authorization age check immediately before COMMIT.

The recheck is inside the transaction on the locked rows, in the order of the precedence list:
5 not found (404, from the guard before the evaluator) -> 6 finalized (200, stored ids, before any version rule) -> 7 expired (410, the
database clock after the locks, also the fence-only expired state) -> 8 generation (409 `submission_generation_stale`) ->
9 manifest (409 `manifest_changed`) -> 10 submission version (409 `submission_version_conflict`) -> 11 quarantine (422
`submission_quarantined`) -> 12 photo count (422 `photo_count_out_of_range`), then every photo validated with an unfinalized evidence
claim (422 `submission_incomplete`).

## Replay and currency

- Same key, same request: the stored answer, status 200 (a stored finalize answer never goes stale: finalized is permanent). The
  pipeline checked current authorization first (step 5 before step 7), so a replay after the permission was removed is 403 with no ids.
- Same key, different request: 422 `idempotency_key_reused`. The same key while the first call runs: 409 `request_in_progress`.
- A finalized `clientId` with a **new** key: 200 with the stored ids (read from the observation), whatever the counters in the body say,
  and that 200 is stored under the new key. A create key replayed after finalize: 409 `submission_already_finalized` (B2.5 rule).
- Only 2xx answers are stored (the B2.3 rule). A refusal leaves the reservation as it is (see open item 1).

## Rulings applied

- ID-03: an unknown or another user's `clientId` is the identical 404 `not_found`; the evaluator is never called.
- Scope denial discloses nothing: a 403 carries only `code` and `correlationId`, identical in every state of the submission.
- Authorization (step 5) runs before idempotency (step 7). No Identity call and no storage call while a lock is held.
- The age of the authorization answer is checked on the monotonic clock outside the lock, again immediately before COMMIT; an older
  answer aborts and re-evaluates once outside the lock, a second overrun is 503 `auth.unavailable` with `Retry-After: 5`. A changed
  authorization version triggers one confirming evaluation inside the A8 budget; a version that changes on every call exhausts the
  budget (503). The A8 orchestrator is unchanged; the B2.1 fail-closed boundary timeout is in force.
- Lock wait 5 s (`lock_timeout`), 55P03 and 40P01 map to 409 `request_in_progress`.
- Only 2xx answers are stored; the operation name `finalize` is the existing constant.

## Rulings needed (decided here for the isolated model, to be confirmed)

1. **The pending row after finalize.** The state design (draft 4) says the pending state `finalized` exists but does not say what happens
   to the row. Chosen: the pending row becomes `state = 'finalized'` and stays, with its images, as the evidence reference until the
   B5 cleanup. The transition table allows it, the image trigger `image_discard_after_finalized` presupposes it, and nothing expires it
   (the fence is `finalized`, the sweep only takes `evidence_pending` and `quarantined`). The merged raw-SQL finalize test left the row
   `evidence_pending`; B2.8 changes only the application, not that test.
2. **The "second Identity evaluation".** The DTOs ask for an evaluation immediately before the transaction opens. B2.5 and B2.7 reuse the
   first answer while it is at most 3 s old and evaluate again only past that (the age rule of the state design). B2.8 follows the same
   pattern for consistency; if the Team Leader wants an unconditional second evaluation it is one call in `FinalizeService.attempt`.
3. **The revision snapshot.** No document defines `observation_revisions.snapshot`. Written: `snapshotVersion`, the pair, `capturedAt`
   and offset, the location, catalogue and disease ids, symptoms, severity, details, notes and the photo count (built by the database).
   A near-limit `details` can push it past the 64 KiB CHECK; that rolls back as a 500 (not seen in practice; see open item 4).

## Gaps and open items

1. **A refusal keeps the key reserved** (B2.3 behaviour, as in B2.7): after a 422 `submission_incomplete` the same key answers 409
   `request_in_progress` until the 30 s lease ends. The documents say the same key may be sent again. A test records the behaviour; Mobile
   must send a fresh key after a refusal. Changing it needs a decision on the idempotency repository.
2. **"Uploaded" photo status.** The task text names `uploaded/validated`; the schema and the DTOs know `declared`, `validated`, `rejected`,
   `deleted`. Only `validated` can be finalized.
3. **No outbox.** The documents say finalize writes an outbox record and test 6 says "one outbox event". The outbox is B4, so no event is
   written; the "one observation" half of test 6 is proven, the event half is **not coverable until B4**.
4. **Snapshot size.** See ruling 3 above; the snapshot copies `details`, which has its own 64 KiB guard.
5. **Test 18 (cleanup races with finalize).** The cleanup worker is B5. Covered here: the finalized claim can never be invalidated
   (`invalidateEvidenceClaim` answers `finalized`), the expire sweep skips a finalized fence, and finalize after a sweep is 410. The
   worker's own re-check waits for B5.
6. **Test 59 (budget exhausted by network retries, version changes and age overruns together).** Version changes alone and age overruns alone
   are proven through the route; the network-retry share of the budget is B2.1 / A8 and is not repeated here.
7. **Receipt of a finalized submission** (route 5, `observationId`, `revisionId`, `imageId` from the fence) is B2.4, not built.

## Acceptance ids

| Id | Where it is proven |
| --- | --- |
| 5 | missing photo: 422 `submission_incomplete`, snapshot unchanged, zero observation rows |
| 6 | two and eight parallel finalizes: one 201, the rest 200, one observation, the same ids (event half: B4) |
| 7 | replay: 200 with the identical body; new key on a finalized id: 200; after revocation: 403 with no ids |
| 13 | stale manifest / submission version / generation before the lock, and a manifest or metadata change between the idempotency lock and finalize (gate) |
| 14 | authorization version changes once while finalize waits: re-evaluated outside the lock, 201 |
| 15 | version changes on every evaluation: 503 `auth.unavailable`, `Retry-After: 5`, nothing created |
| 18 | finalized claim never becomes a deletion claim; sweep skips a finalized fence (worker side: B5) |
| 30 | recheck inside the transaction (gated races), evidence references and claims checked on locked rows |
| 35 | answer lost after the commit: replay returns the ids; the create key answers 409 `submission_already_finalized` |
| 36 | lock wait makes the answer too old: abort, one re-evaluation outside the lock, then 201; twice: 503 |
| 39 | failure before the commit leaves nothing and the same key takes over after the lease (new epoch); after the commit the stored answer is returned |
| 58, 59 | see 14, 15 and gap 6 |
| 60 | an unauthorized caller gets the identical 403 in ready, incomplete, expired and finalized states; unknown or foreign id: identical 404 with the evaluator never called |

Also covered: finalize after expiry (including the expiry passing during the lock wait and after a sweep), after quarantine, claim
row-count mismatch rollback, a failure after each write statement (no partial rows), concurrent finalize with the same key and with
different keys, finalize racing an upload (both orders) and a replace, the lock timeout (409 `request_in_progress`), and the lock order
and the single clock read from the recorded SQL.

## How to run the tests

```
npm test -- finalize                                   # unit specs (finalize.spec.ts)
node scripts/run-integration.mjs                       # all integration suites (npm run test:integration)
RUN_INTEGRATION_TESTS=true node --experimental-vm-modules ./node_modules/jest/bin/jest.js \
  --config ./test/jest-integration.json --runInBand capture-b2-8      # this slice only
```

The integration suite uses the runtime role on the scratch database and the in-memory synthetic storage (test support only).
