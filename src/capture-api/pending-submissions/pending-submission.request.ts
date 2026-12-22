import { CaptureHttpError } from '../../common/errors/error-body';
import type { ManifestImage, ScopePair, SubmissionMetadata } from '../persistence/repositories/ports';

/**
 * Body shape of PUT /pending-submissions/{clientId} (DTOs draft 6, "Create or replace"): types and presence only.
 * Every limit below is either named by a document or is a range the merged B1 schema already enforces (named in
 * the comment), so a body the database would refuse is answered 422 here instead of failing as a 500. Nothing else
 * is invented: no catalogue values, no content-type allow-list, no photo size limit, no "future" limit for
 * `capturedAt` (the documents name none; see docs/CAPTURE_B2_5_CREATE_REPLACE.md).
 *
 * Classification (DTOs draft 6, error matrix): 400 `request_malformed` for what is not the contract at all (not an
 * object, an unknown field, a bad id format, only one of the two replace fields); 422 `validation_failed` for a
 * field that is missing, has the wrong type or breaks its rule.
 */

/** DTOs: "Optional, up to 500 characters". The schema CHECK is char_length(notes) <= 500. */
export const NOTES_MAX_CHARACTERS = 500;
/** B1.3 `pending_submissions_details_size_ck`: 64 KiB, a PROVISIONAL technical guard (no size is defined anywhere). */
export const DETAILS_MAX_BYTES = 65_536;
/** B1 schema: latitude -90..90, longitude -180..180, accuracy >= 0, device offset -840..840 minutes. */
export const LATITUDE_RANGE = [-90, 90] as const;
export const LONGITUDE_RANGE = [-180, 180] as const;
export const UTC_OFFSET_MINUTES_RANGE = [-840, 840] as const;

/** ID-14 (provisional, ONE place): the schema stores estate and division ids as uuid, so a scope id is a UUID. */
const SCOPE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isStructurallyValidScopeId = (value: unknown): value is string =>
  typeof value === 'string' && SCOPE_ID.test(value);

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** B1: pending_images.sha256 is 64 lowercase hex. */
const SHA256 = /^[0-9a-f]{64}$/;
const CAPTURED_AT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

const BODY_KEYS = new Set([
  'estateId', 'divisionId', 'capturedAt', 'location', 'catalogVersion', 'suspectedDiseaseId', 'symptomIds',
  'severity', 'details', 'notes', 'images', 'generation', 'expectedSubmissionVersion',
]);
const LOCATION_KEYS = new Set(['lat', 'lng', 'accuracyMeters', 'source']);
const IMAGE_KEYS = new Set(['clientImageId', 'contentType', 'sizeBytes', 'sha256']);

export interface ParsedPut {
  /** Told apart by the two version fields: both absent is an initial create, both present is a replace. */
  kind: 'create' | 'replace';
  /** The requested pair, lowercase. */
  pair: ScopePair;
  metadata: SubmissionMetadata;
  images: ManifestImage[];
  generation?: number;
  expectedSubmissionVersion?: number;
}

const malformed = () => new CaptureHttpError('request_malformed');
const invalid = () => new CaptureHttpError('validation_failed');

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** PostgreSQL text and jsonb refuse U+0000. */
const hasNul = (value: unknown): boolean => {
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some(hasNul);
  if (isPlainObject(value)) return Object.entries(value).some(([k, v]) => k.includes('\u0000') || hasNul(v));
  return false;
};

const text = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0 || hasNul(value)) throw invalid();
  return value;
};

const positiveInteger = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid();
  return value;
};

const inRange = (value: unknown, [low, high]: readonly [number, number]): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) throw invalid();
  return value;
};

/** Offset in minutes east of UTC of an ISO 8601 timestamp with an explicit offset; a bad calendar date is refused. */
export function parseCapturedAt(value: unknown): { offsetMinutes: number } {
  if (typeof value !== 'string') throw invalid();
  const m = CAPTURED_AT.exec(value);
  if (!m) throw invalid();
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) throw invalid();
  let offsetMinutes = 0;
  if (m[7] !== 'Z') {
    const sign = m[7].startsWith('-') ? -1 : 1;
    const offsetHours = Number(m[8]);
    const offsetMins = Number(m[9]);
    if (offsetMins > 59) throw invalid();
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }
  if (offsetMinutes < UTC_OFFSET_MINUTES_RANGE[0] || offsetMinutes > UTC_OFFSET_MINUTES_RANGE[1]) throw invalid();
  return { offsetMinutes };
}

function parseLocation(value: unknown) {
  if (!isPlainObject(value)) throw invalid();
  if (Object.keys(value).some((k) => !LOCATION_KEYS.has(k))) throw malformed();
  const accuracy = value.accuracyMeters;
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0) throw invalid();
  if (value.source !== 'device') throw invalid(); // DTOs: `source` = `device` in P0
  return {
    latitude: inRange(value.lat, LATITUDE_RANGE),
    longitude: inRange(value.lng, LONGITUDE_RANGE),
    locationAccuracyMeters: accuracy,
  };
}

