import { config } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

config({ quiet: true });

// Migrations run as capture_migrator (DDL). The running app never uses this role.
const url = process.env.MIGRATOR_DATABASE_URL;
if (!url) {
  throw new Error('MIGRATOR_DATABASE_URL is not set');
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
