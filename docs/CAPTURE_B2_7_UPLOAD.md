# Capture B2.7: route 3, raw image upload

`PUT /api/v1/pending-submissions/{clientId}/images/{clientImageId}` against an object-storage PORT. Registered inside
`CaptureApiModule` only (the module is still not imported by `AppModule`; a guard test keeps it that way). Synthetic
data and a synthetic storage only. `STORAGE_ENABLED` stays false; no real storage, no network, no migration, no new
dependency.

## Provisional values (ONE place: `src/capture-api/upload/upload.config.ts`, the retention periods in `store.config.ts`)

No document defines them: the proposal says "Maximum photo size and request size: Not decided / Open", and open item 9
and DTO open point 3 say "Photo maximum size, allowed content types, request size limit and EXIF handling: Security
approval". The Capture owner's provisional values therefore apply, pending security and operational validation:

| Value | Provisional | Where |
| --- | --- | --- |
| Content-type allow-list | `image/jpeg` only | `DEFAULT_UPLOAD_CONFIG.allowedContentTypes` |
| Maximum photo size | 15 MiB (a `Content-Length` above it is 413 before any byte is read; the stream aborts above it) | `DEFAULT_UPLOAD_CONFIG.maxPhotoBytes` |
| Content check | the declared type matches the leading bytes (JPEG start `FF D8 FF`), and the byte count and SHA-256 equal the manifest declaration | `contentMatchesType` |
| Quarantine retention | files 30 days, hash record 90 days (from the documents; the application sets them) | `quarantineFilesRetentionMs`, `quarantineRecordRetentionMs` |

## The port and the adapters

