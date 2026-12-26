import { type KeyObject, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  type AuthorizationEvaluator,
  type EvaluatorRequest,
  EvaluatorDeviceRevokedError,
  EvaluatorSessionInvalidError,
} from '../../src/authorization/domain/evaluator.types';
import { InMemoryKeyResolver } from '../support/capture-api/in-memory-key-resolver';
import { Rs256TokenVerifier } from '../../src/common/auth/rs256-token-verifier';
import { CAPTURE_PERMISSIONS } from '../../src/capture-api/capture-api.config';

/**
 * DEVELOPMENT HARNESS - SYNTHETIC DATA ONLY. A synthetic Identity for the phone integration harness: fixed users and
 * device records, a key pair generated in memory at start-up (so a token verifies only inside this process and dies
 * with it), and an evaluator that allows only a user's OWN pair. The real RS256 verifier and the unchanged pipeline
 * and A8 orchestrator sit in front of it: there is no verification shortcut and nothing here is importable by src.
 */
export const DEV_ISSUER = 'capture-dev-harness';
export const DEV_AUDIENCE = 'capture-dev-harness';
const KID = 'dev-harness-key-1';

export type DevScenario = 'ok' | 'session_invalid' | 'device_revoked';

export interface DevUser {
  subject: string;
  deviceId: string;
  estateId: string;
  divisionId: string;
  scenario: DevScenario;
  note: string;
}

/** Fixed synthetic users. The uuid pairs are invented (they exist nowhere else). */
export const DEV_USERS: readonly DevUser[] = Object.freeze([
  { subject: 'dev-user-1', deviceId: 'dev-device-0001', estateId: '0a1b2c3d-1111-4a11-8a11-000000000001', divisionId: '0a1b2c3d-2222-4a22-8a22-000000000001', scenario: 'ok', note: 'normal user, pair A' },
  { subject: 'dev-user-2', deviceId: 'dev-device-0002', estateId: '0a1b2c3d-1111-4a11-8a11-000000000002', divisionId: '0a1b2c3d-2222-4a22-8a22-000000000002', scenario: 'ok', note: 'second user, pair B (ownership and isolation tests)' },
  { subject: 'dev-user-device-revoked', deviceId: 'dev-device-0003', estateId: '0a1b2c3d-1111-4a11-8a11-000000000003', divisionId: '0a1b2c3d-2222-4a22-8a22-000000000003', scenario: 'device_revoked', note: 'every request is 403 auth.device_revoked' },
  { subject: 'dev-user-session-ended', deviceId: 'dev-device-0004', estateId: '0a1b2c3d-1111-4a11-8a11-000000000004', divisionId: '0a1b2c3d-2222-4a22-8a22-000000000004', scenario: 'session_invalid', note: 'every request is 401 auth.session_invalid' },
]);

const samePair = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** ALLOW only for the user's own pair and the submit permission; a scenario user fails as its scenario says. */
export class DevEvaluator implements AuthorizationEvaluator {
  async evaluate(request: EvaluatorRequest): Promise<unknown> {
    const user = DEV_USERS.find((u) => u.subject === request.subject);
    if (user?.scenario === 'session_invalid') throw new EvaluatorSessionInvalidError();
    if (user?.scenario === 'device_revoked') throw new EvaluatorDeviceRevokedError();
    const allowed =
      user !== undefined &&
      request.permission === CAPTURE_PERMISSIONS.submit &&
      samePair(request.estateId, user.estateId) &&
      samePair(request.divisionId, user.divisionId);
    const now = Date.now();
    return {
      subject: request.subject,
      scopes: allowed ? [{ estateId: request.estateId, divisionId: request.divisionId }] : [],
      permission: request.permission,
      decision: allowed ? 'ALLOW' : 'DENY',
      ...(allowed ? {} : { denyReason: user && request.permission === CAPTURE_PERMISSIONS.submit ? 'scope' : 'role' }),
      authorizationVersion: 1,
      evaluatedAt: new Date(now).toISOString(),
      correlationId: request.correlationId,
      sessionExpiresAt: new Date(now + 3_600_000).toISOString(),
      validUntil: new Date(now + 600_000).toISOString(),
    };
  }
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export interface IssuedToken {
  accessToken: string;
  tokenType: 'Bearer';
  expiresAt: string;
  subject: string;
  deviceId: string;
  estateId: string;
  divisionId: string;
}

export const MAX_TOKEN_SECONDS = 3600;
export const DEFAULT_TOKEN_SECONDS = 900;

export class DevIdentity {
  private readonly privateKey: KeyObject;
  readonly evaluator = new DevEvaluator();
  readonly verifier: Rs256TokenVerifier;

  constructor() {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = pair.privateKey;
    // Tolerance 0 here (a harness choice, not the production default): a short-lived token really expires on time.
    this.verifier = new Rs256TokenVerifier({
      issuer: DEV_ISSUER,
      audience: DEV_AUDIENCE,
      keyResolver: new InMemoryKeyResolver({ [KID]: pair.publicKey }),
      now: () => Date.now(),
      clockToleranceSeconds: 0,
    });
  }

  userOf(subject: string): DevUser | undefined {
    return DEV_USERS.find((u) => u.subject === subject);
  }

  issue(user: DevUser, expiresInSeconds: number = DEFAULT_TOKEN_SECONDS): IssuedToken {
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + expiresInSeconds;
    const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: KID })}.${b64({ iss: DEV_ISSUER, aud: DEV_AUDIENCE, sub: user.subject, iat, exp, jti: randomUUID() })}`;
    const signature = createSign('RSA-SHA256').update(input).sign(this.privateKey).toString('base64url');
    return {
      accessToken: `${input}.${signature}`,
      tokenType: 'Bearer',
      expiresAt: new Date(exp * 1000).toISOString(),
      subject: user.subject,
      deviceId: user.deviceId,
      estateId: user.estateId,
      divisionId: user.divisionId,
    };
  }
}
