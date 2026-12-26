# Capture B2.4: route 5, the receipt

`GET /api/v1/pending-submissions/{clientId}` returns the receipt in every state (DTOs draft 6: "Returns the receipt in every state,
including `expired` and finalized; after the tombstone is deleted it answers from the generation fence"). The module is still not
imported by `AppModule`. No outbox (B4), no cleanup worker (B5), no live Identity (B6), no activation (B7). Synthetic data only.

## What is built

| File | Role |
| --- | --- |
| `src/capture-api/receipt/receipt.reader.ts` | `PgReceiptReader`: ONE plain statement (fence, pending row, observation, photos as sub-selects). |
| `src/capture-api/receipt/receipt.controller.ts` | The route, permission `submit`, stored pair only, no body, no idempotency header. |
| `src/capture-api/capture-api.module.ts` | Route 5 is registered whenever a database is given (it needs no storage). |

## The pipeline

Steps 1 to 5 of the guard only (precedence rules 1, 2 and 5): correlation id, `clientId` UUID v4 (400), token (401), the stored pair
(ID-03: an unknown or another user's `clientId` is the identical 404 `not_found` and the evaluator is never called), current authorization
(403 `auth.forbidden*`, 403 `auth.device_revoked`, 401 `auth.session_invalid`, 503 `auth.unavailable` with `Retry-After: 5`, the B2.1
fail-closed boundary timeout, the A8 age and budget rules unchanged). A read has no commit, so no commit age check (state design).
A scope denial carries only `code` and `correlationId`.

## The read

No transaction, no lock, no write, no idempotency entry. One statement is one snapshot, so the fence, the observation and the photos cannot
be seen half-updated. The expiry is decided by the database clock in that statement (`expires_at <= clock_timestamp()`), exactly as
`PgSubmissionStateReader` does for replays. The statement selects no coordinates, notes, details, object keys, hashes or snapshot.

## The response (`PendingSubmissionResponse`, nullable fields always present)

`clientId, state, generation, submissionVersion, manifestVersion, estateId, divisionId, images[{clientImageId, status, imageId}], expiresAt,
restartAllowed, observationId, revisionId`.

| State | Source | Photos | Other |
| --- | --- | --- | --- |
| `evidence_pending`, `quarantined` | pending row | real status (`declared`, `validated`, `rejected`), `imageId` null | `expiresAt` = pending expiry |
| `expired`, pending row still there (lapsed by the clock) | pending row | status `deleted` (as DTO example 6), `imageId` null | `restartAllowed` true |
| `expired`, pending row gone | fence | `[]` (DTO example 13) | `expiresAt` = fence `expired_at` (the expiry time itself) |
| `finalized` | fence and observation | `validated` with `IMG-nnnnnn` from `observation_images` | `observationId` `OBS-nnnnnn`, `revisionId` `OBSR-nnnnnn-1` (same helpers as route 4); counters from the pending row, else the fence |

The finalized receipt works after the pending row and images are removed because it reads the permanent fence and the immutable observation rows.

## Rulings needed (conservative values chosen)

1. **Permission.** The working spec says the read permission name is open (ID-13); DTOs draft 6 and the state design say
   `capture.observation.submit` for this route. `submit` is used (one place: the controller); `read_own` stays for `GET /observations`.
2. **Photos of an expired submission** are shown as `deleted` (DTO example 6); once the pending row is gone, `[]`.
3. **`expiresAt` of a finalized submission whose pending row is gone** is `null`: no column keeps it. The route-5 receipt type
   (`SubmissionReceipt` in `receipt.reader.ts`, also the return type of `ReceiptController.get`) therefore declares
   `expiresAt: string | null`; a client must treat it as nullable. DTOs draft 6 still types it as non-null (wording difference
   reported to the Team Lead; draft 6 is not edited here). The route-1 receipt (`PendingSubmissionReceipt`) always has a pending
   row and keeps a non-null `expiresAt`. A type-level test (`receipt.types.spec.ts`) pins both.
4. **No tombstone.** The sweep deletes the pending row at once, so the "30-day tombstone" with `deleted` photos never exists as rows; an
   expired receipt shows `[]` right after the sweep. A tombstone store is a B1/B5 decision.
5. **Per-image availability** (open item of the spec) is not added. The state the fence keeps for a quarantined submission is read from the pending row.

## Acceptance ids

| Id | Where it is proven |
| --- | --- |
| 24 | the receipt in each state, the finalized one after the pending row is gone, 403 for an unauthorized caller with no ids |
| 25 | cross-estate/division denial is the same 403 without estate or division; no writes (row counts, `updated_at`, no transaction) |
| 43 | the same `clientId` from two users: each reads only their own receipt; another user's id is 404 |

Also covered: ID-03 identical 404 with the evaluator uncalled, token failures, `auth.session_invalid`, `auth.device_revoked`, Identity down or
hanging (503), age overrun (re-evaluation, budget exhaustion), a version difference, a wrong-pair ALLOW, no sensitive fields in the body or logs,
and concurrent reads during a finalize (never a half state).

## How to run the tests

```
npm test -- receipt
RUN_INTEGRATION_TESTS=true node --experimental-vm-modules ./node_modules/jest/bin/jest.js \
  --config ./test/jest-integration.json --runInBand capture-b2-4
npm run test:integration      # all suites
```
