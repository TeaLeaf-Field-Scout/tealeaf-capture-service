import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { config as loadEnv } from 'dotenv';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { applyApiPrefix } from '../../src/common/http/api-prefix';
import { PG_POOL } from '../../src/infrastructure/database/database.constants';
import { fixtureHealthcheck } from '../../src/infrastructure/database/schema';
import { STORAGE_CLIENT } from '../../src/infrastructure/storage/storage.constants';

loadEnv({ quiet: true });

// Integration tests run ONLY with an explicit opt-in (npm run test:integration).
const enabled = process.env.RUN_INTEGRATION_TESTS === 'true';
const suite = enabled ? describe : describe.skip;

// Object storage integration tests are intentionally absent: no storage service exists in
// this slice (pending a team decision). Storage health logic is covered by unit tests.

suite('PostgreSQL integration (capture_test_db, role capture_runtime)', () => {
  let pool: Pool;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) {
      throw new Error('TEST_DATABASE_URL is not set');
    }
    pool = new Pool({ connectionString: url, max: 2 });
    const { rows } = await pool.query('SELECT current_database() AS db');
    if (rows[0].db !== 'capture_test_db') {
      await pool.end();
      throw new Error(
        'Refusing to run: the connected database is not capture_test_db',
      );
    }
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('connects with the runtime role (not a privileged role)', async () => {
    const { rows } = await pool.query(
      'SELECT current_user AS who, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super',
    );
    expect(rows[0].who).toBe('capture_runtime');
    expect(rows[0].super).toBe(false);
  });

  it('inserts and reads fixture_healthcheck rows, then cleans up', async () => {
    const db = drizzle(pool);
    const [row] = await db
      .insert(fixtureHealthcheck)
      .values({ note: 'integration-test' })
      .returning();
    try {
      const found = await db
        .select()
        .from(fixtureHealthcheck)
        .where(eq(fixtureHealthcheck.id, row.id));
      expect(found).toHaveLength(1);
      expect(found[0].note).toBe('integration-test');
    } finally {
      await db
        .delete(fixtureHealthcheck)
        .where(eq(fixtureHealthcheck.id, row.id));
    }
    const left = await db
      .select()
      .from(fixtureHealthcheck)
      .where(eq(fixtureHealthcheck.id, row.id));
    expect(left).toHaveLength(0);
  });

  it('cannot create tables (no CREATE on schema public)', async () => {
    await expect(
      pool.query('CREATE TABLE should_not_exist (id int)'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('cannot drop or alter the fixture table', async () => {
    await expect(
      pool.query('DROP TABLE fixture_healthcheck'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      pool.query('ALTER TABLE fixture_healthcheck ADD COLUMN x int'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  describe('GET /health/ready', () => {
    let app: INestApplication;
    let appPool: Pool;

    beforeAll(async () => {
      // Point the app at capture_test_db and force storage off, whatever the .env says.
      appPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(PG_POOL)
        .useValue(appPool)
        .overrideProvider(STORAGE_CLIENT)
        .useValue(null)
        .compile();
      app = moduleRef.createNestApplication();
      applyApiPrefix(app); // as main.ts
      await app.init();
    });

    afterAll(async () => {
      await app?.close(); // also ends appPool (DrizzleModule.onModuleDestroy)
    });

    it('returns 200 with database ok and storage disabled', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/health/ready')
        .expect(200)
        .expect({
          status: 'ok',
          dependencies: { database: 'ok', storage: 'disabled' },
        });
    });
  });
});
