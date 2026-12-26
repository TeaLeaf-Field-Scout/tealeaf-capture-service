import 'reflect-metadata';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Pool } from 'pg';
import { applyApiPrefix } from '../../src/common/http/api-prefix';
import { applyHttpHardening } from '../../src/common/http/http-hardening';
import { SyntheticFolderStorage } from '../support/capture-api/synthetic-object-storage';
import { BANNER, DevHarnessRefused, assertLoopbackAddress, evaluateGates } from './dev-gates';
import { DEV_USERS, DevIdentity } from './dev-identity';
import { DevHarnessModule } from './dev-module';

/**
 * DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY. The development-only entrypoint of the Capture API for the phone
 * integration harness. It is NOT part of the application: it lives under test/, outside tsconfig.build.json, and
 * nothing in src imports it. It starts only when launched explicitly (see evaluateGates), listens on 127.0.0.1 only,
 * uses synthetic Identity and a temporary-folder object storage, and reads only the runtime-role database URL.
 *
 *   PowerShell:  $env:CAPTURE_DEV_HARNESS='1'; npx --no-install ts-node --transpile-only test/dev-harness/capture-dev-main.ts
 */
export interface RunningDevHarness {
  app: NestExpressApplication;
  baseUrl: string;
  port: number;
  storageFolder: string;
  identity: DevIdentity;
  /** Stops the server, closes the pool and deletes the temporary storage folder. Safe to call twice. */
  close(): Promise<void>;
}

export async function startDevHarness(env: NodeJS.ProcessEnv, options: { quiet?: boolean } = {}): Promise<RunningDevHarness> {
  const settings = evaluateGates(env); // throws DevHarnessRefused before anything is opened
  const pool = new Pool({ connectionString: settings.databaseUrl, max: 5 });
  let storage: SyntheticFolderStorage | undefined;
  let app: NestExpressApplication | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await storage?.destroy().catch(() => undefined);
  };
  try {
    const who = await pool.query('SELECT current_database() AS db, current_user AS role');
    storage = await SyntheticFolderStorage.create();
    const identity = new DevIdentity();
    app = await NestFactory.create<NestExpressApplication>(DevHarnessModule.forRoot({ pool, storage, identity }), {
      logger: options.quiet ? false : ['error', 'warn'],
    });
    applyHttpHardening(app);
    // The same public prefix as the application; only the two harness routes stay outside it (/dev/ping, /dev/token).
    applyApiPrefix(app, { exclude: [{ path: 'dev/ping', method: RequestMethod.GET }, { path: 'dev/token', method: RequestMethod.POST }] });
    await app.listen(settings.port, settings.host);
    const address = (app.getHttpServer() as Server).address() as AddressInfo;
    assertLoopbackAddress(address.address);
    const baseUrl = `http://127.0.0.1:${address.port}`;
    if (!options.quiet) printBanner(baseUrl, settings.dbEnvVar, String(who.rows[0].db), String(who.rows[0].role), storage.folder);
    return { app, baseUrl, port: address.port, storageFolder: storage.folder, identity, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function printBanner(baseUrl: string, dbVar: string, database: string, role: string, folder: string): void {
  const bar = '*'.repeat(64);
  console.log(
    [
      bar,
      `* ${BANNER}`,
      '* Not the application. Never expose, never deploy, never use real data.',
      bar,
      `listening     ${baseUrl}  (loopback only; phone: adb reverse tcp:3002 tcp:3002)`,
      `database      ${database} as ${role} (settings read from ${dbVar}; the value is never printed)`,
      `storage       temporary folder, deleted on shutdown: ${folder}`,
      'identity      synthetic: POST /dev/token {"user": ...}; tokens die with this process',
      `users         ${DEV_USERS.map((u) => u.subject).join(', ')}`,
      'stop          Ctrl+C',
      bar,
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const { config } = await import('dotenv');
  config({ quiet: true }); // the same .env the tests read; never printed
  let running: RunningDevHarness;
  try {
    running = await startDevHarness(process.env);
  } catch (error) {
    if (error instanceof DevHarnessRefused) console.error(`REFUSED TO START: ${error.message}`);
    else console.error(`The development harness failed to start (${(error as { code?: string }).code ?? (error as Error).name}).`);
    process.exit(1);
  }
  const stop = () => {
    void running.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (require.main === module) void main();
