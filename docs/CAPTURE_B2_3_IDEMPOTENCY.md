# Capture B2.3: idempotency repository and replay rules (pipeline step 7)

Scope: `src/capture-api/persistence/idempotency/` and `src/capture-api/pipeline/idempotency-step.ts`. Not imported by `AppModule`. No migration. No real routes (only a test-only probe route).

## Pieces

| Piece | Where |
| --- | --- |
| Operation names (create, replace, restart, finalize, upload) | `idempotency/operations.ts` |
| Fingerprint | `idempotency/fingerprint.ts` |
| Repository port and Postgres implementation (runtime role) | `idempotency/idempotency.repository.ts` |
| Decision logic (reserve, reuse, replay, in progress, takeover) | `idempotency/idempotency.service.ts` |
| Lock 0 plus completion in one transaction | `idempotency/idempotent-unit-of-work.ts` (`IdempotentUnitOfWork.run`) |
| Step 7 for handlers | `pipeline/idempotency-step.ts` (`beginIdempotency`) |

## Fingerprint

SHA-256, lowercase hex, over `canonicalJson({fingerprintVersion, operation, clientId, clientImageId, generation, manifestVersion, payload})`. Payload is `{body}` or, for an upload, `{upload: {contentType, sizeBytes, sha256}}`. Keys are sorted by UTF-16 code unit, no whitespace, finite numbers only (`-0` is `0`), strings byte-exact (no Unicode normalization), an absent header or parameter is `null`, an undefined property is absent but `null` is a value. Authorization, `X-Correlation-Id` and the key are excluded.

**Gap:** the documents list the inputs and "canonical JSON" but not the envelope, number format, Unicode handling or absent versus null. The choices above are internal only (a fingerprint never leaves the service) and are versioned by `fingerprintVersion`.

## Reserve or replay

- New key: `INSERT ... ON CONFLICT DO NOTHING RETURNING`, state reserved, epoch 1, lease (30 s JSON, 120 s upload) and `retain_until` (14 days) from the database clock.
- Different fingerprint: 422 `idempotency_key_reused` (also after 14 days while the entry exists).
- Completed, same fingerprint: replay candidate with the stored status, body and resulting versions. The handler applies `storedAnswerStillCurrent` (B2.5 to B2.8) before returning it.
- Reserved, live lease: 409 `request_in_progress`.
- Reserved, expired lease: takeover in its own short transaction (`WHERE state='reserved' AND lease_until < clock_timestamp() AND owner_epoch=$seen`). A lost race re-reads and returns the stored answer if the winner completed, otherwise 409.

Authorization (step 5) runs before step 7, so a replay never bypasses it.

## Lock 0 and completion

`IdempotentUnitOfWork.run(ownership, work)` runs inside the B2.2 transaction runner: `FOR UPDATE` on the own entry (lock 0, before the fence), lease check against a clock sampled after the lock, the business work, then completion with `WHERE state='reserved' AND owner_epoch=$ AND lease_until > clock_timestamp()`. Zero rows or a lost lease throws and rolls back everything. Only 2xx answers that are JSON objects up to 64 KiB, with no `correlationId` key, can be stored.

## Open items

1. **OPEN: idempotency key format conflict.** The header contract allows 16 to 128 characters of the allowed character set. The B1 CHECK on `idempotency_entries.idempotency_key` and the UUID v4 ruling require a lowercase UUID v4. The implementation currently answers 400 `request_malformed` for any key that is not a lowercase UUID v4 (step 7 fails closed, never a database 500). The B2.1 header parser is unchanged and still accepts the wider form. The owners must decide: narrow the header contract to a lowercase UUID v4, or widen the B1 CHECK in a later migration. Until then Mobile must send lowercase UUID v4 keys.

## Known behaviour Mobile must handle

2. **Only 2xx answers are stored.** After a business failure (a definite client error such as a 409 or 4xx from the work itself) the entry stays reserved until the lease ends (30 s for JSON writes, 120 s for uploads), because the B1 triggers forbid releasing it early. A retry with the same key in that window gets 409 `request_in_progress`. Mobile must use a fresh key after a definite client error, and may retry the same key only after a transient failure or a lost response. Transient failures (503, 429, other server errors) are never stored.

## Decisions to confirm

- Replay correlation id: the replay carries the new request's `X-Correlation-Id`; success bodies never contain a correlation id.
- Pruning after retention is B5 (not built). No worker, no schedule.
