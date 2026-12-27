import { DEFAULT_UPLOAD_CONFIG } from '../capture-api/upload/upload.config';
import {
  DEFAULT_CAPTURE_UPLOAD_MAX_BYTES,
  DEFAULT_IDENTITY_JWKS_CACHE_SECONDS,
  validateEnvironment,
} from './environment.variables';

const validBase = {
  NODE_ENV: 'development',
  PORT: '3001',
  DATABASE_URL: 'postgresql://capture_runtime@127.0.0.1:15433/capture_db',
};

const validStorage = {
  STORAGE_ENABLED: 'true',
  STORAGE_ENDPOINT: '127.0.0.1',
  STORAGE_PORT: '9000',
  STORAGE_USE_SSL: 'false',
  STORAGE_ACCESS_KEY: 'access-key-placeholder',
  STORAGE_SECRET_KEY: 'secret-key-placeholder',
  STORAGE_BUCKET: 'capture-evidence',
};

describe('validateEnvironment', () => {
  it('accepts a valid configuration and converts types', () => {
    const env = validateEnvironment(validBase);
    expect(env.PORT).toBe(3001);
    expect(env.NODE_ENV).toBe('development');
  });

  it('defaults STORAGE_ENABLED to false and does not require storage variables', () => {
    const env = validateEnvironment(validBase);
    expect(env.STORAGE_ENABLED).toBe(false);
  });

  it('accepts a complete storage configuration when enabled', () => {
    const env = validateEnvironment({ ...validBase, ...validStorage });
    expect(env.STORAGE_ENABLED).toBe(true);
    expect(env.STORAGE_PORT).toBe(9000);
    expect(env.STORAGE_USE_SSL).toBe(false);
  });

  it('requires PORT (no silent default)', () => {
    const { PORT: _port, ...withoutPort } = validBase;
    expect(() => validateEnvironment(withoutPort)).toThrow(/PORT/);
  });

  it('rejects a missing DATABASE_URL', () => {
    const { DATABASE_URL: _url, ...withoutUrl } = validBase;
    expect(() => validateEnvironment(withoutUrl)).toThrow(/DATABASE_URL/);
  });

  it.each([
    ['PORT', 'not-a-number'],
    ['PORT', '70000'],
    ['NODE_ENV', 'staging-ish'],
    ['DATABASE_URL', 'mysql://nope'],
    ['STORAGE_ENABLED', 'maybe'],
  ])('rejects invalid %s', (name, value) => {
    expect(() => validateEnvironment({ ...validBase, [name]: value })).toThrow(
      new RegExp(name),
    );
  });

  it('requires storage variables only when STORAGE_ENABLED=true', () => {
    expect(() =>
      validateEnvironment({ ...validBase, STORAGE_ENABLED: 'true' }),
    ).toThrow(/STORAGE_ENDPOINT.*STORAGE_BUCKET|STORAGE_ENDPOINT/);
    expect(() =>
      validateEnvironment({ ...validBase, STORAGE_ENABLED: 'false' }),
    ).not.toThrow();
  });

  describe('SWAGGER_ENABLED', () => {
    it('defaults to false in production', () => {
      expect(validateEnvironment({ ...validBase, NODE_ENV: 'production' }).SWAGGER_ENABLED).toBe(false);
    });

    it.each(['development', 'test'])('defaults to true when NODE_ENV is %s', (nodeEnv) => {
      expect(validateEnvironment({ ...validBase, NODE_ENV: nodeEnv }).SWAGGER_ENABLED).toBe(true);
    });

    it('can be switched on explicitly in production', () => {
      const env = validateEnvironment({ ...validBase, NODE_ENV: 'production', SWAGGER_ENABLED: 'true' });
      expect(env.SWAGGER_ENABLED).toBe(true);
    });

    it('can be switched off explicitly outside production', () => {
      expect(validateEnvironment({ ...validBase, SWAGGER_ENABLED: 'false' }).SWAGGER_ENABLED).toBe(false);
      expect(validateEnvironment({ ...validBase, NODE_ENV: 'test', SWAGGER_ENABLED: 'false' }).SWAGGER_ENABLED).toBe(false);
    });

    it.each([
      ['empty', ''],
      ['not a boolean', 'maybe'],
      ['a number', '1'],
    ])('rejects an invalid value (%s) and names only the variable', (_label, value) => {
      let message = '';
      try {
        validateEnvironment({ ...validBase, SWAGGER_ENABLED: value });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('SWAGGER_ENABLED');
      if (value.length > 0) {
        expect(message).not.toContain(value);
      }
    });
  });

  it('never includes variable values in the error message', () => {
    const secretLooking = 'super-secret-value-123';
    let message = '';
    try {
      validateEnvironment({
        ...validBase,
        DATABASE_URL: `mysql://user:${secretLooking}@host/db`,
        PORT: secretLooking,
        STORAGE_ENABLED: 'true',
        STORAGE_ACCESS_KEY: secretLooking,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('PORT');
    expect(message).not.toContain(secretLooking);
  });
});

describe('validateEnvironment: Capture API settings (provisional names)', () => {
  const enabled = {
    ...validBase,
    CAPTURE_API_ENABLED: 'true',
    IDENTITY_TOKEN_ISSUER: 'issuer-placeholder',
    IDENTITY_TOKEN_AUDIENCE: 'audience-a, audience-b',
  };
  const productionUrls = {
    IDENTITY_JWKS_URL: 'https://identity.example.invalid/jwks',
    IDENTITY_EVALUATOR_URL: 'https://identity.example.invalid/evaluate',
  };
  const messageOf = (env: Record<string, unknown>): string => {
    try {
      validateEnvironment(env);
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };

  it('is off by default and then requires none of the other variables', () => {
    const env = validateEnvironment(validBase);
    expect(env.CAPTURE_API_ENABLED).toBe(false);
    expect(env.IDENTITY_TOKEN_ISSUER).toBeUndefined();
    expect(env.IDENTITY_JWKS_CACHE_SECONDS).toBe(DEFAULT_IDENTITY_JWKS_CACHE_SECONDS);
    expect(env.IDENTITY_JWKS_CACHE_SECONDS).toBe(300);
    expect(env.CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS).toBeUndefined();
    expect(env.CAPTURE_UPLOAD_MAX_BYTES).toBe(15 * 1024 * 1024);
  });

  it('repeats the upload cap of the Capture module (the two defaults are equal)', () => {
    expect(DEFAULT_CAPTURE_UPLOAD_MAX_BYTES).toBe(DEFAULT_UPLOAD_CONFIG.maxPhotoBytes);
  });

  it('accepts false explicitly, and rejects any other spelling by naming the variable only', () => {
    expect(validateEnvironment({ ...validBase, CAPTURE_API_ENABLED: 'false' }).CAPTURE_API_ENABLED).toBe(false);
    for (const value of ['', 'TRUE', 'True', '1', 'yes']) {
      const message = messageOf({ ...validBase, CAPTURE_API_ENABLED: value });
      expect(message).toContain('CAPTURE_API_ENABLED');
      if (value.length > 0) expect(message).not.toContain(value);
    }
  });

  it('with the flag on, requires the issuer and the audience (no default)', () => {
    const message = messageOf({ ...validBase, CAPTURE_API_ENABLED: 'true' });
    expect(message).toContain('IDENTITY_TOKEN_ISSUER');
    expect(message).toContain('IDENTITY_TOKEN_AUDIENCE');
    expect(validateEnvironment(enabled).CAPTURE_API_ENABLED).toBe(true);
  });

  it('rejects an audience list with an empty item, and an empty issuer', () => {
    for (const audience of ['a,,b', ',a', 'a,', ' ', '']) {
      expect(messageOf({ ...enabled, IDENTITY_TOKEN_AUDIENCE: audience })).toContain('IDENTITY_TOKEN_AUDIENCE');
    }
    expect(messageOf({ ...enabled, IDENTITY_TOKEN_ISSUER: '' })).toContain('IDENTITY_TOKEN_ISSUER');
  });

  it.each([
    'http://identity.example.invalid/jwks',
    'ftp://identity.example.invalid/jwks',
    'https://user:pass@identity.example.invalid/jwks',
    'https://user@identity.example.invalid/jwks',
    'identity.example.invalid/jwks',
    'https://',
    '',
  ])('rejects %p as an Identity URL, naming the variable and never the value', (url) => {
    for (const name of ['IDENTITY_JWKS_URL', 'IDENTITY_EVALUATOR_URL']) {
      const message = messageOf({ ...enabled, [name]: url });
      expect(message).toContain(name);
      if (url.length > 0) expect(message).not.toContain(url);
      expect(message).not.toContain('pass');
    }
  });

  it('accepts https URLs with a port, a path and a query', () => {
    const env = validateEnvironment({
      ...enabled,
      IDENTITY_JWKS_URL: 'https://identity.example.invalid:8443/keys?v=1',
      IDENTITY_EVALUATOR_URL: 'https://identity.example.invalid',
    });
    expect(env.IDENTITY_JWKS_URL).toContain('https://');
  });

  it('does not check the URLs while the flag is off', () => {
    expect(() => validateEnvironment({ ...validBase, IDENTITY_JWKS_URL: 'http://x.example.invalid' })).not.toThrow();
  });

  it('in development and test, missing URLs are allowed (a placeholder is used)', () => {
    for (const nodeEnv of ['development', 'test']) {
      const env = validateEnvironment({ ...enabled, NODE_ENV: nodeEnv });
      expect(env.IDENTITY_JWKS_URL).toBeUndefined();
      expect(env.IDENTITY_EVALUATOR_URL).toBeUndefined();
    }
  });

  it('in production with the flag on, a missing URL aborts and the message names only the variables', () => {
    const base = { ...enabled, NODE_ENV: 'production' };
    const both = messageOf(base);
    expect(both).toContain('IDENTITY_JWKS_URL');
    expect(both).toContain('IDENTITY_EVALUATOR_URL');
    expect(both).not.toContain('issuer-placeholder');
    expect(messageOf({ ...base, IDENTITY_JWKS_URL: productionUrls.IDENTITY_JWKS_URL })).toMatch(/IDENTITY_EVALUATOR_URL/);
    const onlyEvaluator = messageOf({ ...base, IDENTITY_EVALUATOR_URL: productionUrls.IDENTITY_EVALUATOR_URL });
    expect(onlyEvaluator).toContain('IDENTITY_JWKS_URL');
    expect(onlyEvaluator).not.toContain('identity.example.invalid');
    expect(() => validateEnvironment({ ...base, ...productionUrls })).not.toThrow();
  });

  it('in production with the flag off, nothing about Capture is required', () => {
    expect(() => validateEnvironment({ ...validBase, NODE_ENV: 'production' })).not.toThrow();
  });

  it('bounds the numeric settings', () => {
    for (const [name, value] of [
      ['IDENTITY_JWKS_CACHE_SECONDS', '0'],
      ['IDENTITY_JWKS_CACHE_SECONDS', '86401'],
      ['IDENTITY_JWKS_CACHE_SECONDS', 'abc'],
      ['CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS', '301'],
      ['CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS', '-1'],
      ['CAPTURE_UPLOAD_MAX_BYTES', '0'],
      ['CAPTURE_UPLOAD_MAX_BYTES', String(100 * 1024 * 1024 + 1)],
    ]) {
      const message = messageOf({ ...validBase, [name]: value });
      expect(message).toContain(name);
      expect(message).not.toContain(value);
    }
    const env = validateEnvironment({
      ...validBase,
      IDENTITY_JWKS_CACHE_SECONDS: '60',
      CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS: '0',
      CAPTURE_UPLOAD_MAX_BYTES: '1048576',
    });
    expect(env.IDENTITY_JWKS_CACHE_SECONDS).toBe(60);
    expect(env.CAPTURE_TOKEN_CLOCK_TOLERANCE_SECONDS).toBe(0);
    expect(env.CAPTURE_UPLOAD_MAX_BYTES).toBe(1048576);
  });
});
