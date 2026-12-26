import type { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../config/environment.variables';

/**
 * The settings the composition needs, taken from the VALIDATED configuration (ConfigService), never from the process
 * environment. Non-secret by construction (no credential variable exists). It is never logged as a whole.
 */
export interface CaptureWiringConfig {
  readonly nodeEnv: string;
  readonly tokenIssuer: string;
  readonly tokenAudiences: readonly string[];
  readonly jwksUrl: string | undefined;
  readonly evaluatorUrl: string | undefined;
  readonly jwksCacheSeconds: number;
  readonly clockToleranceSeconds: number | undefined;
  readonly uploadMaxBytes: number;
}

export function captureWiringConfigFrom(config: ConfigService<EnvironmentVariables, true>): CaptureWiringConfig {
  const audience = config.get('IDENTITY_TOKEN_AUDIENCE', { infer: true }) ?? '';
  return {
    nodeEnv: config.get('NODE_ENV', { infer: true }),
    tokenIssuer: config.get('IDENTITY_TOKEN_ISSUER', { infer: true }) ?? '',
    tokenAudiences: audience
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
    jwksUrl: config.get('IDENTITY_JWKS_URL', { infer: true }),
    evaluatorUrl: config.get('IDENTITY_EVALUATOR_URL', { infer: true }),
    jwksCacheSeconds: config.get('IDENTITY_JWKS_CACHE_SECONDS', { infer: true }),
    clockToleranceSeconds: config.get('CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS', { infer: true }),
    uploadMaxBytes: config.get('CAPTURE_UPLOAD_MAX_BYTES', { infer: true }),
  };
}
