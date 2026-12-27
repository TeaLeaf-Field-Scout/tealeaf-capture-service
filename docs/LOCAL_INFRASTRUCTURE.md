# Local infrastructure (Capture service, practice)

## Purpose

A local PostgreSQL database with idempotent provisioning, Drizzle migrations, config validation, Swagger and health endpoints, so the Capture service can run and be tested on one machine. This is a **foundation slice**. No business schema, endpoints, auth or events exist.

**Object storage is NOT part of this slice.** Decision (Team Leader, 26 Dec 2026): MinIO approval is WITHDRAWN (maintenance and supply-chain concerns) and no MinIO or third-party image exception exists. Local development uses the in-memory synthetic storage; a hosted S3-compatible provider (Cloudflare R2 is an UNVERIFIED preferred candidate) is for later shared integration. See `STORAGE_DECISION_RECORD.md`. **No storage client package is installed.** The app keeps only a small storage port and a "disabled" health check (see "Object storage (not part of this slice)").

## Prerequisites

- Node.js 26.15.0 and npm 11.21.3
- Docker Desktop (the daemon must be running: `docker info` must succeed)

## Ports

| Port | What | Bound to |
| --- | --- | --- |
| 3002 | Capture service (Nest app) | localhost |
| 15433 | PostgreSQL 17.6 (container port 5432) | 127.0.0.1 only |
| 9000, 9001 | SUPERSEDED: no longer reserved (no local storage service; see `STORAGE_DECISION_RECORD.md`) | not in use |

## First-time setup

```bash
npm ci
npm run env:init          # creates .env and docker/.env with random secrets; never overwrites; prints no values
npm run infra:up          # starts postgres and waits until healthy
npm run infra:provision   # roles and databases (safe to repeat)
npm run db:migrate        # capture_db
npm run db:migrate:test   # capture_test_db
```

`env:init` refuses to run if only one of the two env files exists, because the passwords must match in both. Delete the incomplete set yourself and run it again. Never commit real env files.

## Start and stop

```bash
npm run infra:up          # start database
npm run start:dev         # start the app (needs the database for /health/ready)
npm run infra:stop        # stop containers (data is kept)
```

## Provisioning, migrations, tests

| Task | Command |
| --- | --- |
| Provision roles/databases (idempotent) | `npm run infra:provision` |
| Generate a migration after a schema change | `npm run db:generate` (never edit generated files by hand) |
| Apply migrations | `npm run db:migrate`, `npm run db:migrate:test` |
| Unit tests (no Docker) | `npm test` |
| e2e (no Docker) | `npm run test:e2e` |
| Integration tests (need database, `capture_test_db` only) | `npm run test:integration` |

Integration tests run only when `RUN_INTEGRATION_TESTS=true`; the npm script sets it. `npm test` never runs them. They abort if the connected database is not `capture_test_db`.

## URLs

- Liveness: `GET http://localhost:3002/api/v1/health/live` returns 200 `{"status":"ok"}` and checks nothing else.
- Readiness: `GET http://localhost:3002/api/v1/health/ready` returns 200 or 503 with per-dependency status only (`database`: ok/down, `storage`: ok/down/disabled). `storage` is `disabled` while `STORAGE_ENABLED=false` and does not fail readiness. Each check has a 2 s timeout. No hostnames, connection strings or driver errors are returned.
- Swagger: `http://localhost:3002/api/docs` (outside the `api/v1` prefix; health routes only). It is on in development and test and off when `NODE_ENV=production`; `SWAGGER_ENABLED=true` or `false` overrides that. When off, `/api/docs` and `/api/docs-json` answer 404.
- Starter route: `GET http://localhost:3002/api/v1` returns `Hello World!`
- Capture API settings (**PROVISIONAL: every name and every default value may change, because the Identity contract is not final**): `CAPTURE_API_ENABLED` (default `false`; an invalid value fails startup naming only the variable), `IDENTITY_TOKEN_ISSUER`, `IDENTITY_TOKEN_AUDIENCE` (comma-separated), `IDENTITY_JWKS_URL`, `IDENTITY_EVALUATOR_URL`, `IDENTITY_JWKS_CACHE_SECONDS` (provisional default 300), `CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS` (optional) and `CAPTURE_UPLOAD_MAX_BYTES` (provisional default 15 MiB). When the flag is true the issuer and the audience are required with **no default** (the existing token constants are not assumed), and the two URLs must be https without `user:password@` (also no default; in production both are required). No credential variable exists.
- **The deployed application does not use them yet.** The composition module (`src/capture-composition/`) and the flag-consistency check exist but are NOT registered in `AppModule`; the deployed application has no Capture routes whatever the flag says, and the variables only take part in validation. They are exercised in isolated test applications. If a composition is registered later, the flag must be set in the real process environment (shell or container), not only in `.env`: the module list is fixed before the `.env` file is loaded, and the exported check aborts startup, naming only `CAPTURE_API_ENABLED`, when the two disagree. No real Identity or storage adapter exists, so every such port would be a placeholder that fails closed, and production refuses to start with a placeholder in effect.

## Roles and privileges

