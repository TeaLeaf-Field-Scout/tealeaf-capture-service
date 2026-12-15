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
- No implementation, no provider package, no fake adapter. Nothing registers `STORAGE_PORT`.
- Unchanged behaviour: `STORAGE_ENABLED` defaults to `false`. If it is `true`, startup fails fast because no adapter exists.

## Token verifier (`src/common/auth/`)

- `TokenVerifier` interface, `KeyProvider` interface, `Rs256TokenVerifier` (node:crypto only) and an `InMemoryKeyProvider` for tests.
- RS256 only. `none`, HS256 and every other algorithm are rejected before any key is used. A missing or unknown `kid` is rejected.
- Claims: `iss = tealeaf-identity`, `aud` contains `tealeaf-api`, `exp` and `iat` required (default clock skew 30 seconds), `sub`, `role`, `sid`, `did`, `jti` non-empty strings.
- Stable error codes: `auth.token_missing`, `auth.token_malformed`, `auth.token_invalid`, `auth.token_expired`, `auth.unsupported_algorithm`, `auth.unknown_key`. Messages are fixed per code and never include the token.
- Tests use RSA keys generated in memory. No key is stored in the repository.

## Intentionally NOT implemented

- JWKS fetching (no assumption that an endpoint exists), and reading keys from env or files.
- Any shared-secret (HS256) path.
- Authorization: role to permission mapping, estate or division scope. It comes from Identity later.
- Nest guard, registration in the app module, any use of the `Authorization` header.
- Database schema, migrations, endpoints, an S3 client or any storage provider.
