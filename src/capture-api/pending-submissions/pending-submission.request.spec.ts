import { randomUUID } from 'node:crypto';
import { CaptureHttpError } from '../../common/errors/error-body';
import {
  DETAILS_MAX_BYTES,
  NOTES_MAX_CHARACTERS,
  isJsonContentType,
  parseCapturedAt,
  parsePutBody,
  requestedPairOfCreate,
} from './pending-submission.request';

const ESTATE = '5b1c3f0a-2d4e-4b6a-8c7d-9e0f1a2b3c4d';
const DIVISION = '6c2d4e1b-3e5f-4c7b-9d8e-0f1a2b3c4d5e';
const SHA = 'a'.repeat(64);

const image = (over: Record<string, unknown> = {}) => ({ clientImageId: randomUUID(), contentType: 'image/x', sizeBytes: 10, sha256: SHA, ...over });
const valid = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  estateId: ESTATE,
  divisionId: DIVISION,
  capturedAt: '2026-12-20T16:41:05+05:30',
  location: { lat: 6.9, lng: 79.8, accuracyMeters: 8.5, source: 'device' },
  catalogVersion: 'c1',
  suspectedDiseaseId: 'd1',
  symptomIds: [],
  severity: 's1',
  images: [image()],
  ...over,
});

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof CaptureHttpError ? error.code : 'not a CaptureHttpError';
  }
  return undefined;
};

describe('parsePutBody (DTOs draft 6: create or replace)', () => {
  it('both version fields absent is an initial create, both present is a replace', () => {
    expect(parsePutBody(valid()).kind).toBe('create');
    const replace = parsePutBody(valid({ generation: 2, expectedSubmissionVersion: 3 }));
    expect(replace).toMatchObject({ kind: 'replace', generation: 2, expectedSubmissionVersion: 3 });
  });

  it('only one of them is 400 request_malformed (neither a create nor a replace)', () => {
    expect(codeOf(() => parsePutBody(valid({ generation: 1 })))).toBe('request_malformed');
    expect(codeOf(() => parsePutBody(valid({ expectedSubmissionVersion: 1 })))).toBe('request_malformed');
  });

  it.each([null, [], 'x', 7, undefined])('a body that is not an object (%p) is 400', (body) => {
    expect(codeOf(() => parsePutBody(body))).toBe('request_malformed');
  });

  it('an unknown field, at any level, is 400 request_malformed', () => {
    expect(codeOf(() => parsePutBody(valid({ extra: 1 })))).toBe('request_malformed');
    expect(codeOf(() => parsePutBody(valid({ location: { lat: 1, lng: 1, accuracyMeters: 1, source: 'device', alt: 1 } })))).toBe('request_malformed');
    expect(codeOf(() => parsePutBody(valid({ images: [image({ extra: true })] })))).toBe('request_malformed');
  });

  it('normalizes the pair to lowercase and reads the device offset', () => {
    const parsed = parsePutBody(valid({ estateId: ESTATE.toUpperCase(), capturedAt: '2026-12-20T16:41:05.5-03:30' }));
    expect(parsed.pair).toEqual({ estateId: ESTATE, divisionId: DIVISION });
    expect(parsed.metadata.capturedAtUtcOffsetMinutes).toBe(-210);
  });

  describe('field rules (422 validation_failed)', () => {
    const dup = image();
    const cases: Array<[string, Record<string, unknown> | string[]]> = [
      ['missing capturedAt', ['capturedAt']],
      ['missing location', ['location']],
      ['missing catalogVersion', ['catalogVersion']],
      ['missing suspectedDiseaseId', ['suspectedDiseaseId']],
      ['missing symptomIds', ['symptomIds']],
      ['missing severity', ['severity']],
      ['missing images', ['images']],
      ['empty catalogVersion', { catalogVersion: '' }],
      ['symptomIds not an array', { symptomIds: 'x' }],
      ['a symptom id that is empty', { symptomIds: [''] }],
      ['location not an object', { location: 'here' }],
      ['latitude above 90', { location: { lat: 90.1, lng: 0, accuracyMeters: 0, source: 'device' } }],
      ['longitude below -180', { location: { lat: 0, lng: -180.1, accuracyMeters: 0, source: 'device' } }],
      ['latitude as a string', { location: { lat: '1', lng: 0, accuracyMeters: 0, source: 'device' } }],
      ['negative accuracy', { location: { lat: 0, lng: 0, accuracyMeters: -0.1, source: 'device' } }],
      ['source other than device', { location: { lat: 0, lng: 0, accuracyMeters: 0, source: 'gps' } }],
      ['capturedAt without an offset', { capturedAt: '2026-12-20T16:41:05' }],
      ['capturedAt date only', { capturedAt: '2026-12-20' }],
      ['capturedAt on 31 February', { capturedAt: '2026-02-31T10:00:00Z' }],
      ['capturedAt hour 24', { capturedAt: '2026-12-20T24:00:00Z' }],
      ['capturedAt with an offset beyond 14 hours', { capturedAt: '2026-12-20T10:00:00+14:30' }],
      ['capturedAt that is a number', { capturedAt: 1766000000 }],
      ['notes over the limit', { notes: 'n'.repeat(NOTES_MAX_CHARACTERS + 1) }],
      ['notes that are a number', { notes: 5 }],
      ['details that are an array', { details: [] }],
      ['details over 64 KiB', { details: { blob: 'x'.repeat(DETAILS_MAX_BYTES) } }],
      ['a NUL in a string', { severity: 'a\u0000' }],
      ['a NUL in a details key', { details: { 'a\u0000': 1 } }],
      ['estateId that is a number', { estateId: 5 }],
      ['images not an array', { images: {} }],
      ['an image sha256 that is short', { images: [image({ sha256: 'ab' })] }],
      ['an image sha256 in upper case', { images: [image({ sha256: SHA.toUpperCase() })] }],
      ['an image size of zero', { images: [image({ sizeBytes: 0 })] }],
      ['an image size that is a float', { images: [image({ sizeBytes: 1.5 })] }],
      ['an image contentType that is empty', { images: [image({ contentType: '' })] }],
      ['an image that is not an object', { images: ['x'] }],
      ['duplicate clientImageId values', { images: [dup, { ...dup }] }],
      ['generation 0', { generation: 0, expectedSubmissionVersion: 1 }],
      ['expectedSubmissionVersion 1.5', { generation: 1, expectedSubmissionVersion: 1.5 }],
      ['generation as a string', { generation: '1', expectedSubmissionVersion: 1 }],
    ];
    it.each(cases)('%s', (_label, change) => {
      const body = valid();
      if (Array.isArray(change)) for (const name of change) delete body[name];
      else Object.assign(body, change);
      expect(codeOf(() => parsePutBody(body))).toBe('validation_failed');
    });
  });

  it('bad id formats are 400 request_malformed: a clientImageId that is not a UUID v4, a scope id that is not a UUID', () => {
    expect(codeOf(() => parsePutBody(valid({ images: [image({ clientImageId: 'abc' })] })))).toBe('request_malformed');
    expect(codeOf(() => parsePutBody(valid({ estateId: 'EST-000001' })))).toBe('request_malformed');
    expect(codeOf(() => parsePutBody(valid({ divisionId: 'x' })))).toBe('request_malformed');
  });

  it('accepts what the documents allow: no images is a COUNT matter (rule 12), notes of exactly 500 characters, null optional fields', () => {
    expect(parsePutBody(valid({ images: [] })).images).toEqual([]);
    expect(parsePutBody(valid({ notes: 'é'.repeat(500) })).metadata.notes).toHaveLength(500);
    expect(parsePutBody(valid({ details: null, notes: null })).metadata).toMatchObject({ details: null, notes: null });
  });

  it('keeps what no document limits: any non-empty contentType, any positive size, any catalogue value', () => {
    const big = image({ contentType: 'application/x-anything', sizeBytes: 9_000_000_000 });
    expect(parsePutBody(valid({ images: [big], severity: 'anything-at-all' })).images[0]).toEqual(big);
  });
});

