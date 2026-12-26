import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  CAPTURE_FLAG_MISMATCH_MESSAGE,
  assertCaptureFlagMatches,
  captureApiEnabledFromEnvironment,
  captureFlagCheckProvider,
} from './capture-flag';
import { validateEnvironment } from './environment.variables';

const validBase = {
  NODE_ENV: 'test',
  PORT: '3001',
  DATABASE_URL: 'postgresql://placeholder:placeholder@127.0.0.1:1/placeholder',
};
const enabledSettings = {
  CAPTURE_API_ENABLED: 'true',
  IDENTITY_TOKEN_ISSUER: 'issuer-placeholder',
  IDENTITY_TOKEN_AUDIENCE: 'audience-placeholder',
};

describe('captureApiEnabledFromEnvironment', () => {
  const saved = process.env.CAPTURE_API_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.CAPTURE_API_ENABLED;
    else process.env.CAPTURE_API_ENABLED = saved;
  });

  it('is true only for the exact string true in the real environment', () => {
    delete process.env.CAPTURE_API_ENABLED;
    expect(captureApiEnabledFromEnvironment()).toBe(false);
    for (const value of ['false', '', 'TRUE', 'True', '1', 'yes', ' true']) {
      process.env.CAPTURE_API_ENABLED = value;
      expect(captureApiEnabledFromEnvironment()).toBe(false);
    }
    process.env.CAPTURE_API_ENABLED = 'true';
    expect(captureApiEnabledFromEnvironment()).toBe(true);
  });
});

describe('assertCaptureFlagMatches', () => {
  it('passes when both are off and when both are on', () => {
    expect(() => assertCaptureFlagMatches(false, false)).not.toThrow();
    expect(() => assertCaptureFlagMatches(true, true)).not.toThrow();
  });

  it('aborts when only the validated configuration has the flag (for example a .env-only value)', () => {
    expect(() => assertCaptureFlagMatches(false, true)).toThrow(CAPTURE_FLAG_MISMATCH_MESSAGE);
  });

  it('aborts in the other direction too', () => {
    expect(() => assertCaptureFlagMatches(true, false)).toThrow(CAPTURE_FLAG_MISMATCH_MESSAGE);
  });

  it('aborts when the validated value is not a boolean (no silent difference)', () => {
    for (const validated of [undefined, null, 'true', 'TRUE', 1]) {
      expect(() => assertCaptureFlagMatches(true, validated)).toThrow(/CAPTURE_API_ENABLED/);
      expect(() => assertCaptureFlagMatches(false, validated)).toThrow(/CAPTURE_API_ENABLED/);
    }
  });

  it('the message names only the variable: it contains no value and no other variable name', () => {
    expect(CAPTURE_FLAG_MISMATCH_MESSAGE).toContain('CAPTURE_API_ENABLED');
    expect(CAPTURE_FLAG_MISMATCH_MESSAGE).toMatch(/real process environment/);
    expect(CAPTURE_FLAG_MISMATCH_MESSAGE).not.toMatch(/IDENTITY_|DATABASE_URL|=\s*(true|false)/);
    let message = '';
    try {
      assertCaptureFlagMatches(false, true);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(CAPTURE_FLAG_MISMATCH_MESSAGE);
  });
});

/** The check as AppModule runs it: a provider that injects the validated ConfigService. */
describe('captureFlagCheckProvider with a validated configuration', () => {
  const build = (env: Record<string, string>, registered: boolean) =>
    Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          validate: () => validateEnvironment(env),
        }),
      ],
      providers: [captureFlagCheckProvider(registered)],
    }).compile();

  it('a flag present only in the validated configuration (not in process.env at register time) aborts startup', async () => {
    delete process.env.CAPTURE_API_ENABLED; // register() would have been given false
    await expect(build({ ...validBase, ...enabledSettings }, captureApiEnabledFromEnvironment())).rejects.toThrow(
      CAPTURE_FLAG_MISMATCH_MESSAGE,
    );
  });

  it('the reverse (registered on, validated off) aborts too', async () => {
    await expect(build({ ...validBase, CAPTURE_API_ENABLED: 'false' }, true)).rejects.toThrow(CAPTURE_FLAG_MISMATCH_MESSAGE);
  });

  it('both off passes, and both on passes', async () => {
    await expect(build(validBase, false)).resolves.toBeDefined();
    await expect(build({ ...validBase, ...enabledSettings }, true)).resolves.toBeDefined();
  });

  it('the abort message contains no value of the configuration', async () => {
    const error = await build({ ...validBase, ...enabledSettings }, false).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain('CAPTURE_API_ENABLED');
    expect(error?.message).not.toMatch(/placeholder|127\.0\.0\.1/);
  });
});
