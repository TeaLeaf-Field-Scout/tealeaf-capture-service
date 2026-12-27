import { randomBytes, randomUUID } from 'node:crypto';
import { isEvidenceKey, isSystemKey, isValidObjectKey, isValidSentinelKey, MAX_KEY_LENGTH } from './storage-key';

describe('object key rules (the port rules)', () => {
  it.each([randomBytes(32).toString('hex'), randomUUID(), 'a', 'a/b', 'system/readiness-sentinel', 'A_b.c-1/x.y'])('accepts %s', (key) => {
    expect(isValidObjectKey(key)).toBe(true);
  });

  it.each([
    '',
    '/a',
    'a/',
    'a//b',
    '..',
    'a/../b',
    'a..b',
    './a',
    'a/./b',
    'a b',
    'a\\b',
    'a?b',
    'a%2Fb',
    'é',
    'a\nb',
    'a'.repeat(MAX_KEY_LENGTH + 1),
  ])('rejects %p', (key) => {
    expect(isValidObjectKey(key)).toBe(false);
  });

  it('rejects non-strings', () => {
    for (const value of [undefined, null, 1, {}, ['a']]) expect(isValidObjectKey(value)).toBe(false);
  });

  it('allows exactly 255 characters', () => {
    expect(isValidObjectKey('a'.repeat(MAX_KEY_LENGTH))).toBe(true);
  });
});

describe('evidence keys and the sentinel are distinguishable', () => {
  it('an evidence key is exactly 64 lowercase hex characters', () => {
    expect(isEvidenceKey(randomBytes(32).toString('hex'))).toBe(true);
    for (const key of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), randomUUID(), 'system/x']) expect(isEvidenceKey(key)).toBe(false);
  });

  it('a sentinel key is a valid key under system/ and never an evidence key', () => {
    expect(isValidSentinelKey('system/readiness-sentinel')).toBe(true);
    expect(isValidSentinelKey('system/a/b')).toBe(true);
    for (const key of ['readiness', 'system', 'system/', 'systemx/a', 'system/../a', `system/${'a'.repeat(255)}`, 'a'.repeat(64), '/system/a', undefined]) {
      expect(isValidSentinelKey(key)).toBe(false);
    }
  });

  it('system keys are recognised by prefix only; no evidence key can be one', () => {
    expect(isSystemKey('system/x')).toBe(true);
    expect(isSystemKey(randomBytes(32).toString('hex'))).toBe(false);
  });
});
