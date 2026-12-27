import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ERROR_REGISTRY } from '../../common/errors/error-registry';

/**
 * DOCUMENTATION-ONLY schema classes of the DRAFT Capture OpenAPI description. They are never used to validate or
 * transform a request (the real validation is in the *.request.ts parsers and the pipeline); they only describe the
 * wire shapes for the generated document. Keep them in step with the parsers: the openapi spec test compares the
 * generated document with docs/openapi/capture-v1.json, so a change here must be regenerated on purpose.
 *
 * Provisional items are marked in the descriptions. Nothing here is an agreed contract.
 */

/** Every code of the registry (one source: error-registry.ts) plus the 500 body that is not in the registry. */
export const INTERNAL_ERROR_DOC_CODE = 'internal_error';
export const ERROR_CODES_FOR_DOC: readonly string[] = [...Object.keys(ERROR_REGISTRY), INTERNAL_ERROR_DOC_CODE];

const registryTable = Object.entries(ERROR_REGISTRY)
  .map(([code, status]) => `- \`${code}\`: ${status}`)
  .join('\n');

export const SUBMISSION_STATES_DOC = ['evidence_pending', 'quarantined', 'expired', 'finalized'] as const;
export const IMAGE_STATUS_DOC = ['declared', 'validated', 'rejected', 'deleted'] as const;

const EXAMPLE_CLIENT_ID = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301';
const EXAMPLE_IMAGE_ID = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
const EXAMPLE_ESTATE = '0a1b2c3d-0000-4000-8000-00000000e001';
const EXAMPLE_DIVISION = '0a1b2c3d-0000-4000-8000-00000000d001';
const EXAMPLE_SHA256 = '0'.repeat(64);

// ---- errors ----------------------------------------------------------------------------------------------------

export class ErrorDetails {
  @ApiPropertyOptional({ description: 'Only on a few codes; lowercase UUID v4.' }) clientId?: string;
  @ApiPropertyOptional({ description: 'True when a restart of an expired submission is allowed.' }) restartAllowed?: boolean;
  @ApiPropertyOptional({ type: 'integer', description: 'Seconds, on `auth.unavailable` and `storage.unavailable` (PROVISIONAL; also sent as the Retry-After header).' }) retryAfterSeconds?: number;
  @ApiPropertyOptional({ type: 'integer' }) currentGeneration?: number;
  @ApiPropertyOptional({ type: 'integer' }) currentSubmissionVersion?: number;
  @ApiPropertyOptional({ enum: SUBMISSION_STATES_DOC }) state?: string;
  @ApiPropertyOptional() estateId?: string;
  @ApiPropertyOptional() divisionId?: string;
  @ApiPropertyOptional({ description: 'Lowercase UUID.' }) clientImageId?: string;
}

export class ErrorBody {
  @ApiProperty({
    enum: ERROR_CODES_FOR_DOC,
    description: `Stable error code. HTTP status of every registry code:\n${registryTable}\n- \`${INTERNAL_ERROR_DOC_CODE}\`: 500 (not in the registry; the body is only code and correlationId).\n\`rate_limited\` is mapped but no rate limiter exists yet.`,
  })
  code!: string;

  @ApiProperty({ description: 'Echo of X-Correlation-Id (8 to 64 characters of A-Z a-z 0-9 _ -) or a generated id.' })
  correlationId!: string;

  @ApiPropertyOptional({ type: ErrorDetails, description: 'A whitelist of non-sensitive fields; never present on auth.* codes.' })
  details?: ErrorDetails;
}

// ---- route 1: create or replace -------------------------------------------------------------------------------

export class LocationBody {
  @ApiProperty({ type: 'number', minimum: -90, maximum: 90, example: 0.5 }) lat!: number;
  @ApiProperty({ type: 'number', minimum: -180, maximum: 180, example: -30.5 }) lng!: number;
  @ApiProperty({ type: 'number', minimum: 0, example: 12 }) accuracyMeters!: number;
  @ApiProperty({ enum: ['device'], description: 'Only `device` in P0.' }) source!: string;
}

export class ImageDeclaration {
  @ApiProperty({ description: 'Lowercase UUID v4 chosen by the phone.', example: EXAMPLE_IMAGE_ID }) clientImageId!: string;
  @ApiProperty({ description: 'PROVISIONAL: only `image/jpeg` can be uploaded in this draft.', example: 'image/jpeg' }) contentType!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Exact byte length of the photo (PROVISIONAL cap on upload: 15 MiB).', example: 123456 }) sizeBytes!: number;
  @ApiProperty({ pattern: '^[0-9a-f]{64}$', description: '64 lowercase hex characters, SHA-256 of the photo bytes.', example: EXAMPLE_SHA256 }) sha256!: string;
}

