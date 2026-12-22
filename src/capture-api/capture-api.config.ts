import {
  type AuthorizationBudgetConfig,
  PROVISIONAL_DEFAULTS,
} from '../authorization/application/authorize-with-budget';

/**
 * Capture B2 pipeline settings. Everything provisional lives here, in one place.
 * The module is NOT imported by AppModule (activation is B7).
 */

/** ID-13: the permission names are PROVISIONAL. Disabled in production configuration. */
export const CAPTURE_PERMISSIONS = {
  submit: 'capture.observation.submit',
  readOwn: 'capture.observation.read_own',
  readScoped: 'capture.observation.read_scoped',
  quarantineInspect: 'capture.quarantine.inspect',
} as const;

export type CapturePermission =
  (typeof CAPTURE_PERMISSIONS)[keyof typeof CAPTURE_PERMISSIONS];

/**
 * ID-03 (open, provisional): a request for an unknown clientId on a route that needs a stored pair gets
 * 404 not_found, identical to "another user's", and the evaluator is NEVER asked with a guessed or empty pair.
 */
export const UNKNOWN_CLIENT_ID_ERROR = 'not_found' as const;

export interface CaptureApiPipelineConfig {
  /** Age limit, retry budget (the overall deadline) and call count of the A8 orchestrator. PROVISIONAL. */
  authorization: AuthorizationBudgetConfig;
  /** Pause before retry 1, 2, ... of a failed evaluator call (doubled each time). PROVISIONAL. */
  retryBaseDelayMs: number;
  /** Deadline for verifying a token (key resolution can call out). PROVISIONAL. */
  tokenVerificationDeadlineMs: number;
}

export const DEFAULT_PIPELINE_CONFIG: Readonly<CaptureApiPipelineConfig> =
  Object.freeze({
    authorization: PROVISIONAL_DEFAULTS,
    retryBaseDelayMs: 100,
    tokenVerificationDeadlineMs: PROVISIONAL_DEFAULTS.retryBudgetMs,
  });

/** The paths the B2 module serves (the body-parser error filter shapes errors for these paths only). */
export const CAPTURE_ROUTE_PATH = /^\/api\/v1\/(pending-submissions|observations)(\/|$)/;
