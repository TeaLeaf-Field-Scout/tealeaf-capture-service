# Capture B2.1: shared request pipeline

Pieces and tests only. There are no real routes. `src/capture-api/` is **not** imported by `AppModule` or anything the
application imports (a unit test walks the import closure). Activation is a later slice.

## Order of work for a protected route (`@CaptureRoute({...})`)

1. Correlation id: `X-Correlation-Id` when valid, otherwise generated; echoed on every response, errors included.
2. Strict headers: `Idempotency-Key` (16 to 128 characters), `X-Generation`, `X-Manifest-Version` (canonical decimals).
   A repeated header is refused. Every failure is 400 `request_malformed`, with no detail.
3. Route parameters `clientId` and `clientImageId`: lowercase UUID v4 only (the foundation helper also accepts v7, so
   the module has its own check). 400 `request_malformed`, nothing disclosed.
4. Bearer verification through the foundation RS256 verifier, bounded by `tokenVerificationDeadlineMs`.
   A key lookup failure or a timeout is 503 `auth.unavailable`; an unknown key is 401 `auth.token_invalid`.
5. Authorization through the merged orchestrator, unchanged. The pair evaluated is the stored pair when a record
   exists, otherwise the requested pair of the route. With neither, 404 `not_found` and the evaluator is **never**
   called (ID-03, provisional, single place: `UNKNOWN_CLIENT_ID_ERROR` and the guard).
6. Only then does the handler run.

The error filter is attached per route and never global. Authentication and authorization errors carry no details, so a
scope denial names no estate or division. Unknown errors are 500 `internal_error` with only code and correlation id.

## Boundary timeout (fail closed)

The foundation orchestrator is unchanged. `authorizeAtBoundary` runs it inside `withDeadline` at `retryBudgetMs`
on the monotonic clock. A timeout is 503 `auth.unavailable` with `Retry-After`. Cleanup of the abandoned call: the
abort signal is aborted, the timer is cleared, a guarded evaluator wrapper refuses new calls, the abandoned promise
keeps a no-op rejection handler, and a late answer is ignored. The orchestrator already bounds a hanging evaluator call
through its own scheduler; the boundary is an independent second bound (a scheduler or delay that never fires, and
token key resolution).

## Ports and synthetic Identity

`CaptureApiModule.forRoot({ verifier, evaluator, storedPairs, runtime? })` has no defaults. The synthetic Identity
adapter, stored-pair stub and stub controller live in `test/support/capture-api/`, which the build excludes.
A test asserts that the module alone resolves no port. There is no production authentication bypass.

## Provisional

Permission names (ID-13) are in `capture-api.config.ts`. The unknown clientId policy is ID-03. UUID version is ID-14.

## Tests

`npm run test:e2e` (`test/capture-api/pipeline.e2e-spec.ts`), plus unit specs beside the code in `src/capture-api/`.
