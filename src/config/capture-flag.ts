import { ConfigService } from '@nestjs/config';
import type { Provider } from '@nestjs/common';
import type { EnvironmentVariables } from './environment.variables';

/**
 * The Capture API flag, read at module-definition time (PROVISIONAL name).
 *
 * NOT USED BY THE DEPLOYED APPLICATION: the composition and this check are NOT registered in AppModule (registering
 * them there is not authorized). They exist for isolated test applications and for a later, approved registration.
 *
 * Nest fixes a module's controllers when the root module is imported, before ConfigModule has copied a .env file into
 * process.env (ConfigModule.forRoot is asynchronous). This function therefore sees only the REAL process environment
 * (shell or container). It is the only place that reads the variable from process.env; nothing under
 * src/capture-composition does. The strict comparison with 'true' is deliberate: validation accepts only 'true' and
 * 'false', and a value that only the .env file holds is caught by the startup check below.
 */
export function captureApiEnabledFromEnvironment(): boolean {
  return process.env.CAPTURE_API_ENABLED === 'true';
}

/** The message names the variable only, never a value. */
export const CAPTURE_FLAG_MISMATCH_MESSAGE =
  'CAPTURE_API_ENABLED differs between the real process environment and the validated configuration. ' +
  'It must be set in the real process environment (shell or container), not only in a .env file.';

/**
 * Compares the value register() was given with the validated configuration. ANY difference aborts startup, in either
 * direction, and so does a validated value that is not a boolean.
 */
export function assertCaptureFlagMatches(registeredEnabled: boolean, validated: unknown): void {
  if (typeof validated !== 'boolean' || validated !== registeredEnabled) {
    throw new Error(CAPTURE_FLAG_MISMATCH_MESSAGE);
  }
}

export const CAPTURE_FLAG_CHECK = Symbol('CAPTURE_FLAG_CHECK');

/**
 * An exported provider (NOT registered in AppModule) that runs the check while an application is being built, after
 * validation (it injects ConfigService). It provides nothing else. Tested in isolated test applications only.
 */
export function captureFlagCheckProvider(registeredEnabled: boolean): Provider {
  return {
    provide: CAPTURE_FLAG_CHECK,
    inject: [ConfigService],
    useFactory: (config: ConfigService<EnvironmentVariables, true>): true => {
      assertCaptureFlagMatches(registeredEnabled, config.get('CAPTURE_API_ENABLED', { infer: true }));
      return true;
    },
  };
}
