import {
  BUSINESS_ID_SEQUENCE_WIDTH,
  CAPTURE_OWNED_PREFIXES,
  FOREIGN_ID_MAX_LENGTH,
  ID_PREFIXES,
  IDEMPOTENCY_RETENTION_DAYS,
  canonicalJson,
  decideIdempotency,
  formatBusinessId,
  isBusinessId,
  isCaptureOwnedPrefix,
  isForeignPrefix,
  isIdPrefix,
  isSafeForeignId,
  isLocalId,
  newInternalId,
  obsrId,
  parseBusinessId,
  parseObsrId,
  requestFingerprint,
  validateIdempotencyKey,
} from './index';

describe('prefixes', () => {
  it('lists owned prefixes first, then foreign ones (15 in total)', () => {
    expect([...ID_PREFIXES]).toEqual([
      'OBS',
      'OBSR',
      'IMG',
      'ASG',
      'REV',
      'COR',
      'REF',
      'CASE',
      'DIV',
      'EST',
      'USR',
      'DIS',
      'DEV',
      'SYM',
      'DIAG',
    ]);
  });
  it('Capture owns only OBS, OBSR, IMG', () => {
    expect([...CAPTURE_OWNED_PREFIXES]).toEqual(['OBS', 'OBSR', 'IMG']);
  });
  it('DEV, SYM and DIAG are foreign, never owned', () => {
    for (const prefix of ['DEV', 'SYM', 'DIAG']) {
      expect(isForeignPrefix(prefix)).toBe(true);
      expect(isCaptureOwnedPrefix(prefix)).toBe(false);
      expect(isIdPrefix(prefix)).toBe(true);
    }
  });
  it('owned and foreign sets do not overlap', () => {
    for (const prefix of CAPTURE_OWNED_PREFIXES) {
      expect(isForeignPrefix(prefix)).toBe(false);
    }
    expect(new Set(ID_PREFIXES).size).toBe(ID_PREFIXES.length);
  });
  it('isIdPrefix', () => {
    expect(isIdPrefix('OBS')).toBe(true);
    expect(isIdPrefix('obs')).toBe(false);
    expect(isIdPrefix('XYZ')).toBe(false);
    expect(isIdPrefix(5)).toBe(false);
  });
});

describe('foreign ids are opaque', () => {
  it.each([
    'DEV-000001',
    'usr-abc',
    'SYM-12',
    'DIAG-3-rev2',
    'a',
    'A'.repeat(64),
  ])('accepts %p', (value) => {
    expect(isSafeForeignId(value)).toBe(true);
  });
  it.each([
    '',
    'A'.repeat(65),
    'DEV 1',
    ' DEV-1',
    'DEV-1\n',
    'DEV/1',
    'DEV\\1',
    '../x',
    'DEV_1',
    'DEV.1',
    'DEV\u00e9-1',
    '\uff24\uff25\uff36-1',
    '\u{1F600}',
  ])('rejects %p', (value) => {
    expect(isSafeForeignId(value)).toBe(false);
  });
  it('rejects non-strings', () => {
    expect(isSafeForeignId(undefined)).toBe(false);
    expect(isSafeForeignId(null)).toBe(false);
    expect(isSafeForeignId(12)).toBe(false);
    expect(isSafeForeignId({})).toBe(false);
  });
  it('does not enforce prefix, width or revision pattern', () => {
    expect(isSafeForeignId('anything-at-all-123')).toBe(true);
    expect(FOREIGN_ID_MAX_LENGTH).toBe(64);
  });
});

describe('formatBusinessId', () => {
  it('pads to the width', () => {
    expect(BUSINESS_ID_SEQUENCE_WIDTH).toBe(6);
    expect(formatBusinessId('OBS', 1)).toBe('OBS-000001');
    expect(formatBusinessId('IMG', 123)).toBe('IMG-000123');
  });
  it('does not truncate numbers wider than the width', () => {
    expect(formatBusinessId('OBS', 1234567)).toBe('OBS-1234567');
    expect(formatBusinessId('OBS', Number.MAX_SAFE_INTEGER)).toBe(
      `OBS-${Number.MAX_SAFE_INTEGER}`,
    );
  });
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1e300])(
    'rejects sequence %p',
    (n) => {
      expect(() => formatBusinessId('OBS', n)).toThrow(RangeError);
    },
  );
  it('rejects non-number sequence and unknown prefix', () => {
    expect(() => formatBusinessId('OBS', '5' as unknown as number)).toThrow();
    expect(() => formatBusinessId('NOPE' as never, 1)).toThrow(RangeError);
  });
  it.each(['DEV', 'SYM', 'DIAG', 'USR', 'REV'])(
    'cannot generate the foreign prefix %s',
    (prefix) => {
      expect(() => formatBusinessId(prefix as never, 1)).toThrow(RangeError);
    },
  );
});

