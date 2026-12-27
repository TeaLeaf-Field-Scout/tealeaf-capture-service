# Correlation id

Every request and response of the Capture service carries a correlation id in the `X-Correlation-Id` header.

## Behaviour

- If the incoming `X-Correlation-Id` is present and valid, it is kept. Valid means only letters, digits, hyphen and underscore, 8 to 64 characters, sent as a single header value.
- Otherwise a new id is generated with `crypto.randomUUID()`. The invalid value is replaced silently and never logged.
- The id is stored on the request (`CorrelationIdRequest.correlationId`) and set on the response header for every response, including 404 and validation errors.
- The middleware is idempotent: if it runs again on a request that already carries a valid id (set by an earlier run, for example the global one in `main.ts` and the one of the Capture module), that id is reused. A request therefore gets one id, never two. Only the id on the request object is reused, never a client header.
- Response bodies are not changed.

The middleware is `src/common/correlation-id/correlation-id.middleware.ts`. It is registered first in `src/main.ts` and in the e2e test app setup, so it is covered by tests.

## Not part of this slice

The shared error envelope is not agreed yet and is unchanged (Nest defaults). Once the team approves it, the envelope will use this value (`request.correlationId`) so an error can be matched to its request and logs.
