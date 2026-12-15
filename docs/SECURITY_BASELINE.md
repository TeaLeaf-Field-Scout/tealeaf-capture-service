# Security baseline

Status of the HTTP and container hardening for the Capture service (practice).

## In place

- **Non-root container.** The image runs as the official `node` user (uid 1000), not root.
- **Small, reproducible image.** Multi-stage build on the official `node` image (tag matches `.nvmrc`). `npm ci --ignore-scripts` in every stage, so dependency install scripts never run. The runtime stage holds production dependencies and `dist/` only.
- **No secrets in the image.** `.env*`, `docker/.env`, tests, docs, `.git` and the CI folder are excluded by `.dockerignore`. Configuration (for example `DATABASE_URL`) is passed at run time as environment variables.
- **Health check.** `HEALTHCHECK` calls `/api/v1/health/live` with a node one-liner (no extra tools in the image).
- **Body size limit.** JSON and urlencoded bodies are limited to 256 KB (`src/common/http/http-hardening.ts`). Larger bodies get `413`, covered by an e2e test.
- **`x-powered-by` is disabled**, so the framework is not advertised. Covered by an e2e test.
- **Request log rules.** One line per request: method, path **without the query string**, status, duration, correlation id. Headers, cookies, authorization and request or response bodies are never logged. Health routes (`/api/v1/health/*`) log at debug level, everything else at log level. Covered by unit tests.
- **Correlation id** on every response, including `404` and `413` (see `CORRELATION_ID.md`).
- **CI.** The `integration` job uses a throwaway `postgres:17.6` container with randomly generated, masked passwords. No repository secrets are used.

## Not done

- **Rate limiting is not implemented.** It needs a package such as `@nestjs/throttler`, which has not been installed because new dependencies need approval. Until then the service has no per-client request limit; do not expose it to untrusted networks without one (or an equivalent limit at a gateway).
- Other items not covered here: TLS termination, authentication and authorization, security headers (for example `helmet`), CORS policy and image vulnerability scanning.
