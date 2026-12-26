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

/**
 * Environment contract of the Capture service.
 * Object storage settings are validated only when STORAGE_ENABLED=true.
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
  const crossField = photoLimitProblems(
    instance.PHOTO_MIN_PER_OBSERVATION,
    instance.PHOTO_MAX_PER_OBSERVATION,
  );
  if (crossField) {
    throw new Error(`Invalid environment configuration. ${crossField}`);
  }
  // Swagger default: on, except in production.
  instance.SWAGGER_ENABLED ??= instance.NODE_ENV !== 'production';
  return instance;
}