describe('parseCapturedAt', () => {
  it.each([
    ['2026-12-20T16:41:05Z', 0],
    ['2026-12-20T16:41:05+05:30', 330],
    ['2026-12-20T16:41:05-14:00', -840],
    ['2026-12-20T16:41:05.123456789+14:00', 840],
    ['2028-02-29T00:00:00Z', 0],
  ])('%s has offset %i minutes', (value, offset) => {
    expect(parseCapturedAt(value).offsetMinutes).toBe(offset);
  });
  it.each(['2027-02-29T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-20T16:41:05+05:60', '2026-12-20 16:41:05Z', ''])('%p is refused', (value) => {
    expect(codeOf(() => parseCapturedAt(value))).toBe('validation_failed');
  });
});

describe('requestedPairOfCreate (minimal validity before authorization, rule 2)', () => {
  const request = (body: unknown, contentType: string | undefined = 'application/json') => ({ body, headers: { 'content-type': contentType } });

  it('returns the requested pair, lowercase, of a create-shaped body', () => {
    expect(requestedPairOfCreate(request({ estateId: ESTATE.toUpperCase(), divisionId: DIVISION }))).toEqual({ estateId: ESTATE, divisionId: DIVISION });
  });
  it('returns nothing for a replace-shaped body (an unknown clientId is 404 with no evaluator call, ID-03)', () => {
    expect(requestedPairOfCreate(request({ estateId: ESTATE, divisionId: DIVISION, generation: 1, expectedSubmissionVersion: 1 }))).toBeUndefined();
    expect(requestedPairOfCreate(request({ generation: 1 }))).toBeUndefined();
  });
  it('a create-shaped body without a structurally valid pair is 400, before anything is known about any record', () => {
    expect(codeOf(() => requestedPairOfCreate(request({})))).toBe('request_malformed');
    expect(codeOf(() => requestedPairOfCreate(request({ estateId: 'EST-1', divisionId: DIVISION })))).toBe('request_malformed');
    expect(codeOf(() => requestedPairOfCreate(request('text')))).toBe('request_malformed');
  });
  it('a body that is not JSON is 415', () => {
    expect(codeOf(() => requestedPairOfCreate(request({}, 'text/plain')))).toBe('unsupported_media_type');
    expect(codeOf(() => requestedPairOfCreate({ body: {}, headers: {} }))).toBe('unsupported_media_type');
  });
});

describe('isJsonContentType', () => {
  it.each(['application/json', 'Application/JSON', 'application/json; charset=utf-8', ' application/json ;charset=UTF-8'])('%p', (v) => {
    expect(isJsonContentType(v)).toBe(true);
  });
  it.each([undefined, '', 'text/plain', 'application/jsonp', 'application/json-patch+json', 'multipart/form-data'])('%p is refused', (v) => {
    expect(isJsonContentType(v)).toBe(false);
  });
});
