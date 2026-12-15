import type { ConfigService } from '@nestjs/config';
import { validateEnvironment } from './environment.variables';
import type { EnvironmentVariables } from './environment.variables';
import {
  PHOTO_LIMIT_SANITY_CAP,
  photoLimitProblems,
  photoLimitsFrom,
} from './photo-limits';

const base = {
  NODE_ENV: 'test',
  PORT: '3999',
  DATABASE_URL: 'postgresql://placeholder@127.0.0.1:1/placeholder',
};

const limits = (extra: Record<string, unknown>) =>
  validateEnvironment({ ...base, ...extra });

describe('photo limits configuration', () => {
  it('defaults to min 1 and max 1 (pilot P0)', () => {
    const env = limits({});
    expect(env.PHOTO_MIN_PER_OBSERVATION).toBe(1);
    expect(env.PHOTO_MAX_PER_OBSERVATION).toBe(1);
  });

  it('accepts overrides and converts strings to integers', () => {
    const env = limits({
      PHOTO_MIN_PER_OBSERVATION: '2',
      PHOTO_MAX_PER_OBSERVATION: '5',
    });
    expect(env.PHOTO_MIN_PER_OBSERVATION).toBe(2);
    expect(env.PHOTO_MAX_PER_OBSERVATION).toBe(5);
  });

  it('accepts min equal to max and the sanity cap itself', () => {
    expect(() =>
      limits({
        PHOTO_MIN_PER_OBSERVATION: String(PHOTO_LIMIT_SANITY_CAP),
        PHOTO_MAX_PER_OBSERVATION: String(PHOTO_LIMIT_SANITY_CAP),
      }),
    ).not.toThrow();
  });

  it.each([
    [
      'min is 0',
      { PHOTO_MIN_PER_OBSERVATION: '0' },
      /PHOTO_MIN_PER_OBSERVATION/,
    ],
    [
      'min is negative',
      { PHOTO_MIN_PER_OBSERVATION: '-1' },
      /PHOTO_MIN_PER_OBSERVATION/,
    ],
    [
      'min is not an integer',
      { PHOTO_MIN_PER_OBSERVATION: '1.5' },
      /PHOTO_MIN_PER_OBSERVATION/,
    ],
    [
      'min is text',
      { PHOTO_MIN_PER_OBSERVATION: 'one' },
      /PHOTO_MIN_PER_OBSERVATION/,
    ],
    [
      'min is empty',
      { PHOTO_MIN_PER_OBSERVATION: '' },
      /PHOTO_MIN_PER_OBSERVATION/,
    ],
    [
      'max is 0',
      { PHOTO_MAX_PER_OBSERVATION: '0' },
      /PHOTO_MAX_PER_OBSERVATION/,
    ],
    [
      'max is not an integer',
      { PHOTO_MAX_PER_OBSERVATION: '2.5' },
      /PHOTO_MAX_PER_OBSERVATION/,
    ],
    [
      'max is text',
      { PHOTO_MAX_PER_OBSERVATION: 'many' },
      /PHOTO_MAX_PER_OBSERVATION/,
    ],
    [
      'max is above the sanity cap',
      { PHOTO_MAX_PER_OBSERVATION: '11' },
      /PHOTO_MAX_PER_OBSERVATION/,
    ],
    [
      'min is above the sanity cap',
      { PHOTO_MIN_PER_OBSERVATION: '11' },
      /PHOTO_MIN_PER_OBSERVATION/,
    ],
    [
      'max is below min',
      { PHOTO_MIN_PER_OBSERVATION: '3', PHOTO_MAX_PER_OBSERVATION: '2' },
      /PHOTO_MAX_PER_OBSERVATION must be greater than or equal to PHOTO_MIN_PER_OBSERVATION/,
    ],
  ])('fails fast when %s', (_name, extra, message) => {
    expect(() => limits(extra)).toThrow(message);
  });

  it('error messages never show the rejected value', () => {
    try {
      limits({ PHOTO_MAX_PER_OBSERVATION: 'value-must-not-appear' });
      throw new Error('expected a failure');
    } catch (error) {
      expect((error as Error).message).not.toContain('value-must-not-appear');
    }
  });

  it('photoLimitProblems checks max >= min', () => {
    expect(photoLimitProblems(1, 1)).toBeNull();
    expect(photoLimitProblems(1, 3)).toBeNull();
    expect(photoLimitProblems(2, 1)).toMatch(/PHOTO_MAX_PER_OBSERVATION/);
  });

  it('photoLimitsFrom exposes the validated values', () => {
    const config = {
      get: (key: string) => (key === 'PHOTO_MIN_PER_OBSERVATION' ? 1 : 4),
    } as unknown as ConfigService<EnvironmentVariables, true>;
    expect(photoLimitsFrom(config)).toEqual({
      minPerObservation: 1,
      maxPerObservation: 4,
    });
  });
});
