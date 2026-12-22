import { FingerprintError, canonicalJson, computeFingerprint, type FingerprintInput } from './fingerprint';

const base: FingerprintInput = {
  operation: 'replace',
  clientId: '3f2504e0-4f89-4d3a-9a0c-0305e82c3301',
  generation: 1,
  body: { notes: 'a', severity: 'x', symptomIds: ['s1', 's2'] },
};

describe('canonicalJson', () => {
  it('sorts keys at every depth and emits no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  });

  it('does not depend on the insertion order of keys', () => {
    expect(canonicalJson({ a: 1, b: 2, c: 3 })).toBe(canonicalJson({ c: 3, a: 1, b: 2 }));
  });

  it('keeps array order (it is meaningful)', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it.each([
    [0, '0'],
    [-0, '0'],
    [1, '1'],
    [1.5, '1.5'],
    [1e21, '1e+21'],
    [0.1 + 0.2, '0.30000000000000004'],
    [Number.MAX_SAFE_INTEGER, '9007199254740991'],
  ])('formats the number %p as %s (JSON, shortest round trip, no negative zero)', (value, text) => {
    expect(canonicalJson(value)).toBe(text);
  });

  it.each([NaN, Infinity, -Infinity])('refuses the non-finite number %p', (value) => {
    expect(() => canonicalJson(value)).toThrow(FingerprintError);
  });

  it('is byte exact for Unicode: no normalization, escapes as JSON', () => {
    const composed = '\u00e9';
    const decomposed = 'e\u0301';
    expect(canonicalJson(composed)).not.toBe(canonicalJson(decomposed));
    expect(canonicalJson('සිංහල தமிழ் 🌱')).toBe('"සිංහල தமிழ் 🌱"');
    expect(canonicalJson('line\nbreak "q" \\')).toBe('"line\\nbreak \\"q\\" \\\\"');
  });

  it('keys are sorted by UTF-16 code unit, whatever the locale', () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3, '\u00e9': 4 })).toBe('{"B":2,"a":3,"b":1,"\u00e9":4}');
  });

  it('treats an undefined property as absent and null as a value: missing and null differ', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ a: 1, b: null })).toBe('{"a":1,"b":null}');
    expect(canonicalJson({ a: 1, b: null })).not.toBe(canonicalJson({ a: 1 }));
  });

  it.each([
    ['undefined in an array', [1, undefined]],
    ['a function', () => 1],
    ['a bigint', BigInt(1)],
    ['a symbol', Symbol('x')],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
  ])('refuses %s', (_label, value) => {
    expect(() => canonicalJson(value)).toThrow(FingerprintError);
  });
});

describe('computeFingerprint', () => {
  it('is 64 lowercase hexadecimal characters and deterministic', () => {
    const a = computeFingerprint(base);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(computeFingerprint({ ...base })).toBe(a);
  });

  it('ignores the order of keys in the body', () => {
    expect(computeFingerprint({ ...base, body: { symptomIds: ['s1', 's2'], severity: 'x', notes: 'a' } })).toBe(computeFingerprint(base));
  });

  it.each<[string, Partial<FingerprintInput>]>([
    ['the operation', { operation: 'restart' }],
    ['the clientId', { clientId: '9b2f6c1e-7d4a-4e5b-8c3d-1a2b3c4d5e6f' }],
    ['the clientImageId', { clientImageId: '6ba7b810-9dad-41d1-80b4-00c04fd430c8' }],
    ['X-Generation', { generation: 2 }],
    ['X-Manifest-Version', { manifestVersion: 1 }],
    ['the body', { body: { notes: 'b', severity: 'x', symptomIds: ['s1', 's2'] } }],
    ['a body member that is null instead of missing', { body: { notes: 'a', severity: 'x', symptomIds: ['s1', 's2'], details: null } }],
  ])('changes with %s', (_label, change) => {
    expect(computeFingerprint({ ...base, ...change })).not.toBe(computeFingerprint(base));
  });

  it('an absent header and a header with a value differ; an absent generation is stable', () => {
    const { generation: _g, ...without } = base;
    expect(computeFingerprint(without)).not.toBe(computeFingerprint(base));
    expect(computeFingerprint(without)).toBe(computeFingerprint({ ...without, generation: undefined }));
  });

  it('an upload hashes its declaration (content type, size, SHA-256), not a body', () => {
    const upload = { contentType: 'image/jpeg', sizeBytes: 1843200, sha256: 'a'.repeat(64) };
    const input: FingerprintInput = { operation: 'upload', clientId: base.clientId, clientImageId: '6ba7b810-9dad-41d1-80b4-00c04fd430c8', generation: 1, manifestVersion: 1, upload };
    const a = computeFingerprint(input);
    expect(computeFingerprint({ ...input, upload: { ...upload, sizeBytes: 1 } })).not.toBe(a);
    expect(computeFingerprint({ ...input, upload: { ...upload, contentType: 'image/png' } })).not.toBe(a);
    expect(computeFingerprint({ ...input, upload: { ...upload, sha256: 'b'.repeat(64) } })).not.toBe(a);
    expect(() => computeFingerprint({ ...input, body: {} })).toThrow(FingerprintError);
    expect(() => computeFingerprint({ ...input, upload: undefined })).toThrow(FingerprintError);
    expect(() => computeFingerprint({ ...base, upload })).toThrow(FingerprintError);
  });

  it('a body that is an empty object differs from no body (which is refused)', () => {
    expect(() => computeFingerprint({ ...base, body: undefined })).toThrow(FingerprintError);
    expect(computeFingerprint({ ...base, body: {} })).toMatch(/^[0-9a-f]{64}$/);
  });
});
