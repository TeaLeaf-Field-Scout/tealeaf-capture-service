import { getErrorStatus } from '../errors/error-body';
import {
  parseDecimalHeaderInteger,
  parseGenerationHeader,
  parseIdempotencyKeyHeader,
  parseManifestVersionHeader,
} from './header-parsing';

const KEY = '3b1f0c52-9d7a-4c1e-b6a2-5e8f1d0a7c34';

const REFUSED: [string, unknown][] = [
  ['a leading zero', '01'],
  ['two zeros', '00'],
  ['a plus sign', '+1'],
  ['a minus sign', '-1'],
  ['minus zero', '-0'],
  ['a fraction', '1.0'],
  ['an exponent', '1e3'],
  ['a leading space', ' 1'],
  ['a trailing space', '1 '],
  ['a trailing newline', '1\n'],
  ['an empty string', ''],
  ['hex', '0x1'],
  ['a separator', '1_000'],
  ['full width digits', '１'],
  ['text', 'one'],
  ['Infinity', 'Infinity'],
  ['one above the safe maximum', '9007199254740992'],
  ['a very long number', '9'.repeat(400)],
  ['a repeated header as an array', ['1', '1']],
  ['a repeated header joined by Node', '1, 1'],
  ['an array of one', ['1']],
  ['undefined', undefined],
  ['null', null],
  ['a number', 1],
  ['a bigint', 1n],
  ['a boolean', true],
  ['an object', { toString: () => '1' }],
];

describe('parseDecimalHeaderInteger', () => {
  it.each<[string, number]>([
    ['0', 0],
    ['1', 1],
    ['10', 10],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('accepts %p', (text, value) => {
    expect(parseDecimalHeaderInteger(text)).toStrictEqual({ ok: true, value });
  });

  it.each(REFUSED)('refuses %s without throwing', (_label, value) => {
    expect(parseDecimalHeaderInteger(value)).toMatchObject({ ok: false });
  });

  it.each<[unknown, string]>([
    [undefined, 'missing'],
    ['', 'missing'],
    [1, 'not_a_string'],
    ['01', 'invalid_format'],
    ['9007199254740992', 'out_of_range'],
  ])('gives the reason for %p', (value, reason) => {
    expect(parseDecimalHeaderInteger(value)).toStrictEqual({
      ok: false,
      reason,
    });
  });
});

describe.each([
  ['parseGenerationHeader', parseGenerationHeader],
  ['parseManifestVersionHeader', parseManifestVersionHeader],
])('%s', (_name, parse) => {
  it.each<[string, number]>([
    ['1', 1],
    ['42', 42],
  ])('accepts %p', (text, value) => {
    expect(parse(text)).toStrictEqual({ ok: true, value });
  });

  it.each<[string, unknown]>([['zero', '0'], ...REFUSED])(
    'answers %s with request_malformed 400',
    (_label, value) => {
      const result = parse(value);
      if (result.ok) throw new Error('accepted');
      expect(result.error.code).toBe('request_malformed');
      expect(result.error.details).toBeUndefined();
      expect(getErrorStatus(result.error.code)).toBe(400);
    },
  );
});

describe('parseIdempotencyKeyHeader', () => {
  it('accepts a valid key unchanged', () => {
    expect(parseIdempotencyKeyHeader(KEY)).toStrictEqual({
      ok: true,
      key: KEY,
    });
  });

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['an empty string', ''],
    ['a short key', 'abc'],
    ['a long key', 'a'.repeat(129)],
    ['a surrounding space', ` ${KEY}`],
    ['a repeated header as an array', [KEY, KEY]],
    ['a repeated header joined by Node', `${KEY}, ${KEY}`],
    ['a number', 1234567890123456],
  ])('answers %s with request_malformed 400', (_label, value) => {
    const result = parseIdempotencyKeyHeader(value);
    if (result.ok) throw new Error('accepted');
    expect(result.error.code).toBe('request_malformed');
    expect(result.error.details).toBeUndefined();
    expect(getErrorStatus(result.error.code)).toBe(400);
  });
});
