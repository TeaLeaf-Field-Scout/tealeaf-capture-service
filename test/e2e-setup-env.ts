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
