import { applyDecorators } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiParam, ApiResponse } from '@nestjs/swagger';
import { ERROR_REGISTRY, type ErrorCode } from '../../common/errors/error-registry';
import { ErrorBody, INTERNAL_ERROR_DOC_CODE } from './capture-openapi.schemas';

/**
 * Reusable OpenAPI decorators of the DRAFT Capture description. They add documentation only: nothing here changes
 * how a request is parsed, authenticated or answered. The error codes of each route are listed on the controller
 * and were checked against the services, the request parsers and ERROR_REGISTRY (see capture-openapi.spec.ts, which
 * also fails when a listed code is missing from the registry).
 */

export const CAPTURE_API_TAG = 'Capture (DRAFT, not an agreed contract)';
export const BEARER_SCHEME = 'bearer';

/** Raised by the shared pipeline (steps 1 to 5) on every Capture route. */
export const PIPELINE_ERROR_CODES: readonly ErrorCode[] = [
  'request_malformed',
  'auth.token_missing',
  'auth.token_malformed',
  'auth.token_invalid',
  'auth.token_expired',
  'auth.session_invalid',
  'auth.forbidden',
  'auth.forbidden_role',
  'auth.forbidden_scope',
  'auth.device_revoked',
  'auth.unavailable',
];

/** One @ApiResponse per HTTP status, listing every code that route can answer with that status. */
export function ApiCaptureErrors(routeCodes: readonly ErrorCode[]): MethodDecorator {
  const codes = [...new Set([...PIPELINE_ERROR_CODES, ...routeCodes])];
  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of codes) {
    const status = ERROR_REGISTRY[code];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  const responses = [...byStatus.entries()]
    .sort(([a], [b]) => a - b)
    .map(([status, list]) =>
      ApiResponse({
        status,
        description: `Error body \`{ code, correlationId, details? }\`. Possible codes on this route: ${list.map((c) => `\`${c}\``).join(', ')}.`,
        type: ErrorBody,
        ...(status === 503 ? { headers: { 'Retry-After': { description: 'Seconds to wait (PROVISIONAL: 5).', schema: { type: 'integer' } } } } : {}),
      }),
    );
  responses.push(
    ApiResponse({
      status: 500,
      description: `Unhandled failure: body is only \`{ code: "${INTERNAL_ERROR_DOC_CODE}", correlationId }\` (this code is not in the error registry).`,
      type: ErrorBody,
    }),
  );
  return applyDecorators(...responses) as MethodDecorator;
}

export const ApiCaptureAuth = () =>
  applyDecorators(
    ApiBearerAuth(BEARER_SCHEME),
    ApiHeader({
      name: 'X-Correlation-Id',
      required: false,
      description: 'Optional, 8 to 64 characters of A-Z a-z 0-9 _ -. Echoed in the response header and in every error body; a missing or invalid value is replaced by a generated id.',
      schema: { type: 'string', minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' },
    }),
  );

export const ApiIdempotencyKey = () =>
  ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      'Scoped to the user and the operation; a request with the same key and the same content replays the stored answer while it is still current, the same key with different content is 422 `idempotency_key_reused`, the same key while the first call runs is 409 `request_in_progress`. ' +
      'PROVISIONAL: the header grammar allows 16 to 128 characters, but in practice (pipeline step 7) the value must be a lowercase UUID v4, otherwise 400 `request_malformed` (open point). Keys are kept 14 days (provisional).',
    schema: { type: 'string', format: 'uuid', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
  });

export const ApiVersionHeaders = () =>
  applyDecorators(
    ApiHeader({
      name: 'X-Generation',
      required: true,
      description: 'Generation of the last receipt, canonical decimal integer >= 1 (no sign, no leading zero). A stale value is 409 `submission_generation_stale`.',
      schema: { type: 'integer', minimum: 1 },
    }),
    ApiHeader({
      name: 'X-Manifest-Version',
      required: true,
      description: 'Manifest version of the last receipt, canonical decimal integer >= 1. A stale value is 409 `manifest_changed`.',
      schema: { type: 'integer', minimum: 1 },
    }),
  );

export const ApiClientIdParam = () =>
  ApiParam({
    name: 'clientId',
    description: 'Chosen by the phone: lowercase UUID v4. An unknown id and another user\'s id are both 404 `not_found`.',
    schema: { type: 'string', format: 'uuid', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
  });

export const ApiClientImageIdParam = () =>
  ApiParam({
    name: 'clientImageId',
    description: 'Lowercase UUID v4 of a photo declared in the manifest; an id that is not in the manifest is 404 `not_found`.',
    schema: { type: 'string', format: 'uuid', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
  });
