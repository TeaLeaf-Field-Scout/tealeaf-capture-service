import { CaptureHttpError } from '../../common/errors/error-body';
import {
  computeFingerprint,
  type IdempotencyDecision,
  type IdempotencyOperation,
  type IdempotencyService,
  type UploadDeclaration,
} from '../persistence';
import type { CaptureRequestContext } from './request-context';

/** Lowercase UUID v4: what the B1 CHECK on idempotency_entries.idempotency_key accepts. */
const KEY_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type IdempotencyPayload = { body: unknown } | { upload: UploadDeclaration };

/** The fingerprint of the request the pipeline parsed (operation, route parameters, versions, canonical payload). */
export function fingerprintOfRequest(
  operation: IdempotencyOperation,
  context: CaptureRequestContext,
  payload: IdempotencyPayload,
): string {
  const clientId = context.params.clientId;
  if (!clientId) throw new Error('step 7 needs the clientId route parameter');
  return computeFingerprint({
    operation,
    clientId,
    clientImageId: context.params.clientImageId,
    generation: context.headers.generation,
    manifestVersion: context.headers.manifestVersion,
    ...payload,
  });
}

/**
 * Pipeline step 7, for handlers: reserve or replay. Call it AFTER the pipeline guard (authentication and current
 * authorization already succeeded) and after the body was shaped (step 6), BEFORE any record or state rule.
 *
 * The header contract allows 16 to 128 characters, while the ruling for these routes and the B1 CHECK need a
 * lowercase UUID v4: any other key is answered 400 request_malformed (fail closed) instead of failing in the
 * database. Open point for the owners; see docs/CAPTURE_B2_3_IDEMPOTENCY.md.
 */
export function beginIdempotency(
  service: IdempotencyService,
  context: CaptureRequestContext,
  operation: IdempotencyOperation,
  payload: IdempotencyPayload,
): Promise<IdempotencyDecision> {
  const key = context.headers.idempotencyKey;
  const clientId = context.params.clientId;
  if (!key || !clientId) throw new Error('step 7 needs the Idempotency-Key header and the clientId parameter');
  if (!KEY_FORMAT.test(key)) throw new CaptureHttpError('request_malformed');
  return service.begin({
    userId: context.claims.sub,
    operation,
    idempotencyKey: key,
    clientId,
    fingerprint: fingerprintOfRequest(operation, context, payload),
  });
}
