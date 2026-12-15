import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from './environment.variables';

/** Upper sanity cap for photos per observation. Guards against a typo such as 1000. */
export const PHOTO_LIMIT_SANITY_CAP = 10;

/**
 * PROPOSAL, not approved. Pilot P0 default: exactly one photo per observation.
 *
 * TODO (pending approval, intentionally NOT decided here): the maximum photo SIZE and the
 * EXIF handling (strip, keep or limit). Do not add a size limit or EXIF behaviour until the
 * team decides.
 */
export const DEFAULT_PHOTO_MIN_PER_OBSERVATION = 1;
export const DEFAULT_PHOTO_MAX_PER_OBSERVATION = 1;

export interface PhotoLimits {
  readonly minPerObservation: number;
  readonly maxPerObservation: number;
}

export const PHOTO_LIMITS = Symbol('PHOTO_LIMITS');

/**
 * Cross-field rule (the per-field rules are on EnvironmentVariables). Returns the names of the
 * invalid variables, never their values.
 */
export function photoLimitProblems(min: number, max: number): string | null {
  return max >= min
    ? null
    : 'PHOTO_MAX_PER_OBSERVATION must be greater than or equal to PHOTO_MIN_PER_OBSERVATION';
}

export function photoLimitsFrom(
  config: ConfigService<EnvironmentVariables, true>,
): PhotoLimits {
  return {
    minPerObservation: config.get('PHOTO_MIN_PER_OBSERVATION', { infer: true }),
    maxPerObservation: config.get('PHOTO_MAX_PER_OBSERVATION', { infer: true }),
  };
}

/** Exposes the validated limits (already checked at startup by validateEnvironment). */
@Module({
  providers: [
    {
      provide: PHOTO_LIMITS,
      inject: [ConfigService],
      useFactory: photoLimitsFrom,
    },
  ],
  exports: [PHOTO_LIMITS],
})
export class PhotoLimitsModule {}
