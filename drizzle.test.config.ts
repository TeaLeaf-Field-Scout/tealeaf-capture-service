import { config } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

config({ quiet: true });

// Same migrations, applied to capture_test_db with the migrator role.
const url = process.env.TEST_MIGRATOR_DATABASE_URL;
if (!url) {
  throw new Error('TEST_MIGRATOR_DATABASE_URL is not set');
}

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './src/infrastructure/database/schema/index.ts',
    './src/infrastructure/database/capture-schema/index.ts',
  ],
  out: './drizzle',
  dbCredentials: { url },
});
