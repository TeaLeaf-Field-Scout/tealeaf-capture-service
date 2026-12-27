# Storage security policy (B3)

Provisional until security approval. Values marked PROVISIONAL are working values.

## Credentials

- No real credential in the repository, a document, a test, a log, an error message, an OpenAPI file or a chat. `.env.example` holds placeholders only (`CHANGE_ME_*`).
- Hosted environments need valid credentials, never a placeholder: a placeholder is rejected on a non-loopback endpoint and in production.
- The API process holds the Capture credential only. `STORAGE_CLEANUP_ACCESS_KEY` and `STORAGE_CLEANUP_SECRET_KEY` are RESERVED for the future B5 worker and are never loaded by the API (startup fails, naming only the variable, if present).
- A credential or permission failure at the provider is NOT an end-user authorization failure. It is answered 503 `storage.unavailable` (PROPOSAL pending the Team Leader's contract confirmation) and logged with a fixed reason value only.

## Transport

- Any non-loopback endpoint requires `STORAGE_USE_SSL=true`. Plain http is allowed only for a loopback host outside production.
- TLS verification is never disabled. `NODE_TLS_REJECT_UNAUTHORIZED=0` is refused when `STORAGE_ENABLED=true`.

## Keys, content and logs

- Keys are server-generated (64 hex characters), carry no user, estate or observation identifier, and are never reused.
- Keys may be logged. Object content, credentials, endpoints with credentials and signed URLs are never logged.
- Error messages from storage are fixed text. Provider messages, request ids and stack traces never reach a response.

## Evidence and the sentinel

- The readiness sentinel (`STORAGE_HEALTH_KEY`, under `system/`, never 64 hex) is excluded from orphan reconciliation, cleanup and lifecycle deletion.
- A successful HEAD of the sentinel proves limited connectivity and read access only, not upload or delete permission.

## Failure semantics

- A failed or timed-out PUT does not prove that no object exists. The adapter never retries a consumed stream and never reuses a key.
- The claim-first discard order is an OPEN DECISION (see `STORAGE_DECISION_RECORD.md`).

## Not allowed in this round

Signed URLs, multipart upload, any new read path, a dependency install.
