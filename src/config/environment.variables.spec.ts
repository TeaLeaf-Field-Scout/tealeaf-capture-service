import { validateEnvironment } from './environment.variables';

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
