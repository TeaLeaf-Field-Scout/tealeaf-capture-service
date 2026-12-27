// Jest `setupFiles` entry for the e2e suite (see jest-e2e.json). It runs before each test file
// and before any module is imported, which matters because ConfigModule validates the
// environment at import time of AppModule.
//
// DUMMY VALUES ONLY. No real credentials. The pg Pool connects lazily, so no database is needed.
// Values are assigned unconditionally so a local .env file or shell variable can never change
// the e2e result (process.env takes precedence over .env in @nestjs/config).
process.env.NODE_ENV = 'test';
process.env.PORT = '3999';
process.env.DATABASE_URL =
  'postgresql://placeholder:placeholder@127.0.0.1:1/placeholder';
process.env.STORAGE_ENABLED = 'false';
// The Capture API composition is off unless a spec turns it on (see test/capture-composition/enable-capture-env.ts).
process.env.CAPTURE_API_ENABLED = 'false';
delete process.env.IDENTITY_TOKEN_ISSUER;
delete process.env.IDENTITY_TOKEN_AUDIENCE;
delete process.env.IDENTITY_JWKS_URL;
delete process.env.IDENTITY_EVALUATOR_URL;