| Role | Purpose | Privileges |
| --- | --- | --- |
| `capture_admin` (bootstrap, Postgres superuser) | Created by the Postgres image; used only by the provisioning step | Superuser. Never used by the app. |
| `capture_migrator` | Runs migrations (`drizzle-kit`) | Owns `capture_db`, `capture_test_db` and their `public` schema (DDL). No superuser, CREATEDB or CREATEROLE. |
| `capture_runtime` | The running app | CONNECT; USAGE on schema `public`; USAGE/SELECT on sequences; table privileges are granted per table by each migration (column-level UPDATE, no DELETE on protected tables, never TRUNCATE; see `docs/CAPTURE_B1_SCHEMA.md`). No DDL, no superuser, no CREATEDB/CREATEROLE. |
| `capture_readonly` | Diagnostics | NOLOGIN group role; SELECT granted per table by the migrations. |

CONNECT is revoked from PUBLIC on every database of the server (including `postgres` and `template1`). A third database, `capture_migration_test_db`, is an empty scratch database for the migration tests (only `capture_migrator` connects). CREATE on schema `public` is revoked from PUBLIC. The integration tests prove `capture_runtime` cannot create, drop or alter tables.

## Environment files

| File | Purpose | Tracked |
| --- | --- | --- |
| `.env.example`, `docker/.env.example` | Placeholders (`CHANGE_ME_*`) | yes |
| `.env`, `docker/.env` | Real local secrets | **no** (ignored) |

Always pass the compose env file explicitly: `docker compose --env-file docker/.env ...` (the npm `infra:*` scripts do this). `PORT` is required by validation (no default, to avoid silently falling back to the starter's 3000).

## Object storage (not part of this slice)

The app has generic `STORAGE_*` settings and a storage port (`BucketReader`), controlled by `STORAGE_ENABLED` (default `false`). While disabled, nothing connects, storage variables are not validated, and `/health/ready` reports `storage: "disabled"`. There is **no storage client library and no concrete adapter**. If `STORAGE_ENABLED=true` is set, the app fails fast at startup with a message naming `STORAGE_ENABLED` (no values), because there is nothing to enable yet.

**SUPERSEDED (26 Dec 2026):** the earlier steps here (add a storage compose service, create a bucket and user on a local server) are withdrawn. There is no local storage service and no Compose change. Local development uses the in-memory synthetic storage (tests only). A hosted S3-compatible provider is for later shared integration: see `STORAGE_DECISION_RECORD.md`, `STORAGE_PROVISIONING_RUNBOOK.md` and `STORAGE_SECURITY_POLICY.md`.

Storage settings (all PROVISIONAL, validated only when `STORAGE_ENABLED=true`, which still fails fast at startup because the adapter is not registered): the existing `STORAGE_ENDPOINT`, `STORAGE_PORT`, `STORAGE_USE_SSL`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_BUCKET`, plus `STORAGE_REGION`, `STORAGE_FORCE_PATH_STYLE`, `STORAGE_REQUEST_TIMEOUT_MS`, `STORAGE_PUT_DEADLINE_MS` and `STORAGE_HEALTH_KEY`. `STORAGE_CLEANUP_ACCESS_KEY` and `STORAGE_CLEANUP_SECRET_KEY` are RESERVED for the future B5 worker; the API fails at startup if either is present.

## Resetting safely

- To stop: `npm run infra:stop` or `docker compose --env-file docker/.env stop`.
- To remove containers but keep data: `docker compose --env-file docker/.env down` (without `-v`).
- To re-apply passwords or privileges: re-run `npm run infra:provision` (idempotent).
- To clear test data only: delete the rows you created; the integration tests clean up after themselves.

> **WARNING: NEVER run `docker compose down -v`, `docker compose down --volumes`, `docker volume rm`, `docker volume prune` or `docker system prune`.** They delete the named data volume and all database data permanently. If you truly need an empty database, ask the team first; there is no undo.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `docker info` fails | Docker Desktop is not running. Start it. |
| `port is already allocated` on 15433 | Another process uses it. Stop that process; do not change the port without updating both env files. |
| App exits with `Invalid environment configuration ... PORT` | The named variable is missing or invalid. Compare with `.env.example`. Values are never printed. |
| `/health/ready` returns 503 with `database: down` | The database container is stopped or unhealthy, or the runtime password in `.env` differs from `docker/.env`. Run `npm run infra:up` and `npm run infra:provision`. |
| Password changed in `docker/.env` but login fails | Run `npm run infra:provision`; it re-applies passwords each run. Keep `.env` in sync. |
| `env:init` says only one file exists | Remove the incomplete set yourself and re-run so the passwords match in both files. |
| Warnings about install scripts (`@parcel/watcher`, `@scarf/scarf`, `esbuild`) | Nothing is approved. drizzle-kit and the app work without them. |

## Fixture and not final

- Table `fixture_healthcheck` and its migration are **fixtures** to prove the setup. Remove or replace them when the real schema is approved.
- The `drizzle/` migration files, role names, database names and ports are practice choices pending team agreement.
- The shared error envelope and the token contract are **not part of this slice**. Nest's default error responses are used.
- The health endpoints are unauthenticated because no auth exists yet.
- The generated `GET /api/v1` Hello World route remains from the starter.