`src/capture-api/storage/object-storage.port.ts`: `ObjectStorage = Pick<ObjectStoragePort, 'putObject' | 'deleteObject'>`,
taken from the foundation's product-neutral port (`src/infrastructure/storage/storage.port.ts`), so any adapter of that
port fits. Nothing here decides the product, put-if-absent semantics or signed links (B3). The module has NO default
storage: without a `storage` option (and a database) route 3 does not exist and `CAPTURE_OBJECT_STORAGE` is not provided.
The module wraps the given port with `guardPort`, so a call while a database transaction is open throws
`TransactionBoundaryViolation` (proved by a test through the module's own port).

Adapters (test support, outside `src`): `test/support/capture-api/synthetic-object-storage.ts`, in memory (with call log
and hooks) and an optional dev-only temporary folder under the OS temp directory. The foundation's own in-`src`
`SyntheticObjectStorage` (test-only, never registered) was found and left untouched. A spec proves no production file
refers to the Capture test adapter or to test support.

## Flow

1. Guard (steps 1 to 5): correlation id, strict headers (`Idempotency-Key`, `X-Generation`, `X-Manifest-Version`
   required), route parameters (UUID v4), bearer, authorization with the STORED pair only (unknown or foreign clientId
   is 404 `not_found`, the evaluator is never called: ID-03).
2. Shape, before any byte is read: `Content-Length` one canonical integer (else 400), above the maximum 413
   `payload_too_large`; `Content-Type` exactly in the allow-list (else 415 `unsupported_media_type`).
3. Fail-fast plain read (no lock): finalized 409, expired 410, stale generation 409, stale manifest 409 `manifest_changed`,
   unknown image 404, quarantined 422; header type or length different from the declaration 422 `image_hash_mismatch`.
4. Step 7: `beginIdempotency('upload')` with the declared type, size and SHA-256. A replay is returned only while the stored
   generation and manifest version are current (B2.3/B2.5 rule); authorization already ran, so a revoked caller never
   sees a stored answer.
5. Stream into storage under a fresh random key (64 hex characters, no ids) with size and SHA-256 measured on the way and
   a hard cap (abort, nothing stays). A dropped client connection is 400 and leaves nothing.
6. Compare with the declaration: wrong size or hash is 422 `image_hash_mismatch` (bytes discarded, state unchanged, never a
   quarantine, never stored as the key's result). Then the content check.
7. ONE short transaction (`IdempotentUnitOfWork`, lock order idempotency 0, fence 1, pending 2, images 3, claims 4, new rows 5):
   re-check state, expiry (`clock_timestamp()` after the locks), generation, manifest version, image and declaration;
   - success: evidence claim (`ON CONFLICT DO NOTHING`, must insert one row), a re-upload turns the earlier unfinalized
     evidence claim into a deletion claim, the image gets `object_key`, `validated`, `validated_at`, the 200 answer is stored
     in the same transaction, and the authorization age is checked immediately before COMMIT;
   - failed content check: deletion claim for the key, image `rejected` (with the key), pending `quarantined`
     (`quarantined_at`), one `quarantine_records` row (30/90 days); nothing is stored under the idempotency key; the file
     is kept apart (not deleted now: the claim lets B5 delete it, not before `files_delete_after`).
8. Authorization older than the maximum age (before or at the commit): the transaction is rolled back, Identity is asked
   again OUTSIDE any lock on the same session and the attempt is retried once; a second overrun is 503 `auth.unavailable`;
   a refusal of the new evaluation (403/401) is returned and nothing is attached.

No storage call and no Identity call is ever made while a transaction is open (guarded ports, plus a test that records
BEGIN/COMMIT/ROLLBACK against the storage and evaluator calls).

## Orphaned objects

Any outcome after the bytes were written that does not attach evidence (lost lease or old epoch, revoked or stale
authorization, expiry, manifest change, conflict, failure) records a deletion claim for the key in one small transaction
(`INSERT ... ON CONFLICT DO NOTHING`; an existing claim is never turned back), then tries to delete the object. A refusal
before any transaction (hash/size mismatch, overflow) only deletes, and records a claim only if the delete fails. If the
claim itself cannot be written the object has no claim at all: the orphan rule of the cleanup (B5, not built) covers it.
Evidence is never attached for a lost owner: the attach runs only under lock 0 for the current epoch.

## Acceptance ids

| Id | Where | Status |
| --- | --- | --- |
| 3 wrong hash rejected, retryable, no quarantine | integration (wrong hash, size, retry with a fresh key) | covered here |
| 4 failed content check quarantines; Review cannot read it | integration (quarantine path, rows, deletion claim) | covered here; "Review cannot read it" waits for the Review read model (later slice) |
| 16 delayed upload after expiry and restart | integration (expired 410; after restart 409 generation) | covered here |
| 17 cleanup races with upload completion | integration (expiry / manifest change while the bytes arrive: nothing attached, deletion claim) | claim and attach side covered here; the cleanup worker side is B5 |
| 38 reconciliation races with evidence attachment | integration (concurrent uploads: exactly one evidence claim, no evidence on a deletion claim) | claim side covered here; reconciliation worker is B5 |
| 54 evidence claim turns to deletion claim on manifest replacement / expiry, never when finalized | integration (replace after upload; re-upload) | invalidation by a replace covered (B2.5 code, asserted here); expiry sweep B2.2; finalized rule is the B1 trigger; the attach-after-deletion refusal is the claim being new on every attempt |
| 55 delayed object write completes after the worker processed its key | integration (object written, then stale/lost: deletion claim, cannot be attached) | covered for the Capture side; real worker and real storage semantics wait for B5 and B3 |
| 56 slow upload revoked before the attach | integration (authorization too old, re-evaluation denies: 403, nothing attached) | covered here |
| 61 operations while quarantined | integration (upload of the held photo 422; replacement photo only after the replace) | upload rows covered here; the replace and finalize rows are B2.5 and B2.8 |
| 40 abandoned reservation takeover | integration (lease lost after the write: no evidence, deletion claim) | covered here |

## Open items and gaps (decisions needed; none picked silently)

1. Provisional values above need security and operational validation (open item 9, DTO open point 3); EXIF handling stays open.
2. A deeper decode check (a real image, a damaged file, unsafe content) needs a dependency review. NOT done: no dependency was added.
3. The error matrix says a hash mismatch is "retryable with the same key". The B1 rules keep the reservation until the lease
   (120 s) ends, and only 2xx answers are stored, so the same key gets 409 `request_in_progress` meanwhile. Same known
   behaviour as B2.3: Mobile uses a fresh key after a definite 4xx. A different rule (releasing the reservation on a
   non-2xx) would need an idempotency-repository change and possibly a schema rule: decision for the owners.
4. No document defines a hash header on the upload; the fingerprint uses the manifest declaration of type, size and SHA-256
   plus the `Content-Type` and `Content-Length` of the request (which must equal the declaration).
5. Re-uploading an already validated photo is not documented. Following the merged in-memory model, it replaces the
   evidence (the old unfinalized claim becomes a deletion claim). Confirm.
6. A content type that is allowed but differs from the manifest declaration is answered 422 `image_hash_mismatch` (no code
   is documented for it). B2.5 accepts any declared content type in a manifest, so a photo can be declared that this route
   can never accept; a declaration check at create time is a B2.5 follow-up.
7. The pending state `quarantined` is set on the pending row only. The fence `last_state` is not updated (B2.5 and B2.2 do
   not maintain it for quarantine either; the state reader uses the pending row). Confirm that is intended.
8. An upload does not extend the pending expiry (the documents extend it only for create, replace and restart).
9. Draft 4 describes object keys as `evidence/{clientId}/...`; the Revision 7.4 ruling (random keys, no ids) was followed.
10. (Storage product decided 26 Dec 2026, see `STORAGE_DECISION_RECORD.md`; the claim-first discard order is an OPEN DECISION there.) Real storage semantics (put-if-absent, signed links) and the B5 cleanup (including `files_delete_after` for
    quarantined files) are not built.
11. A key that cannot be claimed (practically impossible with 256 random bits) is an internal failure (500); the server
    retries with a fresh key on the client's retry.