export class PutSubmissionBody {
  @ApiProperty({ format: 'uuid', description: 'UUID structure (ID-14, provisional); stored lowercase. A replace must equal the stored value.', example: EXAMPLE_ESTATE }) estateId!: string;
  @ApiProperty({ format: 'uuid', example: EXAMPLE_DIVISION }) divisionId!: string;
  @ApiProperty({ format: 'date-time', description: 'ISO 8601 with an explicit offset (Z or +hh:mm); offset within -14:00..+14:00.', example: '2026-12-01T08:30:00+05:30' }) capturedAt!: string;
  @ApiProperty({ type: LocationBody }) location!: LocationBody;
  @ApiProperty() catalogVersion!: string;
  @ApiProperty() suspectedDiseaseId!: string;
  @ApiProperty({ type: [String] }) symptomIds!: string[];
  @ApiProperty() severity!: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, nullable: true, description: 'Opaque JSON object, at most 64 KiB (PROVISIONAL technical guard).' }) details?: Record<string, unknown> | null;
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 500 }) notes?: string | null;
  @ApiProperty({ type: [ImageDeclaration], description: 'The photo manifest; the photo count must be within the configured limits (provisional: exactly 1).' }) images!: ImageDeclaration[];
  @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'REPLACE only, and only together with expectedSubmissionVersion (one without the other is 400). Omit both for an initial create.' }) generation?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, description: 'REPLACE only; see generation.' }) expectedSubmissionVersion?: number;
}

/** Image row of the route 1 receipt: no image id exists before finalization. */
export class CreateReplaceReceiptImage {
  @ApiProperty() clientImageId!: string;
  @ApiProperty({ enum: IMAGE_STATUS_DOC }) status!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Always null in this response.' }) imageId!: string | null;
}

/** Route 1 receipt: `expiresAt` is ALWAYS a timestamp (a pending row exists). */
export class CreateReplaceReceipt {
  @ApiProperty({ example: EXAMPLE_CLIENT_ID }) clientId!: string;
  @ApiProperty({ enum: SUBMISSION_STATES_DOC }) state!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) generation!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) submissionVersion!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) manifestVersion!: number;
  @ApiProperty() estateId!: string;
  @ApiProperty() divisionId!: string;
  @ApiProperty({ type: [CreateReplaceReceiptImage] }) images!: CreateReplaceReceiptImage[];
  @ApiProperty({ format: 'date-time', description: 'UTC, never null in this response.' }) expiresAt!: string;
  @ApiProperty() restartAllowed!: boolean;
  @ApiProperty({ type: String, nullable: true, description: 'Always null in this response.' }) observationId!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Always null in this response.' }) revisionId!: string | null;
}

// ---- route 3: upload -------------------------------------------------------------------------------------------

export class UploadResponse {
  @ApiProperty() clientImageId!: string;
  @ApiProperty({ enum: ['validated'] }) status!: string;
  @ApiProperty({ type: 'integer' }) sizeBytes!: number;
  @ApiProperty({ pattern: '^[0-9a-f]{64}$' }) sha256!: string;
  @ApiProperty({ type: 'integer' }) generation!: number;
  @ApiProperty({ type: 'integer' }) manifestVersion!: number;
}

// ---- route 4: finalize -----------------------------------------------------------------------------------------

export class FinalizeBody {
  @ApiProperty({ type: 'integer', minimum: 1 }) generation!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) manifestVersion!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) submissionVersion!: number;
}

export class FinalizeImage {
  @ApiProperty() clientImageId!: string;
  @ApiProperty({ example: 'IMG-000001', description: 'Business id issued by Capture.' }) imageId!: string;
}

export class FinalizeResponse {
  @ApiProperty({ example: 'OBS-000001', description: 'Business id issued by Capture.' }) observationId!: string;
  @ApiProperty({ example: 'OBSR-000001-1' }) revisionId!: string;
  @ApiProperty({ enum: [1] }) revisionNumber!: number;
  @ApiProperty({ enum: ['finalized'] }) state!: string;
  @ApiProperty({ format: 'date-time' }) submittedAt!: string;
  @ApiProperty({ type: [FinalizeImage] }) images!: FinalizeImage[];
}

// ---- route 5: receipt ------------------------------------------------------------------------------------------

export class ReceiptImage {
  @ApiProperty() clientImageId!: string;
  @ApiProperty({ enum: IMAGE_STATUS_DOC }) status!: string;
  @ApiProperty({ type: String, nullable: true, description: 'IMG- business id once finalized, otherwise null.' }) imageId!: string | null;
}

/** Route 5 receipt (every state): `expiresAt` is NULLABLE. */
export class Receipt {
  @ApiProperty({ example: EXAMPLE_CLIENT_ID }) clientId!: string;
  @ApiProperty({ enum: SUBMISSION_STATES_DOC }) state!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) generation!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) submissionVersion!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) manifestVersion!: number;
  @ApiProperty() estateId!: string;
  @ApiProperty() divisionId!: string;
  @ApiProperty({ type: [ReceiptImage] }) images!: ReceiptImage[];
  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'UTC. Null only for a finalized submission whose pending row is gone (no column keeps the expiry). A client must treat it as nullable.' }) expiresAt!: string | null;
  @ApiProperty() restartAllowed!: boolean;
  @ApiProperty({ type: String, nullable: true, example: 'OBS-000001', description: 'Null until finalized.' }) observationId!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'OBSR-000001-1', description: 'Null until finalized.' }) revisionId!: string | null;
}
