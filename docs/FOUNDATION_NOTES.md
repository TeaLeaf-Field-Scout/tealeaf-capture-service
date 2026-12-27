# Foundation notes (PR 7)

Foundation only: no schema, no endpoints, no new dependencies. **Every contract below is still PROPOSED and not approved.**

## ID ownership (`src/common/ids/`)

- Capture **owns and may generate only `OBS`, `OBSR` and `IMG`** (`CAPTURE_OWNED_PREFIXES`).
- All other known prefixes are **foreign** (`FOREIGN_PREFIXES`): `ASG`, `REV`, `COR`, `REF`, `CASE`, `DIV`, `EST`, `USR`, `DIS`, plus `DEV` (Identity devices), `SYM` and `DIAG` (Cases catalogue).
- `formatBusinessId` and `parseBusinessId` accept owned prefixes only (a foreign prefix throws, or parses as `foreign_prefix`), so Capture code cannot mint a foreign id.
- Foreign ids are **opaque strings**. `isSafeForeignId` is only a safety check: not empty, at most 64 characters, ASCII letters, digits and hyphen. No prefix, width or revision pattern is enforced.

## Photo limits (`src/config/photo-limits.ts`)

- `PHOTO_MIN_PER_OBSERVATION` (default 1) and `PHOTO_MAX_PER_OBSERVATION` (default 1): pilot P0 is exactly one photo.
- Checked at startup: integers, min >= 1, max >= min, both <= 10 (`PHOTO_LIMIT_SANITY_CAP`). Invalid values fail fast and the message names the variables, never the values.
- Exposed through `PhotoLimitsModule` and the `PHOTO_LIMITS` token.
- **Pending approval, not decided:** the maximum photo **size** and the **EXIF** handling. Nothing is implemented for them (TODO in the code).

## Storage port (`src/infrastructure/storage/storage.port.ts`)

- Interface, `STORAGE_PORT` token and `StorageError` only. Operations: put, get, get metadata, delete, create time-limited read URL. Object key rules are comments.
- No real implementation and no provider package. `SyntheticObjectStorage` (in memory) is for tests only. Nothing registers `STORAGE_PORT`.
- Object keys are opaque and come from an `ObjectKeyGenerator`.
- Unchanged behaviour: `STORAGE_ENABLED` defaults to `false`. If it is `true`, startup fails fast because no adapter exists.
- Storage decision (26 Dec 2026, Option 3; MinIO withdrawn): see `STORAGE_DECISION_RECORD.md`.

## Object-key claims (`src/object-claims/`)

In-memory model of rules the database will enforce later. Nothing is persisted or registered.

- One claim per key: `evidence` or `deletion`. A deletion claim never reverts, and its key is never reused.
- Evidence can be invalidated only while not finalized. Finalized evidence is immutable and never deleted.
- Cleanup deletes only under a deletion claim. It revisits every deletion claim, so a late write is deleted again and counted in `reappeared`.

## Token verifier (`src/common/auth/`)

- `TokenVerifier` interface, `KeyResolver` port, `Rs256TokenVerifier` (node:crypto only), `extractBearerToken` and an `InMemoryKeyResolver` for tests.
- The verifier takes a config object (issuer, audience, key resolver, clock, clock tolerance) and reads no environment or files. All settings are provisional; the default tolerance is 30 seconds.
- RS256 only. `none`, HS256 and every other algorithm are rejected before any key is used, as is any `crit` header.
- Required claims: `iss`, `aud`, `exp`, `sub`. `nbf`, `iat`, `role`, `sid`, `did` and `jti` are optional but type-checked. No device claim is required.
- Failures are `TokenVerificationError`, a `CaptureHttpError`: `auth.token_missing`, `auth.token_malformed`, `auth.token_expired`, `auth.token_invalid` (401) or `auth.unavailable` (503, keys could not be obtained). The detailed `reason` is never serialized.
- Tests use RSA keys generated in memory. No key is stored in the repository.

## Intentionally NOT implemented

- JWKS fetching (no assumption that an endpoint exists), and reading keys from env or files.
- Any shared-secret (HS256) path.
- Authorization: role to permission mapping, estate or division scope. It comes from Identity later.
- Nest guard, registration in the app module, any use of the `Authorization` header.
- Database schema, migrations, endpoints, an S3 client or any storage provider.
