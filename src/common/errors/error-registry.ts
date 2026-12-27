/** Stable error code -> HTTP status. Codes are part of the API contract. */
export const ERROR_REGISTRY = {
  request_malformed: 400,
  'auth.token_missing': 401,
  'auth.token_malformed': 401,
  'auth.token_invalid': 401,
  'auth.token_expired': 401,
  'auth.session_invalid': 401,
  'auth.forbidden': 403,
  'auth.forbidden_role': 403,
  'auth.forbidden_scope': 403,
  'auth.device_revoked': 403,
  not_found: 404,
  manifest_changed: 409,
  submission_generation_stale: 409,
  submission_version_conflict: 409,
  submission_already_finalized: 409,
  request_in_progress: 409,
  submission_expired: 410,
  payload_too_large: 413,
  unsupported_media_type: 415,
  validation_failed: 422,
  photo_count_out_of_range: 422,
  capture_context_immutable: 422,
  idempotency_key_reused: 422,
  image_hash_mismatch: 422,
  submission_incomplete: 422,
  submission_quarantined: 422,
  rate_limited: 429,
  'auth.unavailable': 503,
  // Object storage is unreachable, timed out, or refused the service's own credentials (PROPOSAL pending the
  // Team Leader's contract confirmation). Never used for an end-user authorization failure.
  'storage.unavailable': 503,
} as const;

export type ErrorCode = keyof typeof ERROR_REGISTRY;

export type ErrorStatus = (typeof ERROR_REGISTRY)[ErrorCode];