function parseImages(value: unknown): ManifestImage[] {
  if (!Array.isArray(value)) throw invalid();
  const images = value.map((item): ManifestImage => {
    if (!isPlainObject(item)) throw invalid();
    if (Object.keys(item).some((k) => !IMAGE_KEYS.has(k))) throw malformed();
    if (typeof item.clientImageId !== 'string') throw invalid();
    if (!UUID_V4.test(item.clientImageId)) throw malformed(); // bad id format
    if (typeof item.sha256 !== 'string' || !SHA256.test(item.sha256)) throw invalid();
    return {
      clientImageId: item.clientImageId,
      contentType: text(item.contentType),
      sizeBytes: positiveInteger(item.sizeBytes),
      sha256: item.sha256,
    };
  });
  // ruling 3: duplicate clientImageId values answer 422 validation_failed
  if (new Set(images.map((i) => i.clientImageId)).size !== images.length) throw invalid();
  return images;
}

/** Parses and validates the request body. Throws CaptureHttpError (400 or 422); never returns a half-valid body. */
export function parsePutBody(body: unknown): ParsedPut {
  if (!isPlainObject(body)) throw malformed();
  if (Object.keys(body).some((k) => !BODY_KEYS.has(k))) throw malformed();

  const hasGeneration = Object.hasOwn(body, 'generation');
  const hasVersion = Object.hasOwn(body, 'expectedSubmissionVersion');
  if (hasGeneration !== hasVersion) throw malformed(); // neither a create nor a replace

  if (typeof body.estateId !== 'string' || typeof body.divisionId !== 'string') throw invalid();
  if (!isStructurallyValidScopeId(body.estateId) || !isStructurallyValidScopeId(body.divisionId)) throw malformed();

  const { offsetMinutes } = parseCapturedAt(body.capturedAt);
  const location = parseLocation(body.location);

  if (!Array.isArray(body.symptomIds)) throw invalid();
  const symptomIds = body.symptomIds.map(text);

  let details: Record<string, unknown> | null = null;
  if (body.details !== undefined && body.details !== null) {
    if (!isPlainObject(body.details) || hasNul(body.details)) throw invalid();
    if (Buffer.byteLength(JSON.stringify(body.details), 'utf8') > DETAILS_MAX_BYTES) throw invalid();
    details = body.details;
  }
  let notes: string | null = null;
  if (body.notes !== undefined && body.notes !== null) {
    if (typeof body.notes !== 'string' || hasNul(body.notes) || Array.from(body.notes).length > NOTES_MAX_CHARACTERS) throw invalid();
    notes = body.notes;
  }

  const parsed: ParsedPut = {
    kind: hasGeneration ? 'replace' : 'create',
    pair: { estateId: body.estateId.toLowerCase(), divisionId: body.divisionId.toLowerCase() },
    metadata: {
      capturedAt: body.capturedAt as string,
      capturedAtUtcOffsetMinutes: offsetMinutes,
      ...location,
      locationSource: 'device',
      catalogVersion: text(body.catalogVersion),
      suspectedDiseaseId: text(body.suspectedDiseaseId),
      severity: text(body.severity),
      symptomIds,
      details,
      notes,
    },
    images: parseImages(body.images),
  };
  if (hasGeneration) {
    parsed.generation = positiveInteger(body.generation);
    parsed.expectedSubmissionVersion = positiveInteger(body.expectedSubmissionVersion);
  }
  return parsed;
}

/** `Content-Type: application/json`, parameters (charset) allowed. Anything else is 415. */
export const isJsonContentType = (header: string | undefined): boolean =>
  typeof header === 'string' && /^application\/json\s*(;.*)?$/i.test(header.trim());

/**
 * The minimal, synchronous extraction of the requested pair for the pipeline guard (rule 2): only for an initial
 * create (no `generation`, no `expectedSubmissionVersion`) of a clientId with no stored pair. Returns undefined for
 * a body that is shaped as a replace: a write other than an initial create for an unknown clientId answers
 * 404 not_found with no evaluator call (ID-03). A create-shaped body whose pair is missing or not structurally
 * valid is 400 `request_malformed`, and a body that is not JSON is 415, before anything about any record is known.
 */
export function requestedPairOfCreate(request: {
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
}): ScopePair | undefined {
  const contentType = request.headers['content-type'];
  if (!isJsonContentType(Array.isArray(contentType) ? contentType[0] : contentType)) {
    throw new CaptureHttpError('unsupported_media_type');
  }
  const body = request.body;
  if (!isPlainObject(body)) throw malformed();
  if (Object.hasOwn(body, 'generation') || Object.hasOwn(body, 'expectedSubmissionVersion')) return undefined;
  if (!isStructurallyValidScopeId(body.estateId) || !isStructurallyValidScopeId(body.divisionId)) throw malformed();
  return { estateId: body.estateId.toLowerCase(), divisionId: body.divisionId.toLowerCase() };
}
