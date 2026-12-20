import { createHash } from 'node:crypto';
import {
  computeRequestFingerprint,
  type FingerprintInput,
  isCanonicalUuid,
  validateIdempotencyKey,
} from './index';

const V4 = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301';
const V7 = '018f3b1e-7c3a-7a00-8000-000000000000';

describe('isCanonicalUuid', () => {
  it.each([V4, V7])('accepts %s', (value) => {
    expect(isCanonicalUuid(value)).toBe(true);
  });

  it.each([
    ['uppercase', V4.toUpperCase()],
    ['one uppercase letter', V4.replace('f', 'F')],
    ['version 1', '123e4567-e89b-12d3-a456-426614174000'],
    ['version 5', '3f2504e0-4f89-5d3a-9a0c-0305e82c3301'],
    ['nil', '00000000-0000-0000-0000-000000000000'],
    ['bad variant', '3f2504e0-4f89-4d3a-ca0c-0305e82c3301'],
    ['no hyphens', V4.replaceAll('-', '')],
    ['braces', `{${V4}}`],
    ['urn', `urn:uuid:${V4}`],
    ['leading space', ` ${V4}`],
    ['trailing newline', `${V4}\n`],
    ['too long', `${V4}0`],
    ['empty', ''],
    ['undefined', undefined],
    ['null', null],
    ['number', 4],
    ['array', [V4]],
  ])('rejects %s', (_label, value) => {
    expect(isCanonicalUuid(value)).toBe(false);
  });
});

describe('validateIdempotencyKey', () => {
  it('returns the key when valid', () => {
    expect(validateIdempotencyKey(V4)).toEqual({ ok: true, key: V4 });
  });

  it.each([
    [undefined, 'missing'],
    [null, 'missing'],
    ['', 'missing'],
    [42, 'not_a_string'],
    [{}, 'not_a_string'],
    [[V4, V4], 'not_a_string'],
    ['abc', 'invalid_format'],
    [V4.toUpperCase(), 'invalid_format'],
  ])('rejects %p with %s', (value, reason) => {
    expect(validateIdempotencyKey(value)).toEqual({ ok: false, reason });
  });
});

describe('computeRequestFingerprint', () => {
  const base: FingerprintInput = {
    method: 'POST',
    routeTemplate: '/items/:itemId/parts/:partId',
    pathParams: { itemId: 'a', partId: 'b' },
    body: { name: 'x', nested: { list: [1, 2], flag: true } },
  };
  const fingerprint = computeRequestFingerprint(base);

  it('is SHA-256 hex of the canonical JSON', () => {
    const canonical =
      '{"body":{"name":"x","nested":{"flag":true,"list":[1,2]}},' +
      '"method":"POST","pathParams":{"itemId":"a","partId":"b"},' +
      '"routeTemplate":"/items/:itemId/parts/:partId"}';
    expect(fingerprint).toBe(
      createHash('sha256').update(canonical).digest('hex'),
    );
  });

  it('ignores key order at every level', () => {
    expect(
      computeRequestFingerprint({
        body: { nested: { flag: true, list: [1, 2] }, name: 'x' },
        pathParams: { partId: 'b', itemId: 'a' },
        routeTemplate: base.routeTemplate,
        method: 'POST',
      }),
    ).toBe(fingerprint);
  });

  it.each<[string, Partial<FingerprintInput>]>([
    ['method', { method: 'PUT' }],
    ['route template', { routeTemplate: '/other/:itemId/parts/:partId' }],
    ['path parameter', { pathParams: { itemId: 'a', partId: 'c' } }],
    [
      'body value',
      { body: { name: 'y', nested: { list: [1, 2], flag: true } } },
    ],
    [
      'nested value',
      { body: { name: 'x', nested: { list: [1, 3], flag: true } } },
    ],
    [
      'array order',
      { body: { name: 'x', nested: { list: [2, 1], flag: true } } },
    ],
    [
      'value type',
      { body: { name: 'x', nested: { list: ['1', 2], flag: true } } },
    ],
    ['extra field', { body: { ...(base.body as object), extra: null } }],
  ])('changes with the %s', (_label, change) => {
    expect(computeRequestFingerprint({ ...base, ...change })).not.toBe(
      fingerprint,
    );
  });

  it('ignores Idempotency-Key and correlation headers', () => {
    const withHeaders = (key: string, correlation: string) => ({
      ...base,
      headers: {
        'idempotency-key': key,
        'x-correlation-id': correlation,
      },
    });
    expect(computeRequestFingerprint(withHeaders(V4, 'corr-0001'))).toBe(
      fingerprint,
    );
    expect(computeRequestFingerprint(withHeaders(V7, 'corr-0002'))).toBe(
      fingerprint,
    );
  });

  it('distinguishes an absent body, null and {}', () => {
    const of = (body: unknown) => computeRequestFingerprint({ ...base, body });
    expect(of(undefined)).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([of(undefined), of(null), of({})]).size).toBe(3);
  });

  it('treats absent path parameters as none', () => {
    const input = { method: 'POST', routeTemplate: '/items' };
    expect(computeRequestFingerprint(input)).toBe(
      computeRequestFingerprint({ ...input, pathParams: {} }),
    );
  });

  it('separates bodies that differ only by a __proto__ key', () => {
    const of = (json: string) =>
      computeRequestFingerprint({ ...base, body: JSON.parse(json) });
    expect(of('{"a":1,"__proto__":{"x":1}}')).not.toBe(of('{"a":1}'));
    expect(of('{"a":{"__proto__":1}}')).not.toBe(of('{"a":{}}'));
  });

  it('serializes dates by their value', () => {
    const of = (at: Date) =>
      computeRequestFingerprint({ ...base, body: { at } });
    expect(of(new Date(0))).not.toBe(of(new Date(1)));
  });

  it('does not lose a __proto__ key', () => {
    const of = (json: string) =>
      computeRequestFingerprint({ ...base, body: JSON.parse(json) });
    expect(of('{"__proto__":1}')).not.toBe(of('{"__proto__":2}'));
    expect(of('{"__proto__":1}')).not.toBe(of('{}'));
  });

  it.each([NaN, Infinity, 1n, new Map(), () => 0])(
    'throws on the non-JSON value %p',
    (value) => {
      expect(() =>
        computeRequestFingerprint({ ...base, body: { value } }),
      ).toThrow(TypeError);
    },
  );
});
