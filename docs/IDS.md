# IDs

Code: `src/common/ids/` (import from `src/common/ids`). Pure functions and types only. No database, no endpoints.

## Decided by the Capture owner

- **Internal ID is UUID v4.** `newInternalId()` in `internal-id.ts`. Internal only, never shown to the phone. It can change later because the phone only sees business IDs.
- **Idempotency retention is 14 days.** `IDEMPOTENCY_RETENTION_DAYS` in `idempotency.ts`.

## Proposal, pending the team (Q10)

- **Business ID format `PREFIX-NNNNNN`** and the **6-digit width**.
  Change `BUSINESS_ID_SEQUENCE_WIDTH` in `business-id.ts`. The separator and the format live in `formatBusinessId` and `parseBusinessId` in the same file.
- **The prefix list.** Edit `ID_PREFIXES` in `id-prefixes.ts`.
- **Who owns DIV, EST and DIS** (Identity is proposed). Capture only owns OBS, OBSR and IMG. Edit `CAPTURE_OWNED_PREFIXES` in `id-prefixes.ts` if that changes. `DEV`, `SYM` and `DIAG` are foreign too. Foreign ids are opaque (`isSafeForeignId`); see `FOUNDATION_NOTES.md`.

## What is in the module

| Kind | Example | Notes |
| --- | --- | --- |
| Business ID | `OBS-000123` | Zero-padded sequence, positive safe integer. Longer numbers are never cut. |
| Observation revision | `OBSR-000123-2` | Derived from the observation ID plus a version (integer, 1 or more). No separate counter. |
| Internal ID | UUID v4 | Database use only. |
| Local ID | UUID v4 | Made by the phone before sync. Uniqueness per user is enforced later by the database, not here. |

`REV` is the review record of an observation. It is not a revision. The observation revision is `OBSR`.

Clients treat business IDs as opaque. Parsing is for the owner service only.

## Idempotency (pure helpers)

- Key validation and request fingerprints are in `src/common/identifiers/`, not in this module.
  - `validateIdempotencyKey`: lowercase UUID, version 4 or 7. Returns a typed result.
  - `computeRequestFingerprint`: sha256 hex of canonical JSON of method, route template, path parameters and body (keys sorted, so key order does not matter).
- `decideIdempotency(existingRecord, fingerprint)` returns one of:
  - `execute`: no record yet.
  - `replay`: same key, same payload, already completed.
  - `reject_key_reused`: same key, different payload (422, `idempotency_key_reused`).
  - `reject_in_progress`: same key, same payload, still running (409, `request_in_progress`).

It returns only the decision and the code. Building the HTTP response is done elsewhere.

## Known limit

A phone that stays offline for more than 14 days could create a duplicate when it syncs, because the server will have forgotten the old key. The app side must handle very old pending items carefully. This is a follow-up and not part of this task.
