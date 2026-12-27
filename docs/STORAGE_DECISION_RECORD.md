# Storage decision record (B3, object storage)

Status: Team Leader decision of 26 Dec 2026 ("Option 3"). Every value marked PROVISIONAL is a working value, not a production policy.

## Decision

1. **MinIO approval is WITHDRAWN** (Team Leader, 26 Dec 2026, maintenance and supply-chain concerns). No MinIO is installed, deployed or provisioned. **No exception exists** for a third-party or self-built image.
2. **Local development** uses the existing in-memory synthetic storage only (`SyntheticObjectStorage`, test support). No storage container is started and no Docker or Compose change is made for storage.
3. **Later shared integration** uses a maintained, hosted, S3-compatible provider. **Cloudflare R2 is the preferred candidate and is UNVERIFIED** (no account, no test, no behaviour confirmed).
4. The adapter is **provider-independent**: an S3-style adapter behind the existing product-neutral storage port (`src/infrastructure/storage/storage.port.ts`). Provider specifics (region, addressing style, endpoint) are configuration, never code.

## Design decisions in force

- Keep the port, the server-generated key (32 random bytes, 64 hex characters, no user, estate or observation identifier), the fixed sanitized error messages and the transaction-boundary guard.
- Single PUT upload for the P0 limit (one JPEG, 15 MiB, PROVISIONAL), streamed, never fully buffered.
- **No adapter-level retry.** A new upload attempt uses a NEW object key. An evidence key is never reused. A failed or timed-out PUT does NOT prove that no object exists.
- The adapter preserves the ORIGINAL source-stream error, so 413 (oversize) and 400 (dropped connection) stay as they are.
- New error code `storage.unavailable` (HTTP 503, PROVISIONAL `Retry-After: 5`). `auth.unavailable` is not reused.

## Error mapping (PROPOSAL pending the Team Leader's contract confirmation)

| Condition | Storage error | Response |
| --- | --- | --- |
| Outage, network failure, timeout, 5xx, throttling | `unavailable` | 503 `storage.unavailable` |
| Invalid credentials or storage permission failure | `access_denied` | 503 `storage.unavailable` (PROPOSAL, D1) with a distinct sanitized log reason (a fixed enum value only). Never 401 or 403: it is not an end-user authorization failure. |
| Declared-length mismatch found by the adapter | `invalid_request` | 422 `image_hash_mismatch` |
| Source-stream error (oversize, dropped connection) | the original error | 413 / 400 as today |
| Invalid key (our own bug: keys are server-generated) | `invalid_key` | 500 |
| Unknown or unexpected error | `unknown` or not a storage error | 500 |

Note on `Retry-After: 5` (PROVISIONAL): retrying with the SAME `Idempotency-Key` can return 409 `request_in_progress` until the 120 s upload lease ends (existing B2.7 open item 3). Reservation behaviour is NOT changed here (owner decision, D7).

## OPEN DECISION (Team Leader and B5 design): claim-first discard

Today `UploadService.discard(target, false)` deletes first and records a deletion claim only if the delete fails. After a provider-side PUT failure the outcome is unknown (the object may exist, or arrive late, after the delete). Proposal: for such failures record the deletion claim FIRST, then delete best effort (the `discard(target, true)` order). Not implemented: `discard()` is unchanged in every path. This slice only adds the classification (`outcomeUnknown` on the storage error and a pure classification function). Related points for the B5 design: a failed claim write leaves an object without a claim (the orphan rule must cover it), deletion must be repeatable (it is idempotent), and a late write must be found again.

## Readiness (design)

Read-only HEAD of a pre-provisioned sentinel object (`STORAGE_HEALTH_KEY`): no object is created or modified. Provisional values: 2 s timeout, 10 s result cache. The sentinel key is distinguishable from evidence keys (not 64 hex, under `system/`) and must be excluded from orphan reconciliation, cleanup and any lifecycle deletion. A successful HEAD proves limited connectivity and read access only, NOT upload or delete permission. Liveness never depends on storage. The checker exists in code but is NOT registered in the deployed application.

## Provisional retention values (not production policy)

| Item | Provisional |
| --- | --- |
| Pending submission expiry | 7 days |
| Idempotency record | 14 days |
| Quarantined object | 30 days |
| Quarantine record | 90 days |
| Tombstone | 30 days |
| Upload lease | 120 s |
| Bucket-wide expiry | none (no blanket expiry) |

## Not authorized in this round

Dependency install (slice 5), tests against a real provider (slice 6), B5 cleanup (slice 8, design only), registering the adapter or mounting Capture / B7 (slice 9), signed URLs and presigner (slice 10), multipart, new read functionality.
