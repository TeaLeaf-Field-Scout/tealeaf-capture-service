# Capture B2.D: development-only entrypoint (phone integration harness)

**DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY.** A separate way to start the unchanged `CaptureApiModule` on a loopback socket so the
Mobile app can be tested against routes 1, 3, 4 and 5. It is **not** the application. Team Leader boundary (22 Dec): explicitly launched,
isolated from the production app and build, synthetic adapters only, cannot be enabled in production, no production credentials or data,
no production authentication bypass. The A8 orchestrator, the pipeline guard and the B2 module are unchanged.

## Where it is and why production cannot reach it

`test/dev-harness/` (not `src/`):

| File | Role |
| --- | --- |
| `dev-gates.ts` | The safety gates as one pure function (`evaluateGates`), the loopback address check, the banner text. |
| `dev-identity.ts` | Fixed synthetic users and devices, in-memory RSA key pair, the evaluator, the token issuer. |
| `dev-module.ts` | `DevHarnessModule` (wires `CaptureApiModule.forRoot`) and `DevController` (`GET /dev/ping`, `POST /dev/token`). |
| `capture-dev-main.ts` | The bootstrap (`startDevHarness`, also used by the tests) and the CLI entry. |
| `smoke.ts` | The HTTP smoke script. |

`tsconfig.build.json` has `"include": ["src"]` and `"rootDir": "./src"`, so `nest build` and `start:prod` compile only `src`. **No tsconfig change was
needed.** Verified: `npx --no-install tsc -p tsconfig.build.json --noEmit --listFilesOnly` lists 0 files from `test/`, `dev-harness` or `*.spec.ts`
(outside `node_modules`). Putting it in `src/dev/` would have been built and would break the rule that no `src` file imports `test/`.
The guard `src/capture-api/capture-api-isolation.spec.ts` now also proves: the build config contains only `src` files; the import closure of
`app.module.ts` and `main.ts` never reaches the harness; no non-spec file under `src` names `dev-harness`, `CAPTURE_DEV_*`, `capture-dev-main`,
`/dev/token` or `DevHarnessModule`; the harness files are where this document says. `STORAGE_ENABLED` is not read and stays false in the application.

## The gates (each has a test, `src/capture-api/dev-harness.spec.ts` and the integration spec)

1. `CAPTURE_DEV_HARNESS` must be exactly `1`, otherwise it refuses to start.
2. `NODE_ENV` must not be `production` (any case, any `prod*`).
3. Loopback only: `CAPTURE_DEV_HOST` is `127.0.0.1` or unset; every other value (`0.0.0.0`, `::`, `localhost`, a LAN address) is refused. After
   `listen` the real socket address is checked again. `/dev/*` also answers only a loopback peer.
4. The database is the **runtime role** on a **loopback host**: `CAPTURE_DEV_DB_VAR` is `DATABASE_URL` (default) or `TEST_DATABASE_URL`; a URL
   naming a migrator, admin, `postgres` or owner role, a remote host, or a non-PostgreSQL URL is refused. Messages never contain a connection string.
5. A loud banner `DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY` is printed (the database name and role are shown, never the URL; tokens are never printed).

## Synthetic Identity

Real RS256 verification and the real pipeline stay in front: the harness supplies a verifier configured with its own issuer and audience
(`capture-dev-harness`), a key pair generated **in memory at start-up** (a token verifies only in that process and dies with it; another
run, another issuer or a tampered body gives 401), and an evaluator. Clock tolerance is 0 here (a harness choice) so a short token really expires.

| User | Pair | Behaviour |
| --- | --- | --- |
| `dev-user-1` | A (uuid, fixed) | ALLOW for its own pair |
| `dev-user-2` | B | ALLOW for its own pair (ownership and isolation tests) |
| `dev-user-device-revoked` | C | every request: 403 `auth.device_revoked` |
| `dev-user-session-ended` | D | every request: 401 `auth.session_invalid` |