describe('parseBusinessId', () => {
  it('round-trips', () => {
    expect(parseBusinessId('OBS-000123')).toEqual({
      ok: true,
      prefix: 'OBS',
      sequence: 123,
    });
    expect(parseBusinessId(formatBusinessId('OBSR', 99999999))).toEqual({
      ok: true,
      prefix: 'OBSR',
      sequence: 99999999,
    });
  });
  it.each([
    [42, 'not_a_string'],
    [undefined, 'not_a_string'],
    ['', 'bad_format'],
    ['OBS000123', 'bad_format'],
    ['obs-000123', 'bad_format'],
    ['OBS-12a', 'bad_format'],
    ['OBS-000123 ', 'bad_format'],
    ['OBS--1', 'bad_format'],
    ['OBS-1.5', 'bad_format'],
    ['XYZ-000123', 'unknown_prefix'],
    ['DEV-000123', 'foreign_prefix'],
    ['SYM-000123', 'foreign_prefix'],
    ['DIAG-000123', 'foreign_prefix'],
    ['OBS-000000', 'bad_sequence'],
    ['OBS-0001', 'bad_sequence'],
    ['OBS-0000001', 'bad_sequence'],
    ['OBS-99999999999999999999', 'bad_sequence'],
  ])('fails on %p with %s', (value, reason) => {
    expect(parseBusinessId(value)).toEqual({ ok: false, reason });
  });
});

describe('isBusinessId', () => {
  it('checks validity and optional prefix', () => {
    expect(isBusinessId('OBS-000001')).toBe(true);
    expect(isBusinessId('OBS-000001', 'OBS')).toBe(true);
    expect(isBusinessId('OBS-000001', 'IMG')).toBe(false);
    expect(isBusinessId('nope')).toBe(false);
    expect(isBusinessId(null)).toBe(false);
  });
});

