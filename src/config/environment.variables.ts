import { plainToInstance, Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  validateSync,
} from 'class-validator';
import {
  DEFAULT_PHOTO_MAX_PER_OBSERVATION,
  DEFAULT_PHOTO_MIN_PER_OBSERVATION,
  PHOTO_LIMIT_SANITY_CAP,
  photoLimitProblems,
} from './photo-limits';

const toInt = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && /^\d+$/.test(value.trim())
    ? Number(value.trim())
    : value;

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

const isStorageEnabled = (env: EnvironmentVariables): boolean =>
  env.STORAGE_ENABLED === true;

const isCaptureEnabled = (env: EnvironmentVariables): boolean =>
  env.CAPTURE_API_ENABLED === true;

// A URL variable is checked when the Capture API is enabled and the variable is present. https only, and no
// user:password@ part (the host part may not contain "@").
const isCaptureUrlToCheck = (env: EnvironmentVariables, value: unknown): boolean =>
  isCaptureEnabled(env) && value !== undefined;
const HTTPS_URL_WITHOUT_USERINFO = /^https:\/\/[^\s@/?#]+(?:[/?#]\S*)?$/;
// Comma-separated list, every item non-empty.
const NON_EMPTY_COMMA_LIST = /^\s*[^,\s]+(?:\s*,\s*[^,\s]+)*\s*$/;

// PROVISIONAL defaults of the Capture API settings (names and values pending the Team Leader's answer).
// The upload cap mirrors DEFAULT_UPLOAD_CONFIG.maxPhotoBytes of src/capture-api (a spec checks they are equal);
// it is repeated here because this file must not import the Capture module.
export const DEFAULT_IDENTITY_JWKS_CACHE_SECONDS = 300;
export const DEFAULT_CAPTURE_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;
const CAPTURE_UPLOAD_MAX_BYTES_CAP = 100 * 1024 * 1024;

// PROVISIONAL storage timing values (B3). The PUT deadline cap stays below the 120 s upload lease of
// DEFAULT_STORE_CONFIG (a spec checks it; this file must not import the Capture module).
export const DEFAULT_STORAGE_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_STORAGE_PUT_DEADLINE_MS = 90_000;
export const STORAGE_PUT_DEADLINE_CAP_MS = 110_000;

// Region of the provider (no default: it differs per provider). Lower case letters, digits and hyphens.
const STORAGE_REGION_PATTERN = /^[a-z0-9-]{1,63}$/;
// Readiness sentinel key: under "system/", the port's key characters, no ".." and never a 64-hex evidence key.
const STORAGE_HEALTH_KEY_PATTERN = /^(?!.*\.\.)system(?:\/[A-Za-z0-9_.-]+)+$/;
// A bare host (no scheme, path, port or user part): DNS labels, an IPv4 address or a bracketed IPv6 loopback.
const STORAGE_HOST_PATTERN =
  /^(?:\[::1\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)$/;
const LOOPBACK_HOST_PATTERN = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
const PLACEHOLDER_CREDENTIAL_PATTERN = /^CHANGE_ME|placeholder/i;
// RESERVED for the future B5 cleanup worker. The API process must never hold them.
const RESERVED_CLEANUP_VARIABLES = ['STORAGE_CLEANUP_ACCESS_KEY', 'STORAGE_CLEANUP_SECRET_KEY'] as const;

/**
 * Environment contract of the Capture service.
 * Object storage settings are validated only when STORAGE_ENABLED=true.
 * Capture API (identity) settings are validated only when CAPTURE_API_ENABLED=true.
 */
export class EnvironmentVariables {
  @IsIn(['development', 'test', 'production'])
  NODE_ENV: string;

  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number;

  // Runtime role connection string (DML only). The migrator URL is used by drizzle-kit only.
  @Matches(/^postgres(ql)?:\/\/\S+$/)
  DATABASE_URL: string;

  @Transform(toBoolean)
  @IsBoolean()
  STORAGE_ENABLED: boolean = false;

  // Swagger UI at /api/docs (health routes only). Optional; when absent it is true unless NODE_ENV is production
  // (applied by validateEnvironment, because a default cannot depend on NODE_ENV). An empty value is invalid.
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  SWAGGER_ENABLED?: boolean;

  // Capture API composition (PROVISIONAL names and values; the Identity contract is not final). Off by default. The
  // deployed application does not register the composition and does not read this variable. When a composition is
  // registered it must come from the REAL process environment (shell or container), not only from a .env file: see
  // capture-flag.ts. An invalid value fails validation, naming only this variable.
  @Transform(toBoolean)
  @IsBoolean()
  CAPTURE_API_ENABLED: boolean = false;

  @ValidateIf(isCaptureEnabled)
  @IsString()
  @IsNotEmpty()
  IDENTITY_TOKEN_ISSUER?: string;

  // Comma-separated list of accepted audiences.
  @ValidateIf(isCaptureEnabled)
  @IsString()
  @Matches(NON_EMPTY_COMMA_LIST)
  IDENTITY_TOKEN_AUDIENCE?: string;

  // https only, no user:password@ part. Optional outside production (a placeholder is used, with a warning);
  // required in production when the Capture API is enabled (checked in validateEnvironment).
  @ValidateIf(isCaptureUrlToCheck)
  @IsString()
  @Matches(HTTPS_URL_WITHOUT_USERINFO)
  IDENTITY_JWKS_URL?: string;

  @ValidateIf(isCaptureUrlToCheck)
  @IsString()
  @Matches(HTTPS_URL_WITHOUT_USERINFO)
  IDENTITY_EVALUATOR_URL?: string;

  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(86400)
  IDENTITY_JWKS_CACHE_SECONDS: number = DEFAULT_IDENTITY_JWKS_CACHE_SECONDS;

  // Optional: when absent the verifier's own default applies.
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(0)
  @Max(300)
  CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS?: number;

  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(CAPTURE_UPLOAD_MAX_BYTES_CAP)
  CAPTURE_UPLOAD_MAX_BYTES: number = DEFAULT_CAPTURE_UPLOAD_MAX_BYTES;

  // Photo limits per observation. Proposal, not approved; photo size and EXIF are still open.
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(PHOTO_LIMIT_SANITY_CAP)
  PHOTO_MIN_PER_OBSERVATION: number = DEFAULT_PHOTO_MIN_PER_OBSERVATION;

  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(PHOTO_LIMIT_SANITY_CAP)
  PHOTO_MAX_PER_OBSERVATION: number = DEFAULT_PHOTO_MAX_PER_OBSERVATION;

  @ValidateIf(isStorageEnabled)
  @IsString()
  @IsNotEmpty()
  STORAGE_ENDPOINT: string;

  @ValidateIf(isStorageEnabled)
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(65535)
  STORAGE_PORT: number;

  @ValidateIf(isStorageEnabled)
  @Transform(toBoolean)
  @IsBoolean()
  STORAGE_USE_SSL: boolean;

  @ValidateIf(isStorageEnabled)
  @IsString()
  @IsNotEmpty()
  STORAGE_ACCESS_KEY: string;

  @ValidateIf(isStorageEnabled)
  @IsString()
  @IsNotEmpty()
  STORAGE_SECRET_KEY: string;

  @ValidateIf(isStorageEnabled)
  @IsString()
  @IsNotEmpty()
  STORAGE_BUCKET: string;

  // B3 storage settings (PROVISIONAL names and values; storage is not activated). No region default: it is
  // provider specific. The path style is explicit for the same reason.
  @ValidateIf(isStorageEnabled)
  @IsString()
  @Matches(STORAGE_REGION_PATTERN)
  STORAGE_REGION: string;

  @ValidateIf(isStorageEnabled)
  @Transform(toBoolean)
  @IsBoolean()
  STORAGE_FORCE_PATH_STYLE: boolean;

  @ValidateIf(isStorageEnabled)
  @Transform(toInt)
  @IsInt()
  @Min(100)
  @Max(120_000)
  STORAGE_REQUEST_TIMEOUT_MS: number = DEFAULT_STORAGE_REQUEST_TIMEOUT_MS;

  @ValidateIf(isStorageEnabled)
  @Transform(toInt)
  @IsInt()
  @Min(1_000)
  @Max(STORAGE_PUT_DEADLINE_CAP_MS)
  STORAGE_PUT_DEADLINE_MS: number = DEFAULT_STORAGE_PUT_DEADLINE_MS;

  // Key of the pre-provisioned readiness sentinel (read-only HEAD). Not an evidence key.
  @ValidateIf(isStorageEnabled)
  @IsString()
  @MaxLength(255)
  @Matches(STORAGE_HEALTH_KEY_PATTERN)
  STORAGE_HEALTH_KEY: string;
}

/**
 * Cross-field storage rules, applied only when STORAGE_ENABLED=true. Returns variable NAMES, never values.
 * "Hosted" is decided by the endpoint, not by NODE_ENV: any non-loopback host needs TLS and real credentials.
 */
function storageProblems(
  instance: EnvironmentVariables,
  config: Record<string, unknown>,
): string[] {
  if (instance.STORAGE_ENABLED !== true) return [];
  const problems: string[] = [];
  const endpoint = instance.STORAGE_ENDPOINT;
  if (!STORAGE_HOST_PATTERN.test(endpoint)) problems.push('STORAGE_ENDPOINT');
  const loopback = LOOPBACK_HOST_PATTERN.test(endpoint);
  const production = instance.NODE_ENV === 'production';
  if ((!loopback || production) && instance.STORAGE_USE_SSL !== true) {
    problems.push('STORAGE_USE_SSL');
  }
  if (!loopback || production) {
    if (PLACEHOLDER_CREDENTIAL_PATTERN.test(instance.STORAGE_ACCESS_KEY)) problems.push('STORAGE_ACCESS_KEY');
    if (PLACEHOLDER_CREDENTIAL_PATTERN.test(instance.STORAGE_SECRET_KEY)) problems.push('STORAGE_SECRET_KEY');
  }
  if (instance.STORAGE_PUT_DEADLINE_MS < instance.STORAGE_REQUEST_TIMEOUT_MS) {
    problems.push('STORAGE_PUT_DEADLINE_MS');
  }
  // TLS verification is never switched off.
  if (config['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') problems.push('NODE_TLS_REJECT_UNAUTHORIZED');
  return problems;
}

/**
 * Fails fast at startup. The error names the invalid variables but never their values.
 */
export function validateEnvironment(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const instance = plainToInstance(EnvironmentVariables, config, {
    exposeDefaultValues: true,
  });
  const errors = validateSync(instance);
  if (errors.length > 0) {
    const names = errors.map((error) => error.property).join(', ');
    throw new Error(
      `Invalid environment configuration. Missing or invalid variables (values are not shown): ${names}`,
    );
  }
  // The cleanup credentials belong to the future B5 worker; the API process must not hold them (names only).
  const reserved = RESERVED_CLEANUP_VARIABLES.filter((name) => config[name] !== undefined);
  if (reserved.length > 0) {
    throw new Error(
      `Invalid environment configuration. These variables are reserved for the cleanup worker and must not be set in the API process (values are not shown): ${reserved.join(', ')}`,
    );
  }
  const storage = storageProblems(instance, config);
  if (storage.length > 0) {
    throw new Error(
      `Invalid environment configuration. Invalid storage settings (values are not shown): ${storage.join(', ')}`,
    );
  }
  const crossField = photoLimitProblems(
    instance.PHOTO_MIN_PER_OBSERVATION,
    instance.PHOTO_MAX_PER_OBSERVATION,
  );
  if (crossField) {
    throw new Error(`Invalid environment configuration. ${crossField}`);
  }
  // In production an enabled Capture API needs both Identity URLs; the names are listed, never the values.
  if (instance.CAPTURE_API_ENABLED === true && instance.NODE_ENV === 'production') {
    const missing = [
      ...(instance.IDENTITY_JWKS_URL === undefined ? ['IDENTITY_JWKS_URL'] : []),
      ...(instance.IDENTITY_EVALUATOR_URL === undefined ? ['IDENTITY_EVALUATOR_URL'] : []),
    ];
    if (missing.length > 0) {
      throw new Error(
        `Invalid environment configuration. With CAPTURE_API_ENABLED in production these variables are required (values are not shown): ${missing.join(', ')}`,
      );
    }
  }
  // Swagger default: on, except in production.
  instance.SWAGGER_ENABLED ??= instance.NODE_ENV !== 'production';
  return instance;
}