The evaluator allows only the `capture.observation.submit` permission for the user's **own** pair; any other pair, permission or user is a
DENY (fail closed, no estate or division in the answer). Token expiry (401 `auth.token_expired`) is selected with `expiresInSeconds`.

### `POST /dev/token`

Request `{ "user": "dev-user-1", "expiresInSeconds": 900 }` (`expiresInSeconds` optional, integer 1 to 3600, default 900). Response 200:
`{ accessToken, tokenType: "Bearer", expiresAt, subject, deviceId, estateId, divisionId }`. Unknown user 404, bad body 400. `GET /dev/ping` lists
the users. Mobile creates a submission with the returned `estateId` and `divisionId`.

## Storage

`SyntheticFolderStorage` (test support): a fresh folder under the OS temp directory (outside the repository), deleted on shutdown. The raw
photo is `PUT .../images/{clientImageId}` with `Content-Type: image/jpeg` (the B2.7 allow-list: `application/octet-stream` is 415). The 15 MiB limit
and the raw stream (no JSON parser in the way) are proven end to end: exactly 15 MiB is 200, one byte more is 413 and nothing is stored.

## Database: what the user runs to prepare `capture_db` (not run by this work)

The harness never migrates. Prepare `capture_db` once with the migrator role, then start the harness with the runtime role:

1. `npm run infra:up` (Docker PostgreSQL, if not running) and `npm run infra:provision` (creates the roles, if not done).
2. `npm run db:migrate` (drizzle-kit, reads `MIGRATOR_DATABASE_URL`, applies `drizzle/0000` to `0014` to `capture_db`).
3. Start the harness. It reads `DATABASE_URL` (the **runtime** role, DML only) by default; the value is never printed.
   To use the scratch database instead: `CAPTURE_DEV_DB_VAR=TEST_DATABASE_URL` (after `npm run db:migrate:test`).

## Start (PowerShell, from the repository root)

```
$env:CAPTURE_DEV_HARNESS='1'; npx --no-install ts-node --transpile-only test/dev-harness/capture-dev-main.ts
```

Optional: `CAPTURE_DEV_PORT` (default 3002), `CAPTURE_DEV_DB_VAR`. Proposed npm script (package.json was not edited):
`"dev:capture-harness": "ts-node --transpile-only test/dev-harness/capture-dev-main.ts"` (still needs `CAPTURE_DEV_HARNESS=1`).

Smoke test (create, upload one synthetic JPEG, finalize, receipt; PASS/FAIL per step, no token printed; exit 0 only if all pass):

```
npx --no-install ts-node --transpile-only test/dev-harness/smoke.ts       # CAPTURE_DEV_URL (default http://127.0.0.1:3002), CAPTURE_DEV_USER
```

## Phone

`adb reverse tcp:3002 tcp:3002`, then the app calls `http://127.0.0.1:3002` (no network exposure). Mobile gets a token from `POST /dev/token`
(for example in its debug build), sends `Authorization: Bearer ...`, and uses the four routes under `/api/v1/pending-submissions`.

## Tear down

Ctrl+C: the server stops, the pool closes and the temporary folder is deleted (`close()` is idempotent). A forced kill leaves the temp folder
`capture-synthetic-*` under the OS temp directory; delete it by hand. Rows the harness wrote to `capture_db` stay (finalized rows are permanent by design).

## What it must never be used for

Production, staging or any shared server; real photos, people or estates; any network-reachable bind; load or security testing of Identity;
as evidence that Identity integration (B6), the outbox (B4), cleanup (B5) or activation (B7) works. Tokens it issues mean nothing outside the process.

## Tests

```
npm test -- dev-harness capture-api-isolation        # gates, identity, token lifecycle, storage, build isolation
RUN_INTEGRATION_TESTS=true node --experimental-vm-modules ./node_modules/jest/bin/jest.js \
  --config ./test/jest-integration.json --runInBand capture-b2-d     # real socket, capture_test_db only
```