describe('obsrId / parseObsrId', () => {
  it('derives from the observation id', () => {
    expect(obsrId('OBS-000123', 2)).toBe('OBSR-000123-2');
    expect(obsrId('OBS-000001', 1)).toBe('OBSR-000001-1');
    expect(obsrId('OBS-1234567', 10)).toBe('OBSR-1234567-10');
  });
  it('rejects bad observation ids', () => {
    expect(() => obsrId('IMG-000123', 1)).toThrow(RangeError);
    expect(() => obsrId('OBSR-000123', 1)).toThrow(RangeError);
    expect(() => obsrId('garbage', 1)).toThrow(RangeError);
  });
  it.each([0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects version %p',
    (v) => {
      expect(() => obsrId('OBS-000123', v)).toThrow(RangeError);
    },
  );
  it('parses back to observation id and version', () => {
    expect(parseObsrId('OBSR-000123-2')).toEqual({
      ok: true,
      observationId: 'OBS-000123',
      version: 2,
    });
    const id = obsrId('OBS-777777', 31);
    expect(parseObsrId(id)).toEqual({
      ok: true,
      observationId: 'OBS-777777',
      version: 31,
    });
  });
  it.each([
    [5, 'not_a_string'],
    ['OBSR-000123', 'bad_format'],
    ['OBSR-000123-', 'bad_format'],
    ['OBS-000123-2', 'bad_format'],
    ['OBSR-000123-2-3', 'bad_format'],
    ['OBSR-0001-2', 'bad_observation'],
    ['OBSR-000000-2', 'bad_observation'],
    ['OBSR-000123-0', 'bad_version'],
    ['OBSR-000123-02', 'bad_version'],
    ['OBSR-000123-99999999999999999999', 'bad_version'],
  ])('fails on %p with %s', (value, reason) => {
    expect(parseObsrId(value)).toEqual({ ok: false, reason });
  });
});

describe('internal and local ids', () => {
  it('newInternalId is a unique UUID v4', () => {
    const v4 =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const ids = new Set(Array.from({ length: 1000 }, () => newInternalId()));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(v4);
  });
  it('isLocalId accepts v4 only', () => {
    expect(isLocalId(newInternalId())).toBe(true);
    expect(isLocalId('3F2504E0-4F89-4D3A-9A0C-0305E82C3301')).toBe(true);
  });
  it.each([
    '',
    'not-a-uuid',
    '123e4567-e89b-12d3-a456-426614174000', // v1
    '018f3b1e-7c3a-7a00-8000-000000000000', // v7
    '00000000-0000-0000-0000-000000000000', // nil
    '3f2504e0-4f89-4d3a-ca0c-0305e82c3301', // bad variant
    '3f2504e04f894d3a9a0c0305e82c3301', // no hyphens
    '3f2504e0-4f89-4d3a-9a0c-0305e82c3301x',
    ' 3f2504e0-4f89-4d3a-9a0c-0305e82c3301',
    'OBS-000001',
  ])('rejects %p', (v) => {
    expect(isLocalId(v)).toBe(false);
  });
  it('rejects non-strings', () => {
    expect(isLocalId(undefined)).toBe(false);
    expect(isLocalId(null)).toBe(false);
    expect(isLocalId(123)).toBe(false);
  });
});

describe('validateIdempotencyKey', () => {
  it('accepts valid keys at the length limits', () => {
    expect(validateIdempotencyKey('a'.repeat(16))).toBe(true);
    expect(validateIdempotencyKey('A-b_9'.repeat(25) + 'abc')).toBe(true); // 128
    expect(validateIdempotencyKey(newInternalId())).toBe(true);
  });
  it.each([
    'a'.repeat(15),
    'a'.repeat(129),
    '',
    'a'.repeat(15) + ' ',
    'a'.repeat(15) + '.',
    'a'.repeat(15) + '/',
    'a'.repeat(15) + 'é',
    'a'.repeat(15) + '\n',
  ])('rejects %p', (k) => {
    expect(validateIdempotencyKey(k)).toBe(false);
  });
  it('rejects non-strings', () => {
    expect(validateIdempotencyKey(undefined)).toBe(false);
    expect(validateIdempotencyKey(1234567890123456)).toBe(false);
  });
});

describe('canonical JSON and fingerprint', () => {
  it('ignores key order at every level', () => {
    const a = { b: 1, a: { d: [1, 2], c: null } };
    const b = { a: { c: null, d: [1, 2] }, b: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"c":null,"d":[1,2]},"b":1}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(requestFingerprint(a)).toBe(requestFingerprint(b));
  });
  it('keeps array order significant', () => {
    expect(requestFingerprint([1, 2])).not.toBe(requestFingerprint([2, 1]));
  });
  it('different payloads give different fingerprints', () => {
    expect(requestFingerprint({ a: 1 })).not.toBe(requestFingerprint({ a: 2 }));
    expect(requestFingerprint({ a: 1 })).not.toBe(
      requestFingerprint({ a: '1' }),
    );
  });
  it('is sha256 hex and stable', () => {
    const fp = requestFingerprint({ a: 1 });
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(fp).toBe(requestFingerprint({ a: 1 }));
  });
  it('omits undefined object values and handles primitives and dates', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson('x')).toBe('"x"');
    expect(canonicalJson(new Date(0))).toBe('"1970-01-01T00:00:00.000Z"');
  });
});

describe('decideIdempotency', () => {
  const fp = requestFingerprint({ a: 1 });
  const other = requestFingerprint({ a: 2 });

  it('retention is 14 days', () => {
    expect(IDEMPOTENCY_RETENTION_DAYS).toBe(14);
  });
  it('executes when there is no record', () => {
    expect(decideIdempotency(undefined, fp)).toEqual({ action: 'execute' });
  });
  it('replays same key, same payload, completed', () => {
    expect(
      decideIdempotency({ fingerprint: fp, status: 'completed' }, fp),
    ).toEqual({ action: 'replay' });
  });
  it('rejects same key, different payload (422)', () => {
    const expected = {
      action: 'reject_key_reused',
      httpStatus: 422,
      code: 'idempotency_key_reused',
    };
    expect(
      decideIdempotency({ fingerprint: fp, status: 'completed' }, other),
    ).toEqual(expected);
    expect(
      decideIdempotency({ fingerprint: fp, status: 'in_progress' }, other),
    ).toEqual(expected);
  });
  it('rejects an in-progress duplicate (409)', () => {
    expect(
      decideIdempotency({ fingerprint: fp, status: 'in_progress' }, fp),
    ).toEqual({
      action: 'reject_in_progress',
      httpStatus: 409,
      code: 'request_in_progress',
    });
  });
});
