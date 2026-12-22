/**
 * DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY. The safety gates of the development-only Capture entrypoint, as one
 * pure function so each gate is tested. Nothing here reads a file or opens a connection, and no message contains a
 * connection string or a secret. The harness lives under test/, outside tsconfig.build.json (rootDir src): the
 * production build, AppModule and main.ts can neither include nor import it.
 */
export class DevHarnessRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DevHarnessRefused';
  }
}

export interface DevHarnessSettings {
  /** Always the IPv4 loopback address. */
  host: '127.0.0.1';
  /** 0 means an ephemeral port (tests). */
  port: number;
  /** The NAME of the env var holding the runtime-role URL (never its value). */
  dbEnvVar: 'DATABASE_URL' | 'TEST_DATABASE_URL';
  databaseUrl: string;
}

export const DEFAULT_DEV_PORT = 3002;
const LOOPBACK_DB_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const FORBIDDEN_ROLE = /migrator|admin|postgres|owner/i;

export function evaluateGates(env: NodeJS.ProcessEnv): DevHarnessSettings {
  // Gate 1: an explicit flag, exactly "1".
  if (env.CAPTURE_DEV_HARNESS !== '1') {
    throw new DevHarnessRefused('CAPTURE_DEV_HARNESS=1 is required: the development harness never starts by accident');
  }
  // Gate 2: never with a production environment.
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production' || nodeEnv.startsWith('prod')) {
    throw new DevHarnessRefused('NODE_ENV is production: the development harness cannot run in production');
  }
  // Gate 3: loopback only. Exactly 127.0.0.1; every other value (0.0.0.0, ::, a LAN address, a name) is refused.
  const host = env.CAPTURE_DEV_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1') {
    throw new DevHarnessRefused('CAPTURE_DEV_HOST must be 127.0.0.1: the harness never binds a non-loopback address');
  }
  const rawPort = env.CAPTURE_DEV_PORT ?? String(DEFAULT_DEV_PORT);
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || !(port === 0 || (port >= 1024 && port <= 65535))) {
    throw new DevHarnessRefused('CAPTURE_DEV_PORT must be 0 or an integer from 1024 to 65535');
  }
  // Gate 4: the database is the RUNTIME role on a loopback host (never the migrator, never a remote server).
  const dbEnvVar = env.CAPTURE_DEV_DB_VAR ?? 'DATABASE_URL';
  if (dbEnvVar !== 'DATABASE_URL' && dbEnvVar !== 'TEST_DATABASE_URL') {
    throw new DevHarnessRefused('CAPTURE_DEV_DB_VAR must be DATABASE_URL or TEST_DATABASE_URL (the runtime role)');
  }
  const databaseUrl = env[dbEnvVar];
  if (!databaseUrl) throw new DevHarnessRefused(`${dbEnvVar} is not set`);
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new DevHarnessRefused(`${dbEnvVar} is not a valid URL`);
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) throw new DevHarnessRefused(`${dbEnvVar} is not a PostgreSQL URL`);
  if (!LOOPBACK_DB_HOSTS.has(parsed.hostname)) {
    throw new DevHarnessRefused(`${dbEnvVar} does not point at a loopback host: no remote database, no production data`);
  }
  if (FORBIDDEN_ROLE.test(decodeURIComponent(parsed.username))) {
    throw new DevHarnessRefused(`${dbEnvVar} names a privileged role: only the runtime role is allowed`);
  }
  return { host: '127.0.0.1', port, dbEnvVar, databaseUrl };
}

/** Defence in depth: the address the socket really got. */
export function assertLoopbackAddress(address: string | undefined): void {
  if (address !== '127.0.0.1') throw new DevHarnessRefused('the server is not listening on 127.0.0.1');
}

export const BANNER = 'DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY';
