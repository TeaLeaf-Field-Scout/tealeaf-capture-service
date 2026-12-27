# Storage provisioning runbook (hosted S3-compatible provider)

For a later SHARED integration environment only. Local development uses in-memory synthetic storage and needs none of this. Nothing here has been run: Cloudflare R2 is an UNVERIFIED preferred candidate. MinIO was withdrawn by the Team Leader on 26 Dec 2026 and no MinIO instructions exist. Never write real credentials into the repository, a document, a log or a chat. Every value marked PROVISIONAL is a working value.

## Steps (a human with provider access does these)

1. Create ONE private bucket. No public access, no public development URL, no anonymous listing.
2. Create an API credential for the Capture API process limited to that bucket: object read (HEAD), write (PUT) and delete. Nothing account-wide. UNVERIFIED: that the provider can express exactly this scope.
3. RESERVED: a second, separate credential for the future B5 cleanup worker (`STORAGE_CLEANUP_ACCESS_KEY`, `STORAGE_CLEANUP_SECRET_KEY`). The Capture API process never loads them; startup fails if either is present in the API environment.
4. Upload the **sentinel object** out of band (an administrator, once): a small object under the key you will set as `STORAGE_HEALTH_KEY` (PROVISIONAL example shape `system/readiness-sentinel`). The key must NOT be 64 lowercase hex characters (that shape is evidence) and must start with `system/`. The API only reads its metadata (HEAD).
5. Protect the sentinel: exclude the `system/` prefix from orphan reconciliation, cleanup and every lifecycle rule. Do not add a blanket bucket-expiry rule (none is decided).
6. Set the variables (names in `.env.example`, values only in the real environment):
   - `STORAGE_ENDPOINT` (bare host, no scheme, no path), `STORAGE_PORT`, `STORAGE_USE_SSL=true` for any non-loopback host.
   - `STORAGE_REGION`: no default and no assumption that `us-east-1` applies. The value depends on the provider (for R2 it is believed to be `auto`: UNVERIFIED).
   - `STORAGE_FORCE_PATH_STYLE`: explicit; depends on the provider (UNVERIFIED).
   - `STORAGE_REQUEST_TIMEOUT_MS` (PROVISIONAL default 5000), `STORAGE_PUT_DEADLINE_MS` (PROVISIONAL default 90000, below the 120 s upload lease), `STORAGE_HEALTH_KEY`.
7. Keep TLS verification on. `NODE_TLS_REJECT_UNAUTHORIZED=0` is refused at startup when storage is enabled.

## What the readiness check proves

A successful HEAD of the sentinel proves limited connectivity and read access. It does NOT prove upload or delete permission. UNVERIFIED: a provider may answer HEAD of a missing key with 403 instead of 404 when the credential cannot list the bucket; both are reported as `down`.

## Not done

Nothing is provisioned, installed or started. No Docker or Compose change. The adapter is not registered in the application.
