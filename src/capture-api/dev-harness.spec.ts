import { createSign } from 'node:crypto';
import { SyntheticFolderStorage } from '../../test/support/capture-api/synthetic-object-storage';
import { BANNER, DevHarnessRefused, assertLoopbackAddress, evaluateGates } from '../../test/dev-harness/dev-gates';
import { DEV_USERS, DevIdentity } from '../../test/dev-harness/dev-identity';
import { CAPTURE_PERMISSIONS } from './capture-api.config';

/**
 * The safety gates and the synthetic Identity of the development-only entrypoint (test/dev-harness). Nothing here
 * opens a connection or a socket.
 */
const URL_OK = 'postgres://capture_runtime:secret-pass-123@127.0.0.1:15433/capture_test_db';
const ok = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  CAPTURE_DEV_HARNESS: '1',
  NODE_ENV: 'development',
  DATABASE_URL: URL_OK,
  ...over,
});
const refusal = (env: NodeJS.ProcessEnv): string => {
  try {
    evaluateGates(env);
  } catch (error) {
    expect(error).toBeInstanceOf(DevHarnessRefused);
    return (error as Error).message;
  }
  throw new Error('the gates did not refuse');
};

describe('dev harness gates', () => {
  it('start with the flag, a non-production NODE_ENV, loopback and a loopback runtime-role database', () => {
    expect(evaluateGates(ok())).toMatchObject({ host: '127.0.0.1', port: 3002, dbEnvVar: 'DATABASE_URL' });
    expect(evaluateGates(ok({ NODE_ENV: undefined })).host).toBe('127.0.0.1'); // unset is not production
    expect(evaluateGates(ok({ CAPTURE_DEV_DB_VAR: 'TEST_DATABASE_URL', DATABASE_URL: undefined, TEST_DATABASE_URL: URL_OK, CAPTURE_DEV_PORT: '0' }))).toMatchObject({ dbEnvVar: 'TEST_DATABASE_URL', port: 0 });
  });
  it('refuses unless CAPTURE_DEV_HARNESS is exactly 1', () => {
    for (const value of [undefined, '', '0', 'true', 'yes', '11', ' 1']) {
      expect(refusal(ok({ CAPTURE_DEV_HARNESS: value }))).toMatch(/CAPTURE_DEV_HARNESS=1/);
    }
  });
  it('refuses a production environment in any spelling', () => {
    for (const value of ['production', 'Production', ' PRODUCTION ', 'prod']) {
      expect(refusal(ok({ NODE_ENV: value }))).toMatch(/production/);
    }
  });
  it('refuses every non-loopback bind setting', () => {
    for (const host of ['0.0.0.0', '::', '::1', 'localhost', '192.168.1.20', '10.0.0.5', 'example.com', '127.0.0.2', '']) {
      expect(refusal(ok({ CAPTURE_DEV_HOST: host }))).toMatch(/127\.0\.0\.1/);
    }
  });
  it('refuses a port that is not an integer in range', () => {
    for (const port of ['abc', '-1', '80', '70000', '3002.5', '']) expect(refusal(ok({ CAPTURE_DEV_PORT: port }))).toMatch(/CAPTURE_DEV_PORT/);
  });
  it('refuses a database that is not the runtime role on a loopback host, and prints no connection string', () => {
    const cases: Array<Record<string, string | undefined>> = [
      { DATABASE_URL: 'postgres://capture_runtime:secret-pass-123@db.example.com:5432/capture_db' },
      { DATABASE_URL: 'postgres://capture_runtime:secret-pass-123@10.1.2.3:5432/capture_db' },
      { DATABASE_URL: 'postgres://capture_migrator:secret-pass-123@127.0.0.1:15433/capture_db' },
      { DATABASE_URL: 'postgres://capture_admin:secret-pass-123@127.0.0.1:15433/capture_db' },
      { DATABASE_URL: 'postgres://postgres:secret-pass-123@127.0.0.1:15433/capture_db' },
      { DATABASE_URL: 'mysql://capture_runtime:secret-pass-123@127.0.0.1/capture_db' },
      { DATABASE_URL: 'not a url secret-pass-123' },
      { DATABASE_URL: undefined },
      { CAPTURE_DEV_DB_VAR: 'MIGRATOR_DATABASE_URL', MIGRATOR_DATABASE_URL: URL_OK },
    ];
    for (const over of cases) {
      const message = refusal(ok(over));
      expect(message).not.toContain('secret-pass-123');
      expect(message).not.toMatch(/postgres:\/\//);
    }
  });
  it('checks the address the socket really got', () => {
    expect(() => assertLoopbackAddress('127.0.0.1')).not.toThrow();
    for (const address of ['0.0.0.0', '::', '::1', undefined, '192.168.1.5']) expect(() => assertLoopbackAddress(address)).toThrow(DevHarnessRefused);
  });
  it('the banner is the required text', () => {
    expect(BANNER).toBe('DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY');
  });
});

describe('dev harness synthetic identity', () => {
  const identity = new DevIdentity();
  const user = DEV_USERS[0];
  const ask = (subject: string, estateId: string, divisionId: string, permission: string = CAPTURE_PERMISSIONS.submit) =>
    identity.evaluator.evaluate({ subject, permission, estateId, divisionId, correlationId: 'c-1' } as never) as Promise<{ decision: string; denyReason?: string }>;

  it('has fixed users with distinct uuid pairs and device ids', () => {
    expect(DEV_USERS.length).toBeGreaterThanOrEqual(4);
    expect(new Set(DEV_USERS.map((u) => `${u.estateId}|${u.divisionId}`)).size).toBe(DEV_USERS.length);
    expect(new Set(DEV_USERS.map((u) => u.deviceId)).size).toBe(DEV_USERS.length);
    for (const u of DEV_USERS) expect(`${u.estateId} ${u.divisionId}`).toMatch(/^[0-9a-f-]{36} [0-9a-f-]{36}$/);
  });
  it('a token verifies with the real RS256 verifier and carries the subject', async () => {
    const issued = identity.issue(user);
    const claims = await identity.verifier.verify(issued.accessToken);
    expect(claims.sub).toBe(user.subject);
    expect(issued).toMatchObject({ tokenType: 'Bearer', subject: user.subject, estateId: user.estateId });
    expect(Date.parse(issued.expiresAt) - Date.now()).toBeGreaterThan(800_000);
  });
  it('a token expires (401 auth.token_expired)', async () => {
    const issued = identity.issue(user, 1);
    await expect(identity.verifier.verify(issued.accessToken)).resolves.toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 2100));
    await expect(identity.verifier.verify(issued.accessToken)).rejects.toMatchObject({ code: 'auth.token_expired' });
  });
  it('a token is rejected by anything outside the process: another harness instance, a foreign issuer, a tampered body, junk', async () => {
    const issued = identity.issue(user);
    const other = new DevIdentity(); // another process would have another key pair
    await expect(other.verifier.verify(issued.accessToken)).rejects.toMatchObject({ code: expect.stringMatching(/^auth\.token_/) });
    const [h, p, s] = issued.accessToken.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: 'someone-else' })).toString('base64url');
    await expect(identity.verifier.verify(`${h}.${forged}.${s}`)).rejects.toMatchObject({ code: 'auth.token_invalid' });
    const foreign = `${h}.${Buffer.from(JSON.stringify({ iss: 'someone', aud: 'capture-dev-harness', sub: user.subject, exp: 9_999_999_999 })).toString('base64url')}`;
    const sig = createSign('RSA-SHA256').update(foreign).sign(require('node:crypto').generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey).toString('base64url');
    await expect(identity.verifier.verify(`${foreign}.${sig}`)).rejects.toBeDefined();
    await expect(identity.verifier.verify('junk')).rejects.toBeDefined();
  });
  it('the evaluator allows only the user\'s own pair and the submit permission, and fails closed otherwise', async () => {
    expect((await ask(user.subject, user.estateId, user.divisionId)).decision).toBe('ALLOW');
    expect((await ask(user.subject, user.estateId.toUpperCase(), user.divisionId)).decision).toBe('ALLOW');
    const other = DEV_USERS[1];
    expect(await ask(user.subject, other.estateId, other.divisionId)).toMatchObject({ decision: 'DENY', denyReason: 'scope' });
    expect(await ask(user.subject, 'EST-000001', 'DIV-000001')).toMatchObject({ decision: 'DENY' });
    expect(await ask(user.subject, user.estateId, user.divisionId, CAPTURE_PERMISSIONS.readScoped)).toMatchObject({ decision: 'DENY', denyReason: 'role' });
    expect(await ask('someone-unknown', user.estateId, user.divisionId)).toMatchObject({ decision: 'DENY', denyReason: 'role' });
  });
  it('the scenario users fail as their scenario says', async () => {
    const revoked = DEV_USERS.find((u) => u.scenario === 'device_revoked') as (typeof DEV_USERS)[number];
    const ended = DEV_USERS.find((u) => u.scenario === 'session_invalid') as (typeof DEV_USERS)[number];
    await expect(ask(revoked.subject, revoked.estateId, revoked.divisionId)).rejects.toMatchObject({ name: expect.stringMatching(/DeviceRevoked/) });
    await expect(ask(ended.subject, ended.estateId, ended.divisionId)).rejects.toMatchObject({ name: expect.stringMatching(/SessionInvalid/) });
  });
});

describe('dev harness synthetic storage', () => {
  it('lives in a fresh folder outside the repository and is removed by destroy', async () => {
    const storage = await SyntheticFolderStorage.create();
    expect(storage.folder.startsWith(process.cwd())).toBe(false);
    await storage.putObject({ key: 'a'.repeat(64), body: Buffer.from('x'), contentType: 'image/jpeg', contentLength: 1 });
    expect(await storage.has('a'.repeat(64))).toBe(true);
    await storage.destroy();
    const { existsSync } = await import('node:fs');
    expect(existsSync(storage.folder)).toBe(false);
  });
});
