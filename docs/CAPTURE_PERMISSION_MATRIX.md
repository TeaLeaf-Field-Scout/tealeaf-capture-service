# Capture: operation-to-permission matrix (DRAFT)

Written 2026-12-26 from the code (`src/capture-api/**`, `src/capture-api/capture-api.config.ts`). It is a working note, not an agreed contract.

**Every permission name below is PROVISIONAL (ID-13).** They are the strings in `CAPTURE_PERMISSIONS`; Identity has not defined or approved them. The routes also need a current session, ownership or exact scope, and an Identity ALLOW for the permission and the estate/division pair (default deny).

**Not mounted in production.** The routes marked "implemented" run only in tests and in the local development harness; `AppModule` does not import the Capture module (activation is slice B7, and a test enforces it). No real Identity adapter exists yet (slice B6).

Status words: **implemented** = code and tests exist; **proposed** = designed in a document, no code, **not approved**; **reserved** = a path kept free for a later use, no decision on what it will return.

| Route | Status | Permission (PROVISIONAL) | Called by | Scope source | Notes |
| --- | --- | --- | --- | --- | --- |
| `GET /api/v1/health/live`, `GET /api/v1/health/ready` | implemented, served | none | orchestrator | none | no authentication |
| `GET /api/v1/` | implemented, served | none | anyone | none | starter route |
| `PUT /api/v1/pending-submissions/{clientId}` (initial create) | implemented (not mounted) | `capture.observation.submit` | worker's phone | **request body** (`estateId`, `divisionId`); no stored record yet | pair is stored with the first record |
| `PUT /api/v1/pending-submissions/{clientId}` (replace) | implemented (not mounted) | `capture.observation.submit` | worker's phone | **stored pair**; a body pair that differs is 422 `capture_context_immutable` | unknown or foreign `clientId` is 404, no Identity call |
| `PUT /api/v1/pending-submissions/{clientId}/images/{clientImageId}` | implemented (not mounted; exists only when a storage port is supplied) | `capture.observation.submit` | worker's phone | **stored pair** | unknown or foreign `clientId` is 404, no Identity call |
| `POST /api/v1/pending-submissions/{clientId}/finalize` | implemented (not mounted) | `capture.observation.submit` | worker's phone | **stored pair** | a replay is answered only after a fresh authorization |
| `GET /api/v1/pending-submissions/{clientId}` (receipt) | implemented (not mounted) | `capture.observation.submit` | worker's phone | **stored pair** | **OPEN RULING:** the working specification calls the read permission open; DTOs draft 6 names `submit`. `read_own` may replace it |
| `POST /api/v1/pending-submissions/{clientId}/restart` | proposed, not approved (no controller; only an idempotency operation name exists) | `capture.observation.submit` (draft 6) | worker's phone | stored pair | the receipt carries `restartAllowed` |
| `GET /api/v1/me/observations`, `GET /api/v1/me/observations/{observationId}` (worker history and detail) | proposed, **not approved** (no code) | `capture.observation.read_own` | worker's phone | the token `sub` (owner); how the estate/division pair is evaluated for a list is undecided | path differs from draft 6 (`/observations`); signed photo links not decided |
| `GET /api/v1/observations` | **reserved** for a future consumer event pull | not defined | other services | not defined | must not be used for worker history |
| Read of another user's observation (supervisor, expert) | proposed, not approved (draft 6) | `capture.observation.read_scoped` | not decided | exact authorized estate/division pair | disclosure rules pending |
| Quarantine inspection | proposed, not approved (no route) | `capture.quarantine.inspect` | administrator | not defined | draft 6: MFA assurance and audit |

## Permission strings in the code

`capture.observation.submit` (used by all four implemented Capture routes), `capture.observation.read_own`, `capture.observation.read_scoped`, `capture.quarantine.inspect` (the last three are defined but used by no production route; only test stubs use `read_own`). Source: `CAPTURE_PERMISSIONS` in `src/capture-api/capture-api.config.ts`.

## What Identity must define or confirm

- The final permission names and which roles hold each.
- The ruling for the receipt read (`submit` or a read permission).
- The scope model (the code treats estate and division ids as UUIDs, ID-14, provisional) and whether a list can be authorized without a pair.
- How a revoked device (403 `auth.device_revoked`) and an ended session (401 `auth.session_invalid`) are signalled to the evaluator adapter.

The generated API description is `docs/openapi/capture-v1.json` (DRAFT; regenerate with `npx --no-install ts-node --transpile-only scripts/generate-openapi.ts`).
